#!/usr/bin/env node
// Site-wide data audit: posts, translations, images, index, search, page files.
//
// Rewritten 2026-12-13 for the current sharded-JSON layout. The previous
// version read `data/journals/*.js` and `data/search.js`, which the builder
// stopped emitting, so it loaded an empty cache and reported every journal as
// `index-without-data` while printing a green summary. Same checks, new files.
//
//   node _build/site-audit.js            → summary + first 40 issues
//   node _build/site-audit.js --all      → every issue, plus the notes
//   node _build/site-audit.js --strict   → exit 1 when any issue is open
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const SITE = path.join(root, 'site');
const data = path.join(SITE, 'data');
const assets = path.join(SITE, 'assets');
const showAll = process.argv.includes('--all');
const strict = process.argv.includes('--strict');

const readJSON = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const exists = f => fs.existsSync(f);

// ---- load the index (still a classic script: window.RTM_INDEX) -------------
const sandbox = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(data, 'index.js'), 'utf8'), sandbox);
const index = sandbox.window.RTM_INDEX || { journals: [] };

// ---- asset basenames (hashes without extension) ---------------------------
const bases = dir => new Set(fs.readdirSync(path.join(assets, dir)).map(f => f.replace(/\.[^.]+$/, '')));
const imgBases = bases('images');
const thumbBases = bases('thumbs');

const paras = s => String(s || '').split(/\n{2,}/).map(x => x.trim()).filter(Boolean);
const proseWords = s => (String(s)
  .replace(/https?:\/\/\S+|www\.\S*/gi, ' ')
  .replace(/\S+\.(?:com|org|net|edu|io|gov|co|me|tv|info|ly|uk|de|ca|php|html?|pdf|jpg|jpeg|png|webp|gif)\S*/gi, ' ')
  .replace(/\S+\/\S*/g, ' ')
  .match(/[A-Za-z]{3,}/g) || []);
const isProse = s => proseWords(s).length >= 3 && !/[\u0600-\u06FF]/.test(String(s));

const issues = [];
const notes = [];
const add = (kind, id, detail) => issues.push({ kind, id, detail });
const note = (kind, id, detail) => notes.push({ kind, id, detail });
const seen = new Map();
let posts = 0, images = 0, pages = 0;
let thumbFallback = 0;

