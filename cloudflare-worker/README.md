# rtm-assets — Cloudflare Worker

Serves the archive's chart plates from the private Filebase bucket `fm-blog`
(prefix `general/rtm-*`) so the site does not depend on the FinancialMarket
app or its Azure VM.

## Route

`financialmarket.page/uploads/general/rtm-*` → worker `rtm-assets`

The deployed site already points `window.RTM_ASSETS_BASE` at
`https://financialmarket.page/uploads/general`, so no site change is needed.

## Secrets (Worker → Settings → Variables)

- `S3_ACCESS_KEY`
- `S3_SECRET_KEY`

Both are the Filebase keys from the FinancialMarket `.env.local`
(`S3_ACCESS_KEY` / `S3_SECRET_KEY`). The bucket stays private.

## Deploy

Paste `rtm-assets.js` into the worker editor (Workers & Pages → rtm-assets →
Edit code), or upload it with the Cloudflare API:

```
PUT /accounts/<account_id>/workers/scripts/rtm-assets
```

## Notes

- Only names matching `rtm-(img|thumb)-<40 hex>.(webp|png|jpg|jpeg|gif)` are
  served; everything else returns 404, so the rest of the bucket (backups,
  app uploads) is not exposed.
- Responses are cached at the edge for 7 days (`immutable`).
- Free plan: 100k requests/day, no card required.
