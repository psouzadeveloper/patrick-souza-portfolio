// Conector genérico de estudo: auth por token + CRUD + fila offline/sync.
// Em produção: baseUrl/token só no servidor (nunca credencial real no navegador).
class GestorConnector {
  constructor({ baseUrl, clientId, clientSecret, fetchImpl } = {}) {
    this.baseUrl = String(baseUrl || 'http://127.0.0.1:8790').replace(/\/$/, '');
    this.clientId = clientId; this.clientSecret = clientSecret;
    this.fetch = fetchImpl || fetch;
    this.token = null; this.tokenExpires = 0; this.online = true; this.queue = [];
  }
  async request(method, path, body) {
    const res = await this.fetch(this.baseUrl + path, {
      method, headers: { 'Content-Type': 'application/json',
        ...(this.token ? { Authorization: 'Bearer ' + this.token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(data.error || ('HTTP ' + res.status)); e.status = res.status; e.data = data; throw e; }
    return data;
  }
  async connect() {
    const d = await this.request('POST', '/auth/token', { client_id: this.clientId, client_secret: this.clientSecret });
    this.token = d.access_token; this.tokenExpires = Date.now() + d.expires_in * 1000;
    return { connected: true, expires_in: d.expires_in };
  }
  get connected() { return !!this.token && Date.now() < this.tokenExpires; }
  async health() { return this.request('GET', '/health'); }
  async listClients() { return (await this.request('GET', '/clients')).clients; }
  // CRUD com fila offline: sem conexão, a mudança entra na fila e vai no próximo sync().
  async createClient(client) {
    if (!this.online) { this.queue.push({ op: 'create', client }); return { queued: true }; }
    return (await this.request('POST', '/clients', client)).client;
  }
  async updateClient(id, patch) {
    if (!this.online) { this.queue.push({ op: 'update', client: { id, ...patch, updated_at: new Date().toISOString() } }); return { queued: true }; }
    return (await this.request('PUT', '/clients/' + encodeURIComponent(id), patch)).client;
  }
  async deleteClient(id) {
    if (!this.online) { this.queue.push({ op: 'delete', client: { id } }); return { queued: true }; }
    return this.request('DELETE', '/clients/' + encodeURIComponent(id));
  }
  async sync() {
    if (!this.connected) await this.connect();
    const changes = this.queue.splice(0);
    const d = await this.request('POST', '/sync', { changes });
    return { pushed: changes.length, applied: d.applied, clients: d.clients, synced_at: d.synced_at };
  }
}
if (typeof module !== 'undefined') module.exports = GestorConnector;
