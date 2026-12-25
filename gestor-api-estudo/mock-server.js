// Servidor MOCK de estudo — API genérica de clientes (sem IPTV, sem credenciais reais).
// Uso: node mock-server.js  -> http://127.0.0.1:8790
// Credenciais FICTÍCIAS de estudo: client_id=gestor-demo / client_secret=demo-secret
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 8790;
const DEMO = { client_id: 'gestor-demo', client_secret: 'demo-secret' };
const tokens = new Map(); // token -> expiresAt
let seq = 3;
let clients = [
  { id: 'srv-1', name: 'Cliente Exemplo A', plan: 'Mensal', value: 29.9, due: '2027-01-15', updated_at: new Date().toISOString() },
  { id: 'srv-2', name: 'Cliente Exemplo B', plan: 'Trimestral', value: 79.9, due: '2027-02-01', updated_at: new Date().toISOString() },
];

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS' });
  res.end(body);
}
function readBody(req) {
  return new Promise(resolve => { let d = ''; req.on('data', c => d += c); req.on('end', () => {
    try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } }); });
}
function authed(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return false;
  const exp = tokens.get(m[1]);
  return !!exp && Date.now() < exp;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname.replace(/\/$/, '') || '/';
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (path === '/health') return send(res, 200, { ok: true, service: 'gestor-mock', time: new Date().toISOString() });

  if (path === '/auth/token' && req.method === 'POST') {
    const b = await readBody(req);
    if (b.client_id !== DEMO.client_id || b.client_secret !== DEMO.client_secret)
      return send(res, 401, { error: 'invalid_client', hint: 'use as credenciais fictícias do estudo' });
    const token = 'demo_' + crypto.randomBytes(18).toString('hex');
    const expires_in = 900; // 15 min
    tokens.set(token, Date.now() + expires_in * 1000);
    return send(res, 200, { access_token: token, token_type: 'Bearer', expires_in });
  }

  if (!authed(req)) return send(res, 401, { error: 'unauthorized', hint: 'POST /auth/token e envie Authorization: Bearer <token>' });

  if (path === '/clients' && req.method === 'GET') return send(res, 200, { clients });
  if (path === '/clients' && req.method === 'POST') {
    const b = await readBody(req);
    if (!b.name) return send(res, 422, { error: 'name_required' });
    const c = { id: 'srv-' + (seq++), name: String(b.name), plan: b.plan || 'Mensal',
      value: +b.value || 0, due: b.due || '', updated_at: new Date().toISOString() };
    clients.push(c); return send(res, 201, { client: c });
  }
  const mId = /^\/clients\/(.+)$/.exec(path);
  if (mId && req.method === 'PUT') {
    const c = clients.find(x => x.id === decodeURIComponent(mId[1]));
    if (!c) return send(res, 404, { error: 'not_found' });
    const b = await readBody(req);
    for (const k of ['name', 'plan', 'value', 'due']) if (b[k] !== undefined) c[k] = k === 'value' ? +b[k] : b[k];
    c.updated_at = new Date().toISOString();
    return send(res, 200, { client: c });
  }
  if (mId && req.method === 'DELETE') {
    const before = clients.length;
    clients = clients.filter(x => x.id !== decodeURIComponent(mId[1]));
    return before === clients.length ? send(res, 404, { error: 'not_found' }) : send(res, 200, { deleted: true });
  }
  if (path === '/sync' && req.method === 'POST') {
    // Recebe mudanças offline [{op:'create'|'update'|'delete', client:{...}}] e devolve o estado do servidor.
    const b = await readBody(req);
    const applied = [];
    for (const ch of (b.changes || [])) {
      if (ch.op === 'create' && ch.client?.name) {
        const c = { ...ch.client, id: 'srv-' + (seq++), updated_at: new Date().toISOString() };
        clients.push(c); applied.push({ op: 'create', local_id: ch.client.id, server_id: c.id });
      } else if (ch.op === 'update') {
        const c = clients.find(x => x.id === ch.client?.id);
        if (c && String(ch.client.updated_at || '') >= String(c.updated_at)) { Object.assign(c, ch.client, { updated_at: new Date().toISOString() }); applied.push({ op: 'update', id: c.id }); }
        else applied.push({ op: 'update', id: ch.client?.id, conflict: true, server: c || null });
      } else if (ch.op === 'delete') {
        clients = clients.filter(x => x.id !== ch.client?.id); applied.push({ op: 'delete', id: ch.client?.id });
      }
    }
    return send(res, 200, { applied, clients, synced_at: new Date().toISOString() });
  }
  return send(res, 404, { error: 'route_not_found', routes: ['GET /health', 'POST /auth/token', 'GET/POST /clients', 'PUT/DELETE /clients/:id', 'POST /sync'] });
});
if (require.main === module) server.listen(PORT, '127.0.0.1', () => console.log('Mock Gestor API em http://127.0.0.1:' + PORT));
module.exports = server;
