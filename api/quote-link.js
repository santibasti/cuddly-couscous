// GET /quote/<token>  →  a tiny page whose link preview says "TOPMOP QUOTATION", then opens the client's quotation page (/#/q/<token>).
// The part after "#" never reaches a server, so the old /#/q/ links can only show the app's general preview; this path link can show its own.
export default function handler(req, res) {
  const token = String(req.query?.token ?? '');
  const ok = /^[A-Za-z0-9_-]{6,64}$/.test(token);
  const dest = ok ? `/#/q/${token}` : '/';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');
  res.status(ok ? 200 : 404).send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>TOPMOP QUOTATION</title><meta property="og:title" content="TOPMOP QUOTATION"><meta property="og:type" content="website"><meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0;url=${dest}"></head><body><script>location.replace(${JSON.stringify(dest)});</script><p><a href="${dest}">Open your quotation</a></p></body></html>`);
}
