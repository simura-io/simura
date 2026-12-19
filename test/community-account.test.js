const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const { createProduct } = require('../app');
const { SimulationManager } = require('../lib/simulation/manager');
const { PostgresStore } = require('../lib/storage/postgres-store');

test('a new local account can use the console and diagnose a saved gateway', async () => {
    let account;
    let session;
    const pool = {
        async query(sql, params = []) {
            if (sql.startsWith('UPDATE login_sessions SET revoked_at')) return { rowCount: 0 };
            if (sql.startsWith('SELECT 1 FROM app_accounts')) return { rowCount: Number(Boolean(account)) };
            if (sql.startsWith('INSERT INTO app_accounts')) {
                if (account) return { rowCount: 0 };
                account = { id: 1, email: params[0] };
                return { rowCount: 1, rows: [account] };
            }
            if (sql.startsWith('INSERT INTO login_sessions')) {
                session = { hash: params[1], account_id: params[0], session_id: 1, email: account.email, role: 'user' };
                return { rowCount: 1 };
            }
            if (sql.includes('FROM login_sessions s JOIN app_accounts')) {
                return { rows: session?.hash.equals(params[0]) ? [session] : [] };
            }
            if (sql.startsWith('UPDATE workspace_state')) return { rowCount: 1 };
            throw new Error('Unexpected query: ' + sql);
        }
    };
    const store = new PostgresStore(pool);
    const manager = new SimulationManager({ store });
    const { io, server } = createProduct({ pool, store, manager, setupToken: 'local-test-setup' });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    try {
        const base = 'http://127.0.0.1:' + server.address().port;
        assert.equal((await fetch(base + '/api/simulations')).status, 401);
        assert.deepEqual(await (await fetch(base + '/healthz')).json(), { status: 'ready' });
        const setup = await fetch(base + '/auth/setup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Setup-Token': 'local-test-setup' },
            body: JSON.stringify({ email: 'local@example.test', password: 'a-local-test-password-8' })
        });
        assert.equal(setup.status, 201);
        const cookie = setup.headers.get('set-cookie').split(';', 1)[0];
        assert.equal((await fetch(base + '/console.html', { headers: { cookie } })).status, 200);
        const simulation = await fetch(base + '/api/simulations', {
            method: 'POST',
            headers: { cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Local test', mode: 'network' })
        });
        assert.equal(simulation.status, 201);
        const { id, name } = await simulation.json();
        assert.equal(name, 'Local test');
        const path = base + '/api/simulations/' + id;
        const diagnosticUrl = path + '/connection-diagnostic';
        assert.equal((await fetch(diagnosticUrl)).status, 401);
        assert.equal((await fetch(diagnosticUrl, { headers: { cookie } })).status, 404);

        const jsonHeaders = { cookie, 'Content-Type': 'application/json' };
        const serverResponse = await fetch(base + '/api/network-servers', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ name: 'Local network server', host: '127.0.0.1', port: 1701 })
        });
        assert.equal(serverResponse.status, 201);
        const networkServer = await serverResponse.json();
        const gatewayResponse = await fetch(path + '/gateways', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ name: 'Local gateway', networkServerId: networkServer.id })
        });
        assert.equal(gatewayResponse.status, 201);
        const gateway = await gatewayResponse.json();
        const diagnostic = await fetch(diagnosticUrl + '?gatewayId=' + gateway.id, { headers: { cookie } });
        assert.equal(diagnostic.status, 200);
        assert.deepEqual(await diagnostic.json(), {
            host: '127.0.0.1', port: 1701, addresses: ['127.0.0.1'], reachable: true
        });
        assert.equal((await fetch(diagnosticUrl + '?gatewayId=missing', { headers: { cookie } })).status, 404);

        const update = await fetch(base + '/api/network-servers/' + networkServer.id, {
            method: 'PUT',
            headers: jsonHeaders,
            body: JSON.stringify({ host: 'simura-test.invalid' })
        });
        assert.equal(update.status, 200);
        const failed = await fetch(diagnosticUrl, { headers: { cookie } });
        assert.equal(failed.status, 400);
        assert.deepEqual(await failed.json(), { error: 'Unable to resolve network server' });
        const status = await fetch(path + '/status', { headers: { cookie } });
        assert.equal((await status.json()).status, 'stopped');
    } finally {
        await io.close();
    }
});
