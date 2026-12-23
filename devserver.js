// Local development server: serves the pages and runs Code.gs against an in-memory sheet.
// node devserver.js  →  http://localhost:8787/index.html?api=http://localhost:8787/api
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
require.extensions['.gs'] = require.extensions['.js'];
const B = require('./Code.gs');
const tables = {}; Object.keys(B.SHEETS).forEach(n => tables[n] = []);
B.DEFAULT_SETTINGS.forEach(d => tables.Settings.push({ key: d[0], value: d[1], note: d[2] }));
const cache = {};
const props = { TOKEN_SECRET: crypto.randomUUID(), ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || 'admin-dev', STAFF_PASSWORD: process.env.STAFF_PASSWORD || 'staff-dev' };
const S = v => String(v ?? '');
B.setPlatform({
  now: () => Date.now() + (Number(process.env.CLOCK_OFFSET_MS) || 0),
  randomBytes: () => Array.from(crypto.randomBytes(32)),
  sha256: s => crypto.createHash('sha256').update(s).digest('hex'),
  hmac: (s, k) => crypto.createHmac('sha256', k).update(s).digest('base64url'),
  prop: k => props[k] || null, cacheGet: k => cache[k] ?? null, cachePut: (k, v) => { cache[k] = String(v); },
  withLock: fn => fn(), http: () => ({ code: 200, text: '{}' }),
  store: {
    all: n => tables[n].map((r, i) => ({ ...r, _row: i + 2 })),
    find: (n, k, v) => { const i = tables[n].findIndex(r => S(r[k]) === S(v)); return i < 0 ? null : { ...tables[n][i], _row: i + 2 }; },
    insert: (n, o) => { const c = { ...o }; delete c._row; for (const k in c) c[k] = S(c[k]); tables[n].push(c); },
    update: (n, o) => { const c = { ...o }; const i = c._row - 2; delete c._row; for (const k in c) c[k] = S(c[k]); tables[n][i] = c; },
    settings: () => Object.fromEntries(tables.Settings.map(r => [r.key, r.value])),
    setSetting: (k, v) => { const r = tables.Settings.find(r => r.key === k); if (r) r.value = v; else tables.Settings.push({ key: k, value: v }); },
    bumpEvent: (type, date) => { const r = tables.Events.find(r => r.type === type && r.date === date); if (r) r.count = S(+r.count + 1); else tables.Events.push({ date, type, count: '1' }); }
  }
});
http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.url === '/api' && req.method === 'POST') {
    let b = ''; req.on('data', c => b += c); req.on('end', () => {
      let j = {}; try { j = JSON.parse(b); } catch (e) { }
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(B.handle(j)));
    }); return;
  }
  const f = path.join(__dirname, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  if (!f.startsWith(__dirname) || !fs.existsSync(f)) { res.statusCode = 404; return res.end('not found'); }
  res.setHeader('Content-Type', f.endsWith('.html') ? 'text/html' : 'text/plain'); fs.createReadStream(f).pipe(res);
}).listen(8787, () => console.log('http://localhost:8787/index.html?api=http://localhost:8787/api'));
