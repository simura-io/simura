const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const argon2 = require('argon2');
const { Pool } = require('pg');
const { Server } = require('socket.io');
const { GatewayRunner, SimulationManager } = require('./lib/simulation/manager');
const regions = require('./lib/regions');
const { PostgresStore } = require('./lib/storage/postgres-store');

const COOKIE = 'simura_session';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SESSION_MS = 8 * 60 * 60 * 1000;

function cookieValue(header = '') {
    const part = header.split(';').map((item) => item.trim()).find((item) => item.startsWith(`${COOKIE}=`));
    return part ? decodeURIComponent(part.slice(COOKIE.length + 1)) : null;
}
function digest(value) { return crypto.createHash('sha256').update(value).digest(); }
function validPassword(value) {
    return typeof value === 'string' && value.length >= 12 && value.length <= 1024
        && /[A-Za-z]/.test(value) && /[0-9]/.test(value);
}
function validEmail(value) {
    return typeof value === 'string' && value.length <= 254 && EMAIL.test(value)
        && value === value.trim() && value === value.toLowerCase();
}
function networkServerInput(input = {}, existing = {}) {
    const name = String(input.name ?? existing.name ?? '').trim();
    const host = String(input.host ?? existing.host ?? '').trim();
    const port = Number(input.port ?? existing.port);
    if (!name || name.length > 120 || !host || host.length > 253 || /[:/\\\s]/.test(host)
        || !Number.isInteger(port) || port < 1 || port > 65535)
        throw Object.assign(new Error('Enter a network server name, hostname or IPv4 address, and UDP port 1–65535'), { status: 400 });
    return { id: existing.id || crypto.randomUUID(), name, host, port };
}
function sameOrigin(req) {
    const origin = req.get('origin');
    if (!origin) return true;
    try { return new URL(origin).host === req.get('host'); } catch { return false; }
}
function setSessionCookie(res, token, secure = false) {
    res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'strict', secure, maxAge: SESSION_MS, path: '/' });
}