// ---- walk every journal, page by page -------------------------------------
const metaIds = new Set();
for (const j of index.journals) {
  const metaFile = path.join(data, 'journals', j.id + '.json');
  if (!exists(metaFile)) { add('index-without-data', j.id, 'no journal json'); continue; }
  let meta;
  try { meta = readJSON(metaFile); } catch (e) { add('bad-json', j.id + '.json', e.message); continue; }
  metaIds.add(j.id);
  if (meta.pages !== j.pages) add('pages-mismatch', j.id, `index ${j.pages} / meta ${meta.pages}`);
  if (Array.isArray(meta.pageFiles) && meta.pageFiles.length !== meta.pages) {
    note('pagefiles-mismatch', j.id, `${meta.pageFiles.length} source files for ${meta.pages} pages`);
  }

  let jposts = 0;
  let jNoDate = 0;
  for (let n = 1; n <= j.pages; n++) {
    const pageFile = path.join(data, 'journals', j.id, `p${n}.json`);
    if (!exists(pageFile)) { add('missing-page', `${j.id}/p${n}`, ''); continue; }
    let page;
    try { page = readJSON(pageFile); } catch (e) { add('bad-json', `${j.id}/p${n}`, e.message); continue; }
    pages++;
    const list = page.posts || [];
    if (!list.length && !(page.images || []).length) add('empty-page', `${j.id}/p${n}`, `source ${meta.pageFiles ? meta.pageFiles[n - 1] : '?'}`);

    for (const p of list) {
      posts++; jposts++;
      if (seen.has(p.id)) add('duplicate-id', p.id, `also in ${seen.get(p.id)}`);
      else seen.set(p.id, j.id);
      if (!p.id || !p.id.startsWith(j.id + '_p')) add('id-mismatch', p.id, j.id);
      if (p.p !== n) add('page-field-mismatch', p.id, `p=${p.p} in p${n}.json`);
      if (!p.a) add('missing-author', p.id, '');
      if (!p.d) jNoDate++;

      const en = paras(p.t);
      const fa = paras(p.fa);
      if (!String(p.fa || '').trim()) {
        if (en.some(isProse)) add('no-translation', p.id, `${en.length} EN paragraphs`);
      } else if (en.length !== fa.length) {
        add('paragraph-drift', p.id, `EN ${en.length} / FA ${fa.length}`);
      }
      for (const h of p.im || []) {
        if (!imgBases.has(h)) add('missing-image', p.id, h);
        /* A hash without a thumbnail is not a defect: the builder points `t` at
           the full file when no thumb was cut, and every one of those resolves.
           Counted, not flagged — see the `thumbFallback` line in the summary. */
        else if (!thumbBases.has(h)) thumbFallback++;
      }
    }
    for (const im of page.images || []) {
      images++;
      if (im.f && !exists(path.join(SITE, im.f))) add('missing-image-file', `${j.id}/p${n}`, im.f);
      if (im.t && !exists(path.join(SITE, im.t))) add('missing-thumb-file', `${j.id}/p${n}`, im.t);
      if (!im.pid) add('image-without-post', `${j.id}/p${n}`, im.k || '');
    }
  }
  if (j.posts !== jposts) add('index-count-mismatch', j.id, `index ${j.posts} / pages ${jposts}`);
  if (jNoDate) note('missing-date', j.id, `${jNoDate} of ${jposts} posts carry no date`);
}

for (const jid of metaIds) if (!index.journals.some(j => j.id === jid)) add('missing-from-index', jid, '');

// ---- search index coverage ------------------------------------------------
const searchDir = path.join(data, 'search');
let searchRows = 0;
const searchIds = new Set();
if (exists(searchDir)) {
  for (const f of fs.readdirSync(searchDir).filter(x => x.endsWith('.json'))) {
    let rows;
    try { rows = readJSON(path.join(searchDir, f)).posts || []; } catch (e) { add('bad-json', 'search/' + f, e.message); continue; }
    searchRows += rows.length;
    for (const r of rows) if (Array.isArray(r)) searchIds.add(r[2]);
  }
}
let notIndexed = 0;
for (const id of seen.keys()) if (!searchIds.has(id)) notIndexed++;
if (notIndexed) add('search-missing', `${notIndexed} posts`, 'not in data/search');

// ---- report ---------------------------------------------------------------
const byKind = {};
for (const i of issues) byKind[i.kind] = (byKind[i.kind] || 0) + 1;
const notesByKind = {};
for (const n of notes) notesByKind[n.kind] = (notesByKind[n.kind] || 0) + 1;
console.log(`journals ${metaIds.size} | pages ${pages} | posts ${posts} | images ${images} | search ${searchRows} | issues ${issues.length}`);
console.log('issues', byKind);
console.log('notes ', notesByKind, `(thumbFallback ${thumbFallback})`);
const list = showAll ? issues : issues.slice(0, 40);
for (const i of list) console.log(`${i.kind} ${i.id} — ${i.detail}`);
if (showAll) for (const n of notes) console.log(`note:${n.kind} ${n.id} — ${n.detail}`);

fs.writeFileSync(path.join(root, '_build/site-audit.json'),
  JSON.stringify({ generatedAt: new Date().toISOString(), journals: metaIds.size, pages, posts, images, searchRows, thumbFallback, byKind, notesByKind, issues, notes }, null, 1));

/* Exit code is opt-in: this script is also run by hand while reading, and a
   red exit there used to mean "the audit crashed", not "the archive has eight
   known content gaps". */
if (strict && issues.length) process.exitCode = 1;
