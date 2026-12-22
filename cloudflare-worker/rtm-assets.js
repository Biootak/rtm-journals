/*
 * rtm-assets — serves the RTM journal charts from the private Filebase bucket
 * (fm-blog, prefix general/rtm-*) over a public Cloudflare Worker route.
 *
 *   https://img.financialmarket.page/rtm-thumb-<hash>.webp
 *     -> s3.filebase.io/fm-blog/general/rtm-thumb-<hash>.webp
 *
 * The bucket stays private; the worker signs each GET with SigV4 using the
 * S3 keys kept as Worker secrets (S3_ACCESS_KEY / S3_SECRET_KEY).
 */

const ENDPOINT = 'https://s3.filebase.io';
const HOST = 's3.filebase.io';
const REGION = 'auto';
const SERVICE = 's3';
const BUCKET = 'fm-blog';
const PREFIX = 'general/';

const enc = new TextEncoder();

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(data) {
  const buf = typeof data === 'string' ? enc.encode(data) : data;
  return toHex(await crypto.subtle.digest('SHA-256', buf));
}

async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, typeof data === 'string' ? enc.encode(data) : data));
}

async function signingKey(secret, date, region, service) {
  const kDate = await hmac(enc.encode('AWS4' + secret), date);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

function rfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

async function signedGet(key, accessKey, secretKey) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const canonicalUri = '/' + BUCKET + '/' + key.split('/').map(rfc3986).join('/');
  const payloadHash = await sha256Hex('');

  const canonicalHeaders =
    `host:${HOST}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = [
    'GET',
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${REGION}/${SERVICE}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const key2 = await signingKey(secretKey, dateStamp, REGION, SERVICE);
  const signature = toHex(await hmac(key2, stringToSign));

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return fetch(ENDPOINT + canonicalUri, {
    method: 'GET',
    headers: {
      Authorization: authorization,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    let name = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    for (const p of ['rtm-assets/', 'uploads/general/']) {
      if (name.startsWith(p)) name = name.slice(p.length);
    }
    if (!name) return new Response('rtm-assets', { status: 200 });

    // Only the journal chart files are reachable through this worker.
    if (!/^rtm-(img|thumb)-[0-9a-f]{40}\.(webp|png|jpg|jpeg|gif)$/i.test(name)) {
      return new Response('Not Found', { status: 404 });
    }

    const key = PREFIX + name;
    const cache = caches.default;
    const cacheKey = new Request(url.toString(), { method: 'GET' });

    const hit = await cache.match(cacheKey);
    if (hit) return hit;

    const upstream = await signedGet(key, env.S3_ACCESS_KEY, env.S3_SECRET_KEY);
    if (!upstream.ok) {
      return new Response('Upstream ' + upstream.status, { status: upstream.status === 404 ? 404 : 502 });
    }

    const headers = new Headers();
    headers.set('Content-Type', upstream.headers.get('Content-Type') || 'image/webp');
    headers.set('Cache-Control', 'public, max-age=604800, immutable');
    headers.set('Access-Control-Allow-Origin', '*');
    const len = upstream.headers.get('Content-Length');
    if (len) headers.set('Content-Length', len);

    const res = new Response(upstream.body, { status: 200, headers });
    if (request.method === 'GET') {
      const ctx = { waitUntil: (p) => p };
      try { ctx.waitUntil(cache.put(cacheKey, res.clone())); } catch { /* no cache binding */ }
    }
    return res;
  },
};