function createProduct({ pool, store, manager, setupToken = process.env.SETUP_TOKEN }) {
    const app = express();
    const server = http.createServer(app);
    const io = new Server(server, { serveClient: true });
    app.disable('x-powered-by');
    app.use(express.json({ limit: '64kb' }));
    app.use((req, res, next) => {
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !sameOrigin(req))
            return res.status(403).json({ error: 'Origin denied' });
        next();
    });

    async function expireIdleSessions() {
        const expired = await pool.query(`UPDATE login_sessions SET revoked_at=now()
            WHERE revoked_at IS NULL AND last_activity_at < now() - interval '30 minutes'
            RETURNING id`);
        if (!expired.rowCount) return;
        const remaining = await pool.query(`SELECT 1 FROM login_sessions
            WHERE revoked_at IS NULL AND expires_at>now()
              AND last_activity_at > now() - interval '30 minutes' LIMIT 1`);
        if (!remaining.rowCount) {
            for (const simulation of manager.simulations.values())
                if (['running', 'paused'].includes(simulation.statusValue)) simulation.stop();
            await store.flush();
        }
        const ids = new Set(expired.rows.map((row) => String(row.id)));
        for (const socket of io.sockets.sockets.values())
            if (ids.has(String(socket.data.sessionId))) socket.disconnect(true);
    }
    const idleTimer = setInterval(() => expireIdleSessions().catch((error) =>
        console.error('Idle session cleanup failed:', error)), 60 * 1000);
    idleTimer.unref();

    async function session(req) {
        await expireIdleSessions();
        const token = cookieValue(req.headers.cookie);
        if (!token) return null;
        const result = await pool.query(`SELECT s.id AS session_id,a.id AS account_id,a.email,a.role
            FROM login_sessions s JOIN app_accounts a ON a.id=s.account_id
            WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now()
              AND s.last_activity_at > now() - interval '30 minutes'`, [digest(token)]);
        return result.rows[0] || null;
    }
    async function auth(req, res, next) {
        try {
            const account = await session(req);
            if (!account) return res.status(401).json({ error: 'Unauthorized' });
            req.account = account;
            next();
        } catch (error) { next(error); }
    }
    async function issueSession(res, accountId, secure) {
        const token = crypto.randomBytes(32).toString('base64url');
        await pool.query('INSERT INTO login_sessions (account_id,token_hash,expires_at) VALUES ($1,$2,$3)',
            [accountId, digest(token), new Date(Date.now() + SESSION_MS)]);
        setSessionCookie(res, token, secure);
    }
    let apiQueue = Promise.resolve();
    function run(handler) {
        return async (req, res, next) => {
            try {
                const operation = apiQueue.catch(() => {}).then(async () => {
                    try {
                        const result = await handler(req);
                        await store.flush();
                        return result;
                    } catch (error) {
                        await store.flush().catch(() => {});
                        if (JSON.stringify(manager.data) !== JSON.stringify(store.load())) manager.restoreCommitted();
                        throw error;
                    }
                });
                apiQueue = operation;
                const result = await operation;
                res.status(result.status || 200).json(result.body);
            } catch (error) {
                if (error.status) return res.status(error.status).json({ error: error.message });
                next(error);
            }
        };
    }

    app.get('/healthz', (_req, res) => res.json({ status: 'ready' }));
    app.get('/auth/setup-status', async (_req, res, next) => {
        try {
            const result = await pool.query('SELECT 1 FROM app_accounts LIMIT 1');
            res.json({ setupRequired: !result.rowCount, setupConfigured: Boolean(setupToken) });
        } catch (error) { next(error); }
    });
    app.post('/auth/setup', async (req, res, next) => {
        try {
            if (!setupToken) return res.status(503).json({ error: 'SETUP_TOKEN is required' });
            const supplied = req.get('x-setup-token') || '';
            const a = Buffer.from(supplied), b = Buffer.from(setupToken);
            if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
                return res.status(403).json({ error: 'Invalid setup token' });
            const { email, password, role } = req.body || {};
            if (!validEmail(email) || !validPassword(password)
                || (role !== undefined && role !== 'user'))
                return res.status(400).json({ error: 'Invalid account' });
            const hash = await argon2.hash(password, { type: argon2.argon2id });
            const inserted = await pool.query(`INSERT INTO app_accounts (id,role,email,password_hash)
                VALUES (1,'user',$1,$2) ON CONFLICT DO NOTHING RETURNING id`, [email, hash]);
            if (!inserted.rowCount) return res.status(409).json({ error: 'Account already exists' });
            await issueSession(res, inserted.rows[0].id, req.secure);
            return res.status(201).json({ role: 'user', email });
        } catch (error) { next(error); }
    });
    app.post('/auth/login', async (req, res, next) => {
        try {
            const email = typeof req.body?.email === 'string' ? req.body.email.toLowerCase() : '';
            const password = req.body?.password;
            const found = await pool.query('SELECT id,email,password_hash FROM app_accounts WHERE email=$1', [email]);
            if (!found.rowCount || typeof password !== 'string'
                || !(await argon2.verify(found.rows[0].password_hash, password)))
                return res.status(401).json({ error: 'Invalid credentials' });
            await issueSession(res, found.rows[0].id, req.secure);
            return res.json({ role: 'user', email: found.rows[0].email });
        } catch (error) { next(error); }
    });
    app.get('/auth/me', auth, (req, res) => res.json({ email: req.account.email, role: req.account.role }));
    app.post('/auth/activity', auth, async (req, res, next) => {
        try {
            await pool.query('UPDATE login_sessions SET last_activity_at=now() WHERE id=$1 AND revoked_at IS NULL',
                [req.account.session_id]);
            res.json({ active: true });
        } catch (error) { next(error); }
    });
    app.get('/console.html', auth, (_req, res) => {
        res.set('Cache-Control', 'no-store');
        res.sendFile(path.join(__dirname, 'public', 'console.html'));
    });
    app.post('/auth/password', auth, async (req, res, next) => {
        try {
            const { currentPassword, newPassword } = req.body || {};
            if (!validPassword(newPassword)) return res.status(400).json({ error: 'Invalid new password' });
            const client = await pool.connect();
            try {
                await client.query('BEGIN');
                const account = await client.query('SELECT password_hash FROM app_accounts WHERE id=1 FOR UPDATE');
                if (!account.rowCount || typeof currentPassword !== 'string'
                    || !(await argon2.verify(account.rows[0].password_hash, currentPassword))) {
                    await client.query('ROLLBACK');
                    return res.status(403).json({ error: 'Current password is incorrect' });
                }
                const hash = await argon2.hash(newPassword, { type: argon2.argon2id });
                await client.query('UPDATE app_accounts SET password_hash=$1,updated_at=now() WHERE id=1', [hash]);
                await client.query('UPDATE login_sessions SET revoked_at=now() WHERE account_id=1 AND id<>$1 AND revoked_at IS NULL',
                    [req.account.session_id]);
                await client.query('COMMIT');
            } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
            finally { client.release(); }
            for (const socket of io.sockets.sockets.values())
                if (socket.data.sessionId !== req.account.session_id) socket.disconnect(true);
            return res.json({ success: true });
        } catch (error) { next(error); }
    });
    app.post('/auth/logout', auth, async (req, res, next) => {
        try {
            await pool.query('UPDATE login_sessions SET revoked_at=now() WHERE id=$1', [req.account.session_id]);
            res.clearCookie(COOKIE, { path: '/' });
            for (const socket of io.sockets.sockets.values())
                if (socket.data.sessionId === req.account.session_id) socket.disconnect(true);
            res.json({ success: true });
        } catch (error) { next(error); }
    });

    app.get('/api/export', auth, (_req, res) => {
        res.set('Cache-Control', 'no-store');
        res.attachment('simura-workspace.json').json(store.load());
    });

    app.get('/api/regions', auth, run(async () => ({ body: { regions: Object.values(regions.REGIONS).map((region) => ({
        id: region.id, defaultChannels: region.joinChannels.slice(0, region.id === 'EU868' ? 3 : 8)
            .map((frequency) => frequency / 1000000)
    })) } })));
    app.get('/api/account/overview', auth, run(async (req) => ({ body: {
        email: req.account.email,
        onboardingSeenAt: manager.data.onboardingSeenAt || null
    } })));
    app.post('/api/account/onboarding-seen', auth, run(async () => {
        if (!manager.data.onboardingSeenAt) {
            manager.data.onboardingSeenAt = new Date().toISOString();
            await manager.persist();
        }
        return { body: { onboardingSeenAt: manager.data.onboardingSeenAt } };
    }));
    app.get('/api/status', auth, run(async () => ({ body: manager.list()[0] || { status: 'stopped' } })));

    app.get('/api/workspace', auth, run(async () => ({ body: { simulations: manager.list() } })));
    app.get('/api/simulations', auth, run(async () => ({ body: { simulations: manager.list() } })));
    app.post('/api/simulations', auth, run(async (req) => {
        return { status: 201, body: manager.create(req.body || {}).publicView(false) };
    }));
    app.get('/api/simulations/:id', auth, run(async (req) => ({ body: manager.get(req.params.id).publicView(false) })));
    app.put('/api/simulations/:id', auth, run(async (req) => {
        const simulation = manager.get(req.params.id);
        if (simulation.statusValue !== 'stopped') throw Object.assign(new Error('Stop the simulation before renaming it'), { status: 409 });
        const name = String(req.body?.name || '').trim();
        if (!name || name.length > 120) throw Object.assign(new Error('Simulation name must be 1–120 characters'), { status: 400 });
        simulation.name = name;
        simulation.persist();
        return { body: simulation.publicView(false) };
    }));
    app.get('/api/simulations/:id/status', auth, run(async (req) => ({ body: manager.get(req.params.id).publicView(false) })));
    app.get('/api/simulations/:id/events', auth, run(async (req) => ({ body: {
        events: manager.get(req.params.id).eventsSince(req.query.since).slice(-500)
    } })));
    app.get('/api/simulations/:id/connection-diagnostic', auth, async (req, res, next) => {
        try {
            const simulation = manager.get(req.params.id);
            const { gatewayId } = req.query;
            const gateway = gatewayId === undefined
                ? simulation.gateways.values().next().value
                : simulation.gateways.get(gatewayId);
            if (!gateway) return res.status(404).json({ error: 'Gateway not found' });

            const config = manager.resolveGatewayConfig(gateway);
            const runner = new GatewayRunner(simulation, config);
            try {
                const diagnostic = await runner.diagnostic();
                res.set('Cache-Control', 'no-store');
                return res.json(diagnostic);
            } catch {
                return res.status(400).json({ error: 'Unable to resolve network server' });
            }
        } catch (error) { next(error); }
    });
    app.delete('/api/simulations/:id', auth, run(async (req) => {
        manager.remove(req.params.id); return { body: { success: true } };
    }));
    for (const action of ['start', 'pause', 'resume', 'stop'])
        app.post(`/api/simulations/:id/${action}`, auth, run(async (req) => {
            const simulation = manager.get(req.params.id);
            return { body: await simulation[action]() };
        }));
    for (const [plural, add, update, remove] of [
        ['gateways', 'addGateway', 'updateGateway', 'removeGateway'],
        ['devices', 'addDevice', 'updateDevice', 'removeDevice'],
        ['scenarios', 'addScenario', 'updateScenario', 'removeScenario']
    ]) {
        app.get(`/api/simulations/:id/${plural}`, auth, run(async (req) => ({ body: {
            [plural]: [...manager.get(req.params.id)[plural].values()].map((item) => plural === 'devices'
                ? require('./lib/simulation/manager').publicDevice(item, false) : item)
        } })));
        app.post(`/api/simulations/:id/${plural}`, auth, run(async (req) => {
            return { status: 201, body: manager.get(req.params.id)[add](req.body || {}) };
        }));
        app.put(`/api/simulations/:id/${plural}/:itemId`, auth, run(async (req) => {
            return { body: manager.get(req.params.id)[update](req.params.itemId, req.body || {}) };
        }));
        app.delete(`/api/simulations/:id/${plural}/:itemId`, auth, run(async (req) => {
            manager.get(req.params.id)[remove](req.params.itemId); return { body: { success: true } };
        }));
    }
    app.post('/api/simulations/:id/devices/:deviceId/join', auth, run(async (req) => ({ status: 202,
        body: await manager.get(req.params.id).joinDevice(req.params.deviceId) })));
    app.post('/api/simulations/:id/devices/:deviceId/uplinks', auth, run(async (req) => ({
        body: await manager.get(req.params.id).uplinkDevice(req.params.deviceId, req.body || {})
    })));
    app.post('/api/simulations/:id/devices/import', auth, run(async (req) => {
        const inputs = req.body?.devices;
        if (!Array.isArray(inputs) || !inputs.length || inputs.length > 1000)
            throw Object.assign(new Error('Import must contain 1–1000 devices'), { status: 400 });
        return { status: 201, body: { devices: manager.get(req.params.id).importDevices(inputs) } };
    }));
    app.get('/api/network-servers', auth, run(async () => ({ body: { network_servers: [...manager.networkServers.values()] } })));
    app.post('/api/network-servers', auth, run(async (req) => {
        const server = networkServerInput(req.body);
        manager.setNetworkServer(server); manager.persist();
        return { status: 201, body: server };
    }));
    app.put('/api/network-servers/:id', auth, run(async (req) => {
        const existing = manager.networkServers.get(req.params.id);
        if (!existing) throw Object.assign(new Error('Network server not found'), { status: 404 });
        const inUse = [...manager.simulations.values()].some((simulation) =>
            simulation.statusValue !== 'stopped' && [...simulation.gateways.values()].some((gateway) =>
                gateway.networkServerId === existing.id));
        if (inUse) throw Object.assign(new Error('Stop simulations using this network server before editing it'), { status: 409 });
        const server = networkServerInput(req.body, existing);
        manager.setNetworkServer(server); manager.persist();
        return { body: server };
    }));
    app.delete('/api/network-servers/:id', auth, run(async (req) => {
        if (!manager.networkServers.has(req.params.id))
            throw Object.assign(new Error('Network server not found'), { status: 404 });
        const used = [...manager.simulations.values()].some((simulation) =>
            [...simulation.gateways.values()].some((gateway) => gateway.networkServerId === req.params.id));
        if (used) throw Object.assign(new Error('Reassign gateways before deleting this network server'), { status: 409 });
        manager.removeNetworkServer(req.params.id); manager.persist();
        return { body: { success: true } };
    }));

    io.use(async (socket, next) => {
        try {
            const account = await session({ headers: socket.handshake.headers });
            if (!account) return next(new Error('Unauthorized'));
            socket.data.sessionId = account.session_id;
            next();
        } catch (error) { next(error); }
    });
    io.on('connection', (socket) => {
        const onEvent = (event) => {
            if (socket.data.simulationId === event.simulationId) socket.emit('simulation_event', event);
        };
        manager.on('event', onEvent);
        socket.on('subscribe_simulation', async (simulationId) => {
            try {
                const stillActive = await pool.query(`SELECT 1 FROM login_sessions
                    WHERE id=$1 AND revoked_at IS NULL AND expires_at>now()`, [socket.data.sessionId]);
                if (!stillActive.rowCount) return socket.disconnect(true);
                manager.get(simulationId);
                socket.data.simulationId = simulationId;
                socket.emit('simulation_status', { simulationId });
            } catch (error) { socket.emit('simulation_error', { error: error.message || 'Simulation unavailable' }); }
        });
        socket.on('disconnect', () => manager.off('event', onEvent));
    });

    app.use(express.static(path.join(__dirname, 'public')));
    app.use((error, _req, res, _next) => {
        if (error.status) return res.status(error.status).json({ error: error.message });
        console.error('Request failed:', error);
        return res.status(500).json({ error: 'Request failed' });
    });
    return { app, server, io, pool, store, manager };
}

async function start() {
    const pool = new Pool(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {
        host: process.env.PGHOST, port: Number(process.env.PGPORT || 5432),
        database: process.env.PGDATABASE, user: process.env.PGUSER, password: process.env.PGPASSWORD
    });
    const store = await PostgresStore.open(pool);
    const manager = new SimulationManager({ store });
    const product = createProduct({ pool, store, manager });
    const host = process.env.HOST || '127.0.0.1';
    const port = Number(process.env.PORT || 3000);
    await new Promise((resolve) => product.server.listen(port, host, resolve));
    console.log(`SimuRa listening on ${host}:${port}`);
    return product;
}

if (require.main === module) start().catch((error) => { console.error(error); process.exitCode = 1; });
module.exports = { createProduct, start, cookieValue };
