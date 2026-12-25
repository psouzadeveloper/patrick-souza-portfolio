// Teste do estudo: sobe o mock em porta efêmera e exercita auth/CRUD/sync offline.
const assert = require('assert');
const server = require('./mock-server');
const GestorConnector = require('./connector');

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  try {
    const bad = new GestorConnector({ baseUrl, clientId: 'x', clientSecret: 'y' });
    await assert.rejects(() => bad.connect(), /invalid_client/);
    const c = new GestorConnector({ baseUrl, clientId: 'gestor-demo', clientSecret: 'demo-secret' });
    assert.strictEqual((await c.health()).ok, true);
    await assert.rejects(() => c.listClients(), /unauthorized/); // sem token = 401
    await c.connect(); assert.ok(c.connected);
    assert.strictEqual((await c.listClients()).length, 2);
    const created = await c.createClient({ name: 'Cliente Teste', plan: 'Mensal', value: 29.9, due: '2027-01-20' });
    assert.ok(created.id.startsWith('srv-'));
    const upd = await c.updateClient(created.id, { plan: 'Anual' });
    assert.strictEqual(upd.plan, 'Anual');
    c.online = false;
    await c.createClient({ id: 'local-1', name: 'Offline Um', plan: 'Mensal', value: 10, due: '2027-03-01' });
    await c.deleteClient(created.id);
    assert.strictEqual(c.queue.length, 2);
    c.online = true;
    const s = await c.sync();
    assert.strictEqual(s.pushed, 2);
    assert.ok(s.clients.some(x => x.name === 'Offline Um'));
    assert.ok(!s.clients.some(x => x.id === created.id));
    console.log('TESTES OK: auth token, 401 sem token, CRUD, fila offline e sync');
  } finally { server.close(); }
})().catch(e => { console.error(e); process.exit(1); });
