'use strict';
// AI Gateway Monitor — real server (Node.js, zero dependencies).
// Serves the UI and runs the real work server-side via /api/* endpoints.
//   npm start  ->  http://localhost:3000
const http = require('http');
const fs = require('fs');
const path = require('path');
const PORT = process.env.PORT || 3000;
const DATA = path.join(__dirname, 'data');
fs.mkdirSync(DATA, { recursive: true });

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.md': 'text/plain', '.txt': 'text/plain' };

function send(res, code, obj, type) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': type || 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 5 * 1024 * 1024) req.destroy(); });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { resolve({ _raw: s }); } });
    req.on('error', reject);
  });
}
async function fetchTimeout(url, opts, ms) {
  opts = opts || {}; ms = ms || 12000;
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: c.signal, redirect: 'follow', headers: { 'User-Agent': 'AI Gateway Monitor/1.0.0 (https://alltoolfree.site)', ...(opts.headers || {}) } });
  } finally { clearTimeout(t); }
}
function store(name, rec) {
  const f = path.join(DATA, name + '.json');
  let arr = [];
  try { arr = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
  arr.push({ ...rec, at: new Date().toISOString() });
  if (arr.length > 500) arr = arr.slice(-500);
  fs.writeFileSync(f, JSON.stringify(arr, null, 2));
  return arr;
}
function loadAll(name) {
  try { return JSON.parse(fs.readFileSync(path.join(DATA, name + '.json'), 'utf8')); } catch (e) { return []; }
}
function saveAll(name, arr) {
  fs.writeFileSync(path.join(DATA, name + '.json'), JSON.stringify(arr, null, 2));
}


const PROVIDERS = {
  openai: { url: 'https://api.openai.com/v1/chat/completions', key: () => process.env.OPENAI_API_KEY, body: (m, p) => ({ model: m, messages: [{ role: 'user', content: p }] }), text: j => (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '', tokens: j => j.usage || {} },
  anthropic: { url: 'https://api.anthropic.com/v1/messages', key: () => process.env.ANTHROPIC_API_KEY, headers: k => ({ 'x-api-key': k, 'anthropic-version': '2023-06-01' }), body: (m, p) => ({ model: m, max_tokens: 300, messages: [{ role: 'user', content: p }] }), text: j => (j.content && j.content[0] && j.content[0].text) || '', tokens: j => j.usage || {} },
  gemini: { url: m => 'https://generativelanguage.googleapis.com/v1beta/models/' + m + ':generateContent', key: () => process.env.GEMINI_API_KEY, body: (m, p) => ({ contents: [{ parts: [{ text: p }] }] }), text: j => (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts && j.candidates[0].content.parts[0] && j.candidates[0].content.parts[0].text) || '', tokens: j => j.usageMetadata || {} }
};
async function callProvider(name, model, prompt, key) {
  const p = PROVIDERS[name];
  if (!p) return { ok: false, error: 'Unknown provider' };
  const k = key || (p.key ? p.key() : '');
  if (!k) return { ok: false, error: 'No API key for ' + name + ' (set ' + name.toUpperCase() + '_API_KEY or pass one)' };
  const url = typeof p.url === 'function' ? p.url(model) + '?key=' + k : p.url;
  const headers = { 'Content-Type': 'application/json', ...(p.headers ? p.headers(k) : { Authorization: 'Bearer ' + k }) };
  const t0 = Date.now();
  try {
    const r = await fetchTimeout(url, { method: 'POST', headers, body: JSON.stringify(p.body(model, prompt)) }, 30000);
    const j = await r.json().catch(() => ({}));
    const latency = Date.now() - t0;
    if (!r.ok) return { ok: false, provider: name, status: r.status, latencyMs: latency, error: (j.error && j.error.message) || ('HTTP ' + r.status) };
    const u = p.tokens(j);
    const tokens = (u.input_tokens || u.prompt_tokens || 0) + (u.output_tokens || u.completion_tokens || 0);
    return { ok: true, provider: name, model, latencyMs: latency, tokens, text: p.text(j) };
  } catch (e) { return { ok: false, provider: name, error: String(e.message || e) }; }
}
async function handleCheck(body) {
  let res = await callProvider(body.provider || 'openai', body.model || 'gpt-4o-mini', body.prompt || '', body.apiKey || '');
  if (!res.ok && body.fallback && body.provider !== 'openai') res = await callProvider('openai', 'gpt-4o-mini', body.prompt || '', body.apiKey || '');
  store('history', { provider: res.provider || body.provider, model: res.model || body.model, ok: res.ok, latencyMs: res.latencyMs || 0, tokens: res.tokens || 0 });
  return res;
}


const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && u.pathname === '/api/health') return send(res, 200, { ok: true, product: 'ai-gateway-monitor', version: '1.0.0', time: new Date().toISOString() });
    if (req.method === 'GET' && u.pathname === '/api/history') return send(res, 200, loadAll('history'));
    if (req.method === 'POST' && u.pathname === '/api/check') {
      const body = await readBody(req);
      const out = await handleCheck(body);
      return send(res, 200, out);
    }
    if (req.method === 'GET') {
      const p = u.pathname === '/' ? '/index.html' : u.pathname;
      const fp = path.join(__dirname, p);
      if (!fp.startsWith(__dirname)) return send(res, 403, { error: 'forbidden' });
      if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
        res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
        return fs.createReadStream(fp).pipe(res);
      }
      return send(res, 404, { error: 'not found' });
    }
    return send(res, 404, { error: 'unknown route' });
  } catch (e) {
    return send(res, 500, { error: String((e && e.message) || e) });
  }
});
server.listen(PORT, () => console.log('AI Gateway Monitor listening on http://localhost:' + PORT));

