const crypto = require('crypto');
const dgram = require('dgram');
const dns = require('dns');
const { EventEmitter } = require('events');
const { JsonStore } = require('../storage/json-store');
const lora = require('../lorawan');
const regions = require('../regions');
const payloadDisplayText = (payload) => payload.toString('utf8').replaceAll('\u0000', '\uFFFD');

const SCHEMA_VERSION = 2;
const DEFAULT_GATEWAY = {
    networkHost: '127.0.0.1',
    networkPort: 1700,
    gatewayEui: '0200000000000001',
    region: 'EU868',
    channels: [868.1, 868.3, 868.5],
    rx2Frequency: 869.525,
    rx2Datarate: 'SF12BW125',
    joinTimeout: 60000,
    maxJoinAttempts: 3,
    pullInterval: 10000
};

function id(prefix) {
    return `${prefix}_${crypto.randomUUID()}`;
}

function now() {
    return new Date().toISOString();
}

function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function scenarioSeed(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback >>> 0;
    if (Number.isInteger(value) && value >= 0 && value <= 0xffffffff) return value >>> 0;
    const text = String(value).trim();
    if (!text) return fallback >>> 0;
    return crypto.createHash('sha256').update(text).digest().readUInt32LE(0);
}

function asHex(value, bytes, name, required = true) {
    const text = String(value || '').trim().toUpperCase();
    if (!text && !required) return '';
    if (!new RegExp(`^[0-9A-F]{${bytes * 2}}$`).test(text)) throw new Error(`${name} must be ${bytes * 2} hexadecimal characters`);
    return text;
}

function gatewayConfig(value = {}) {
    const regionId = regions.normalizeRegionId(value.region || DEFAULT_GATEWAY.region);
    const profile = regions.getRegion(regionId);
    const hasChannels = Array.isArray(value.channels) && value.channels.length > 0;
    const result = {
        ...DEFAULT_GATEWAY,
        ...value,
        region: regionId,
        channels: hasChannels ? value.channels : profile.joinChannels.map((frequency) => frequency / 1000000),
        rx2Frequency: value.rx2Frequency ?? profile.defaultRx2.frequency / 1000000,
        rx2Datarate: value.rx2Datarate || regions.validateDataRate(regionId, profile.defaultRx2.dataRate, 'downlink')
    };
    result.networkHost = String(result.networkHost || '').trim();
    result.networkPort = Number(result.networkPort);
    result.networkServerId = result.networkServerId || null;
    if (result.networkServerId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(result.networkServerId))
        throw new Error('Network server ID must be a UUID');
    result.gatewayEui = asHex(result.gatewayEui, 8, 'Gateway EUI');
    result.channels = Array.isArray(result.channels) ? result.channels.map(Number) : [];
    result.rx2Frequency = Number(result.rx2Frequency);
    result.rx2Datarate = String(result.rx2Datarate || '').toUpperCase();
    result.joinTimeout = Number(result.joinTimeout);
    result.maxJoinAttempts = Number(result.maxJoinAttempts);
    result.pullInterval = Number(result.pullInterval);
    if (!result.networkHost || result.networkHost.length > 253 || /[:/\\\s]/.test(result.networkHost)) throw new Error('Network server must be a hostname or IPv4 address');
    if (!Number.isInteger(result.networkPort) || result.networkPort < 1 || result.networkPort > 65535) throw new Error('Network port must be 1-65535');
    if (!result.channels.length || result.channels.length > profile.uplinkChannels.length || result.channels.some((frequency) => {
        try { regions.validateFrequency(result.region, Math.round(frequency * 1000000)); return false; } catch { return true; }
    })) throw new Error(`Channels must contain enabled ${result.region} uplink frequencies`);
    const rx2Hz = Math.round(result.rx2Frequency * 1000000);
    if (!Number.isFinite(result.rx2Frequency) || rx2Hz < profile.frequencyRange[0] || rx2Hz > profile.frequencyRange[1]) throw new Error(`RX2 frequency is outside the ${result.region} band`);
    if (!/^SF(?:7|8|9|10|11|12)BW(?:125|250|500)$/.test(result.rx2Datarate)) throw new Error('RX2 data rate must look like SF12BW125');
    if (!Number.isInteger(result.joinTimeout) || result.joinTimeout < 1000 || result.joinTimeout > 300000) throw new Error('Join timeout must be 1000-300000 ms');
    if (!Number.isInteger(result.maxJoinAttempts) || result.maxJoinAttempts < 1 || result.maxJoinAttempts > 10) throw new Error('Maximum join attempts must be 1-10');
    if (!Number.isInteger(result.pullInterval) || result.pullInterval < 1000 || result.pullInterval > 60000) throw new Error('Pull interval must be 1000-60000 ms');
    const radio = { rssi: -72, snr: 7.5, packetLoss: 0, crcErrorRate: 0, latencyMs: 0, clockDriftPpm: 0, ...(value.radio || {}) };
    for (const key of ['rssi', 'snr', 'packetLoss', 'crcErrorRate', 'latencyMs', 'clockDriftPpm']) radio[key] = Number(radio[key]);
    if (!Number.isFinite(radio.rssi) || radio.rssi < -200 || radio.rssi > 20) throw new Error('Radio RSSI must be between -200 and 20 dBm');
    if (!Number.isFinite(radio.snr) || radio.snr < -50 || radio.snr > 50) throw new Error('Radio SNR must be between -50 and 50 dB');
    if (![radio.packetLoss, radio.crcErrorRate].every((number) => Number.isFinite(number) && number >= 0 && number <= 1)) throw new Error('Packet loss and CRC error rate must be between 0 and 1');
    if (!Number.isFinite(radio.latencyMs) || radio.latencyMs < 0 || radio.latencyMs > 300000) throw new Error('Radio latency must be 0-300000 ms');
    if (!Number.isFinite(radio.clockDriftPpm) || Math.abs(radio.clockDriftPpm) > 100000) throw new Error('Clock drift must be within 100000 ppm');
    result.radio = radio;
    return result;
}

function deviceConfig(value = {}) {
    const version = String(value.version || '1.0.2');
    const activation = String(value.activation || 'OTAA').toUpperCase();
    if (!['OTAA', 'ABP'].includes(activation)) throw new Error('Activation must be OTAA or ABP');
    if (!['1.0.2', '1.0.3', '1.0.4', '1.1'].includes(version)) throw new Error('Version must be 1.0.2, 1.0.3, 1.0.4, or 1.1');
    if (activation === 'ABP') {
        return {
            activation,
            version,
            devEui: asHex(value.devEui, 8, 'DevEUI'),
            joinEui: asHex(value.joinEui, 8, 'JoinEUI', false),
            appKey: '',
            nwkKey: '',
            devAddr: asHex(value.devAddr, 4, 'DevAddr'),
            nwkSKey: asHex(value.nwkSKey, 16, 'NwkSKey'),
            appSKey: asHex(value.appSKey, 16, 'AppSKey')
        };
    }
    const result = {
        activation,
        devEui: asHex(value.devEui, 8, 'DevEUI'),
        joinEui: asHex(value.joinEui, 8, 'JoinEUI'),
        appKey: asHex(value.appKey, 16, 'AppKey'),
        nwkKey: asHex(value.nwkKey || value.appKey, 16, 'NwkKey'),
        version
    };
    if (version === '1.1' && !value.nwkKey) throw new Error('NwkKey is required for LoRaWAN 1.1');
    return result;
}

function publicDevice(device, includeSecrets = false) {
    const view = { ...device };
    delete view.appKey;
    delete view.nwkKey;
    delete view.nwkSKey;
    delete view.appSKey;
    delete view.session;
    delete view.state;
    delete view.pendingJoin;
    view.fCntUp = device.state?.fCntUp || 0;
    view.fCntDown = device.state?.fCntDown || 0;
    view.joinedAt = device.state?.joinedAt || null;
    view.hasAppKey = Boolean(device.appKey);
    view.hasNwkKey = Boolean(device.nwkKey);
    view.hasNwkSKey = Boolean(device.nwkSKey);
    view.hasAppSKey = Boolean(device.appSKey);
    if (includeSecrets) {
        view.appKey = device.appKey;
        view.nwkKey = device.nwkKey;
        view.nwkSKey = device.nwkSKey;
        view.appSKey = device.appSKey;
    }
    return view;
}

class GatewayRunner extends EventEmitter {
    constructor(simulation, gateway, reserveEui) {
        super();
        this.simulation = simulation;
        this.gateway = gateway;
        this.reserveEui = reserveEui;
        this.running = false;
        this.socket = null;
        this.allowedAddresses = new Set();
        this.token = 0;
        this.pending = new Map();
        this.timers = new Set();
        this.radioState = crypto.createHash('sha256').update(`${simulation.manager.tenantId || 'legacy'}:${simulation.id}:${gateway.gatewayEui}`).digest().readUInt32LE(0);
        this.metrics = { rxnb: 0, rxok: 0, rxfw: 0, dwnb: 0, txnb: 0, pushSent: 0, pushAcked: 0 };
    }

    async diagnostic() {
        const records = await dns.promises.lookup(this.gateway.networkHost, { all: true });
        return { host: this.gateway.networkHost, port: this.gateway.networkPort, addresses: records.map((record) => record.address), reachable: true };
    }

    async start() {
        if (this.running) return this.status();
        const diagnostic = await this.diagnostic();
        this.allowedAddresses = new Set(diagnostic.addresses);
        if (!this.reserveEui(this.gateway.gatewayEui, this)) throw new Error(`Gateway EUI ${this.gateway.gatewayEui} is already running`);
        this.socket = dgram.createSocket('udp4');
        this.socket.on('message', (message, remote) => this.receive(message, remote));
        this.socket.on('error', (error) => this.emitEvent('error', { message: error.message }));
        try {
            await new Promise((resolve, reject) => {
                const onError = (error) => { this.socket.off('listening', onListening); reject(error); };
                const onListening = () => { this.socket.off('error', onError); resolve(); };
                this.socket.once('error', onError);
                this.socket.once('listening', onListening);
                this.socket.bind(0);
            });
        } catch (error) {
            this.socket.close();
            this.socket = null;
            this.reserveEui(this.gateway.gatewayEui, this, true);
            throw error;
        }
        this.running = true;
        this.startedAt = Date.now();
        this.pull();
        this.timers.add(setInterval(() => this.pull(), this.gateway.pullInterval));
        this.gatewayStatus();
        this.timers.add(setInterval(() => this.gatewayStatus(), 30000));
        this.emitEvent('gateway_started', { gatewayId: this.gateway.id });
        return this.status();
    }

    stop() {
        for (const timer of this.timers) clearInterval(timer);
        this.timers.clear();
        for (const timer of this.pending.values()) clearTimeout(timer.timer);
        this.pending.clear();
        if (this.socket) try { this.socket.close(); } catch {}
        this.socket = null;
        if (this.running) this.emitEvent('gateway_stopped', { gatewayId: this.gateway.id });
        this.running = false;
        this.reserveEui(this.gateway.gatewayEui, this, true);
    }

    status() {
        return { gatewayId: this.gateway.id, gatewayEui: this.gateway.gatewayEui, running: this.running, metrics: clone(this.metrics) };
    }

    emitEvent(type, details = {}) {
        this.simulation.emitEvent(type, { gatewayId: this.gateway.id, ...details });
    }

    nextToken(kind) {
        const currentTime = Date.now();
        for (const [key, pending] of this.pending) if (currentTime - pending.at > 120000) this.pending.delete(key);
        this.token = (this.token + 1) & 0xffff;
        const token = Buffer.from([this.token & 0xff, this.token >>> 8]);
        this.pending.set(token.toString('hex'), { kind, at: Date.now() });
        return token;
    }

    send(action, payload, kind) {
        if (!this.running || !this.socket) return Promise.reject(new Error('Gateway is stopped'));
        const token = this.nextToken(kind);
        const header = Buffer.concat([Buffer.from([2]), token, Buffer.from([action]), Buffer.from(this.gateway.gatewayEui, 'hex')]);
        const packet = payload ? Buffer.concat([header, Buffer.from(JSON.stringify(payload))]) : header;
        return new Promise((resolve, reject) => this.socket.send(packet, this.gateway.networkPort, this.gateway.networkHost, (error) => {
            if (error) reject(error); else resolve();
        }));
    }

    pull() {
        this.send(0x02, null, 'pull').catch((error) => this.emitEvent('error', { message: error.message }));
    }

    gatewayStatus() {
        const stat = {
            time: now().replace('T', ' ').replace(/\.\d{3}Z$/, ' GMT'),
            rxnb: this.metrics.rxnb,
            rxok: this.metrics.rxok,
            rxfw: this.metrics.rxfw,
            ackr: this.metrics.pushSent ? Number((this.metrics.pushAcked * 100 / this.metrics.pushSent).toFixed(1)) : 0,
            dwnb: this.metrics.dwnb,
            txnb: this.metrics.txnb
        };
        this.send(0x00, { stat }, 'status').catch((error) => this.emitEvent('error', { message: error.message }));
    }

    randomRadio() {
        this.radioState = (Math.imul(1664525, this.radioState) + 1013904223) >>> 0;
        return this.radioState / 0x100000000;
    }

    async push(phy, frequency, datarate) {
        const radio = this.gateway.radio || {};
        this.metrics.rxnb += 1;
        if (this.randomRadio() < (radio.packetLoss || 0)) {
            this.emitEvent('packet_lost', { frequency, datarate, bytes: phy.length });
            return { dropped: true, reason: 'packet-loss' };
        }
        if (radio.latencyMs) await new Promise((resolve) => setTimeout(resolve, radio.latencyMs));
        if (!this.running) return { dropped: true, reason: 'gateway-stopped' };
        const crcError = this.randomRadio() < (radio.crcErrorRate || 0);
        const drift = 1 + (radio.clockDriftPpm || 0) / 1000000;
        const packet = {
            time: now(),
            tmst: Math.round((Date.now() - (this.startedAt || Date.now())) * 1000 * drift),
            chan: Math.max(0, this.gateway.channels.indexOf(frequency)),
            rfch: 0,
            freq: frequency,
            stat: crcError ? -1 : 1,
            modu: 'LORA',
            datr: datarate,
            codr: '4/5',
            rssi: radio.rssi ?? -72,
            lsnr: radio.snr ?? 7.5,
            size: phy.length,
            data: phy.toString('base64')
        };
        if (!crcError) this.metrics.rxok += 1;
        this.metrics.rxfw += 1;
        this.metrics.pushSent += 1;
        await this.send(0x00, { rxpk: [packet] }, 'push');
        return { sent: true, crcError };
    }

    concentratorTime() {
        const drift = 1 + (this.gateway.radio?.clockDriftPpm || 0) / 1000000;
        return Math.round((Date.now() - (this.startedAt || Date.now())) * 1000 * drift) >>> 0;
    }

    sendTxAck(token, error) {
        if (!this.socket) return;
        const acknowledgement = Buffer.concat([
            Buffer.from([2]), token, Buffer.from([5]), Buffer.from(this.gateway.gatewayEui, 'hex'),
            Buffer.from(JSON.stringify({ txpk_ack: { error } }))
        ]);
        this.socket.send(acknowledgement, this.gateway.networkPort, this.gateway.networkHost);
    }

    isValidDownlinkPhy(phy) {
        if (!Buffer.isBuffer(phy) || !phy.length || (phy[0] & 0x03) !== 0) return false;
        const mtype = phy[0] >>> 5;
        if (mtype === 1) return phy.length === 17 || phy.length === 33;
        return (mtype === 3 || mtype === 5) && phy.length >= 12 && phy.length <= 255;
    }

    validatePullResponse(txpk) {
        if (!txpk || txpk.modu !== 'LORA' || typeof txpk.datr !== 'string') return { error: 'COLLISION_PACKET' };
        const profile = regions.getRegion(this.gateway.region);
        const rate = Object.entries(profile.downlinkDataRates).find(([, value]) => value === txpk.datr.toUpperCase());
        if (!rate) return { error: 'TX_FREQ' };
        if (typeof txpk.freq !== 'number' || !Number.isFinite(txpk.freq)) return { error: 'TX_FREQ' };
        const frequency = Math.round(txpk.freq * 1000000);
        if (!regions.isDownlinkFrequencyAllowed(this.gateway.region, frequency)) return { error: 'TX_FREQ' };
        if (typeof txpk.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(txpk.data)) return { error: 'COLLISION_PACKET' };
        const padding = txpk.data.length - txpk.data.replace(/=/g, '').length;
        const encodedLength = txpk.data.length - padding;
        if (encodedLength % 4 === 1 || (padding && (txpk.data.length % 4 !== 0 || encodedLength % 4 !== 4 - padding))) return { error: 'COLLISION_PACKET' };
        const phy = Buffer.from(txpk.data + (padding ? '' : '='.repeat((4 - encodedLength % 4) % 4)), 'base64');
        if (phy.toString('base64').replace(/=+$/, '') !== txpk.data.replace(/=+$/, '')) return { error: 'COLLISION_PACKET' };
        if ((txpk.size !== undefined && (!Number.isInteger(txpk.size) || txpk.size !== phy.length)) || !this.isValidDownlinkPhy(phy)) return { error: 'COLLISION_PACKET' };
        if (txpk.imme === true) return { phy, radio: { ...txpk, freq: frequency / 1000000 }, delayMs: 0 };
        if (txpk.tmst === undefined && txpk.tmms !== undefined) return { error: 'GPS_UNLOCKED' };
        if (!Number.isInteger(txpk.tmst) || txpk.tmst < 0 || txpk.tmst > 0xffffffff) return { error: 'TOO_LATE' };
        const delta = (txpk.tmst - this.concentratorTime()) >>> 0;
        if (delta < 1000 || delta > 0x7fffffff) return { error: 'TOO_LATE' };
        if (delta > 30000000) return { error: 'TOO_EARLY' };
        return { phy, radio: { ...txpk, freq: frequency / 1000000 }, delayMs: Math.ceil(delta / 1000) };
    }

    receive(message, remote) {
        if (!this.allowedAddresses.has(remote.address) || remote.port !== this.gateway.networkPort) return;
        if (message.length < 4 || message[0] !== 2) return;
        const token = message.subarray(1, 3).toString('hex');
        const action = message[3];
        if ([0x01, 0x04].includes(action)) {
            const pending = this.pending.get(token);
            if (pending) {
                this.pending.delete(token);
                if (action === 0x01 && ['push', 'status'].includes(pending.kind)) this.metrics.pushAcked += 1;
            }
            return;
        }
        if (action !== 0x03 || !this.socket) return;
        if (message.length < 5) { this.sendTxAck(message.subarray(1, 3), 'COLLISION_PACKET'); return; }
        let txpk;
        try { txpk = JSON.parse(message.subarray(4).toString('utf8')).txpk; } catch { this.sendTxAck(message.subarray(1, 3), 'COLLISION_PACKET'); return; }
        const scheduled = this.validatePullResponse(txpk);
        this.sendTxAck(message.subarray(1, 3), scheduled.error || 'NONE');
        if (scheduled.error) return;
        this.metrics.dwnb += 1;
        this.metrics.txnb += 1;
        let timer;
        timer = setTimeout(() => {
            this.timers.delete(timer);
            if (this.running) this.simulation.handleDownlink(this.gateway.id, scheduled.phy, scheduled.radio);
        }, scheduled.delayMs);
        this.timers.add(timer);
    }
}

class Simulation extends EventEmitter {
    constructor(manager, data) {
        super();
        this.manager = manager;
        this.id = data.id;
        this.name = data.name || this.id;
        this.mode = 'network';
        this.statusValue = 'stopped';
        this.createdAt = data.createdAt || now();
        this.updatedAt = data.updatedAt || now();
        this.seed = Number.isInteger(data.seed) ? data.seed >>> 0 : crypto.randomBytes(4).readUInt32LE(0);
        this.createdBy = data.createdBy || manager.defaultOwnerId || null;
        this.runStartedBy = null;
        this.gateways = new Map();
        this.devices = new Map();
        this.scenarios = new Map();
        this.runners = new Map();
        this.subscribers = new Set();
        this.joinTimers = new Map();
        this.confirmedTimers = new Map();
        this.events = Array.isArray(data.events) ? data.events.slice(-manager.eventLimit) : [];
        this.metrics = {
            joins: 0, uplinks: 0, downlinks: 0, errors: 0, bytesUp: 0, bytesDown: 0, successRate: 0, uplinkSuccessRate: 0,
            perDevice: {}, perGateway: {}, throughput: { uplinksPerSecond: 0, downlinksPerSecond: 0 },
            ...(data.metrics || {})
        };
        this.runSummaries = Array.isArray(data.runSummaries) ? data.runSummaries.slice(-50) : [];
        for (const gateway of data.gateways || []) this.gateways.set(gateway.id, { ...gateway, config: gatewayConfig(gateway.config || gateway) });
        for (const device of data.devices || []) {
            try { this.devices.set(device.id, { ...device, appKey: device.appKey || '', nwkKey: device.nwkKey || device.appKey || '', state: null, active: false, joining: false, joinError: null, startupError: null }); } catch {}
        }
        for (const scenario of data.scenarios || []) this.scenarios.set(scenario.id, { ...scenario });
    }

    persist() { this.updatedAt = now(); this.manager.persist(); }
    runtimeKey(id) { return `${this.manager.tenantId || 'legacy'}:${this.id}:${id}`; }

    emitEvent(type, details = {}) {
        const event = { id: id('evt'), simulationId: this.id,
            ...(this.manager.tenantId ? { tenantId: this.manager.tenantId } : {}),
            type, timestamp: now(), details: clone(details) };
        this.events.push(event);
        if (this.events.length > this.manager.eventLimit) this.events.splice(0, this.events.length - this.manager.eventLimit);
        if (type === 'error') this.metrics.errors += 1;
        this.emit('event', event);
        for (const subscriber of this.subscribers) try { subscriber(event); } catch {}
        if (type !== 'heartbeat') this.persist();
        return event;
    }

    subscribe(handler) { this.subscribers.add(handler); return () => this.subscribers.delete(handler); }

    publicView(includeSecrets = false, explicitAccess) {
        const access = explicitAccess === undefined ? this.manager.viewAccess?.() : explicitAccess;
        const visible = (type, item) => !access || access[type]?.has(`${this.id}:${item.id}`);
        const metrics = clone(this.metrics);
        if (access) {
            metrics.perDevice = Object.fromEntries(Object.entries(metrics.perDevice).filter(([id]) => visible('devices', { id })).map(([id, value]) =>
                [id, { ...value, gatewayId: value.gatewayId && visible('gateways', { id: value.gatewayId }) ? value.gatewayId : null }]));
            metrics.perGateway = Object.fromEntries(Object.entries(metrics.perGateway).filter(([id]) => visible('gateways', { id })));
        }
        return { id: this.id, name: this.name, mode: this.mode, status: this.statusValue, createdAt: this.createdAt, updatedAt: this.updatedAt, seed: this.seed, gateways: [...this.gateways.values()].filter((item) => visible('gateways', item)).map((gateway) => ({ ...gateway, config: clone(gateway.config), running: this.runners.get(gateway.id)?.running || false })), devices: [...this.devices.values()].filter((item) => visible('devices', item)).map((device) => ({ ...publicDevice(device, includeSecrets), gatewayId: device.gatewayId && visible('gateways', { id: device.gatewayId }) ? device.gatewayId : null })), scenarios: [...this.scenarios.values()].filter((item) => visible('scenarios', item)).map((item) => ({ ...clone(item), deviceIds: item.deviceIds?.filter((deviceId) => visible('devices', { id: deviceId })) || [] })), metrics, runSummaries: clone(this.runSummaries) };
    }

    addGateway(input = {}) {
        if (this.statusValue !== 'stopped') throw Object.assign(new Error('Stop the simulation before adding a gateway'), { status: 409 });
        const config = gatewayConfig({ ...(input.config || input), networkServerId: input.networkServerId ?? input.config?.networkServerId });
        this.manager.resolveGatewayConfig({ config });
        const gateway = { id: input.id || id('gw'), name: input.name || input.gatewayEui || 'Gateway', config, createdAt: now(), createdBy: this.manager.creator?.() || this.createdBy };
        if (this.gateways.has(gateway.id)) throw Object.assign(new Error('Gateway ID already exists'), { status: 409 });
        if ([...this.gateways.values()].some((item) => item.gatewayEui === config.gatewayEui)) throw Object.assign(new Error('Gateway EUI already exists'), { status: 409 });
        this.gateways.set(gateway.id, { ...gateway, ...config, config });
        this.persist();
        return clone(this.gateways.get(gateway.id));
    }

    updateGateway(gatewayId, input = {}) {
        const existing = this.gateways.get(gatewayId);
        if (!existing) throw Object.assign(new Error('Gateway not found'), { status: 404 });
        if (this.runners.get(gatewayId)?.running) throw Object.assign(new Error('Stop gateway before changing configuration'), { status: 409 });
        const changes = { ...input.config, ...input };
        const merged = { ...existing.config, ...changes };
        if (changes.region && regions.normalizeRegionId(changes.region) !== existing.config.region) {
            if (!Object.hasOwn(changes, 'channels')) delete merged.channels;
            if (!Object.hasOwn(changes, 'rx2Frequency')) delete merged.rx2Frequency;
            if (!Object.hasOwn(changes, 'rx2Datarate')) delete merged.rx2Datarate;
        }
        const config = gatewayConfig(merged);
        this.manager.resolveGatewayConfig({ config });
        if ([...this.gateways.values()].some((item) => item.id !== gatewayId && item.gatewayEui === config.gatewayEui)) throw Object.assign(new Error('Gateway EUI already exists'), { status: 409 });
        Object.assign(existing, { ...input, config, ...config, createdBy: existing.createdBy });
        this.persist();
        return clone(existing);
    }

    removeGateway(gatewayId) {
        if (!this.gateways.has(gatewayId)) throw Object.assign(new Error('Gateway not found'), { status: 404 });
        if (this.statusValue !== 'stopped') throw Object.assign(new Error('Stop the simulation before deleting a gateway'), { status: 409 });
        if ([...this.devices.values()].some((device) => device.gatewayId === gatewayId)) {
            throw Object.assign(new Error('Reassign or delete devices that use this gateway first'), { status: 409 });
        }
        this.gateways.delete(gatewayId);
        this.persist();
    }

    addDevice(input = {}, includeSecrets = false) {
        const value = deviceConfig(input);
        const device = { id: input.id || id('dev'), name: input.name || value.devEui, ...value, gatewayId: input.gatewayId || null, state: null, active: false, createdAt: now(), createdBy: this.manager.creator?.() || this.createdBy };
        if (this.devices.has(device.id)) throw Object.assign(new Error('Device ID already exists'), { status: 409 });
        if ([...this.devices.values()].some((item) => item.devEui === device.devEui)) throw Object.assign(new Error('DevEUI already exists'), { status: 409 });
        if (device.gatewayId && !this.gateways.has(device.gatewayId)) throw Object.assign(new Error('Assigned gateway does not exist'), { status: 400 });
        this.devices.set(device.id, device);
        this.persist();
        return publicDevice(device, includeSecrets);
    }

    importDevices(inputs, includeSecrets = false) {
        if (!Array.isArray(inputs) || !inputs.length || inputs.length > 1000) throw new Error('Import must contain 1-1000 devices');
        const existingIds = new Set(this.devices.keys());
        const existingEuis = new Set([...this.devices.values()].map((device) => device.devEui));
        const prepared = inputs.map((input) => {
            const value = deviceConfig(input);
            const deviceId = String(input.id || id('dev'));
            if (existingIds.has(deviceId)) throw Object.assign(new Error(`Duplicate device ID: ${deviceId}`), { status: 409 });
            if (existingEuis.has(value.devEui)) throw Object.assign(new Error(`Duplicate DevEUI: ${value.devEui}`), { status: 409 });
            if (input.gatewayId && !this.gateways.has(input.gatewayId)) throw Object.assign(new Error(`Assigned gateway does not exist: ${input.gatewayId}`), { status: 400 });
            existingIds.add(deviceId);
            existingEuis.add(value.devEui);
            return { id: deviceId, name: input.name || value.devEui, ...value, gatewayId: input.gatewayId || null, state: null, active: false, createdAt: now(), createdBy: this.manager.creator?.() || this.createdBy };
        });
        for (const device of prepared) this.devices.set(device.id, device);
        try {
            this.persist();
        } catch (error) {
            for (const device of prepared) this.devices.delete(device.id);
            throw error;
        }
        return prepared.map((device) => publicDevice(device, includeSecrets));
    }

    updateDevice(deviceId, input = {}, includeSecrets = false) {
        const existing = this.devices.get(deviceId);
        if (!existing) throw Object.assign(new Error('Device not found'), { status: 404 });
        const sessionFields = ['activation', 'version', 'devEui', 'joinEui', 'appKey', 'nwkKey', 'devAddr', 'nwkSKey', 'appSKey'];
        if (existing.active && sessionFields.some((key) => Object.hasOwn(input, key) && input[key] !== '' && input[key] !== existing[key])) {
            throw Object.assign(new Error('Stop the simulation before changing active device identity or keys'), { status: 409 });
        }
        const secrets = {};
        for (const [key, label] of [['appKey', 'AppKey'], ['nwkKey', 'NwkKey'], ['nwkSKey', 'NwkSKey'], ['appSKey', 'AppSKey']]) {
            if (Object.hasOwn(input, key) && input[key] !== '') secrets[key] = asHex(input[key], 16, label);
        }
        const merged = { ...existing, ...input, ...secrets };
        for (const key of ['appKey', 'nwkKey', 'nwkSKey', 'appSKey']) if (input[key] === '') merged[key] = existing[key];
        const value = deviceConfig(merged);
        if ([...this.devices.values()].some((item) => item.id !== deviceId && item.devEui === value.devEui)) throw Object.assign(new Error('DevEUI already exists'), { status: 409 });
        const gatewayId = Object.hasOwn(input, 'gatewayId') ? (input.gatewayId || null) : existing.gatewayId;
        if (gatewayId && !this.gateways.has(gatewayId)) throw Object.assign(new Error('Assigned gateway does not exist'), { status: 400 });
        Object.assign(existing, { ...input, ...value, ...secrets, createdBy: existing.createdBy });
        existing.gatewayId = gatewayId;
        this.persist();
        return publicDevice(existing, includeSecrets);
    }

    removeDevice(deviceId) {
        if (!this.devices.has(deviceId)) throw Object.assign(new Error('Device not found'), { status: 404 });
        if ([...this.scenarios.values()].some((scenario) => scenario.deviceIds.includes(deviceId))) {
            throw Object.assign(new Error('Remove this device from its scenarios first'), { status: 409 });
        }
        clearTimeout(this.joinTimers.get(this.runtimeKey(deviceId)));
        clearTimeout(this.confirmedTimers.get(this.runtimeKey(deviceId)));
        this.joinTimers.delete(this.runtimeKey(deviceId));
        this.confirmedTimers.delete(this.runtimeKey(deviceId));
        this.devices.delete(deviceId);
        this.persist();
    }

    addScenario(input = {}) {
        const scenario = this.validateScenario(input);
        scenario.id = input.id || id('scn');
        if (this.scenarios.has(scenario.id)) throw Object.assign(new Error('Scenario ID already exists'), { status: 409 });
        scenario.createdAt = now();
        scenario.createdBy = this.manager.creator?.() || this.createdBy;
        this.scenarios.set(scenario.id, scenario);
        if (this.statusValue === 'running' && scenario.enabled) this.scheduleScenario(scenario);
        this.persist(); return clone(scenario);
    }

    updateScenario(scenarioId, input = {}) {
        const scenario = this.scenarios.get(scenarioId);
        if (!scenario) throw Object.assign(new Error('Scenario not found'), { status: 404 });
        const updated = this.validateScenario({ ...scenario, ...input });
        Object.assign(scenario, updated, { id: scenario.id, createdAt: scenario.createdAt, createdBy: scenario.createdBy });
        clearTimeout(this.scenarioTimers?.get(scenarioId));
        this.scenarioTimers?.delete(scenarioId);
        if (this.statusValue === 'running' && scenario.enabled) this.scheduleScenario(scenario);
        this.persist(); return clone(scenario);
    }

    validateScenario(input = {}) {
        const profile = String(input.profile || 'periodic');
        const intervalMs = Number(input.intervalMs ?? 10000);
        const maxIntervalMs = Number(input.maxIntervalMs ?? intervalMs * 2);
        const jitterMs = Number(input.jitterMs ?? 0);
        const burst = Number(input.burst ?? 1);
        const port = Number(input.port ?? 1);
        const seed = scenarioSeed(input.seed, this.seed);
        const payload = String(input.payload ?? '0102').replace(/^0x/i, '');
        const requestedDeviceIds = Array.isArray(input.deviceIds) ? [...new Set(input.deviceIds.map(String))] : [];
        const deviceIds = requestedDeviceIds.length ? requestedDeviceIds : [...this.devices.keys()];
        if (!['periodic', 'random', 'burst', 'join-storm'].includes(profile)) throw new Error('Unknown scenario profile');
        if (!Number.isInteger(intervalMs) || intervalMs < 100 || intervalMs > 86400000) throw new Error('Scenario interval must be 100-86400000 ms');
        if (!Number.isInteger(maxIntervalMs) || maxIntervalMs < intervalMs || maxIntervalMs > 86400000) throw new Error('Scenario maximum interval must be between the minimum interval and 86400000 ms');
        if (!Number.isInteger(jitterMs) || jitterMs < 0 || jitterMs > intervalMs) throw new Error('Scenario jitter must be between 0 and the interval');
        if (!Number.isInteger(burst) || burst < 1 || burst > 10000) throw new Error('Scenario burst must be 1-10000');
        if (!Number.isInteger(port) || port < 1 || port > 223) throw new Error('Scenario application port must be 1-223');
        if (!/^(?:[0-9A-Fa-f]{2}){1,242}$/.test(payload)) throw new Error('Scenario payload must be 1-242 bytes of hexadecimal data');
        if (!deviceIds.length || deviceIds.some((deviceId) => !this.devices.has(deviceId))) throw new Error('Scenario device targets must reference existing devices');
        const payloadTemplate = input.payloadTemplate === undefined ? '' : String(input.payloadTemplate).slice(0, 4096);
        const expandedTemplate = payloadTemplate.replaceAll('{{counter}}', '4294967295').replaceAll('{{timestamp}}', '2026-09-15T12:34:56.789Z');
        if (payloadTemplate && Buffer.byteLength(expandedTemplate, 'utf8') > 242) throw new Error('Expanded scenario payload template must be at most 242 bytes');
        return {
            name: String(input.name || 'Scenario').trim().slice(0, 120) || 'Scenario',
            enabled: input.enabled !== false,
            profile,
            seed: seed >>> 0,
            intervalMs,
            maxIntervalMs,
            jitterMs,
            burst,
            deviceIds,
            payload: payload.toUpperCase(),
            payloadTemplate,
            sequence: Number.isInteger(input.sequence) && input.sequence >= 0 ? input.sequence : 0,
            port
        };
    }

    removeScenario(scenarioId) {
        if (!this.scenarios.delete(scenarioId)) throw Object.assign(new Error('Scenario not found'), { status: 404 });
        clearTimeout(this.scenarioTimers?.get(scenarioId));
        this.scenarioTimers?.delete(scenarioId);
        this.persist();
    }

    async start() {
        if (this.statusValue === 'running') return this.publicView();
        const resuming = this.statusValue === 'paused';
        this.statusValue = 'running';
        if (!resuming) {
            this.runStartedAt = Date.now();
            this.runStartedBy = this.manager.currentActor?.() || this.createdBy;
            this.scenarioRandomState = new Map([...this.scenarios.values()].map((scenario) => [scenario.id, scenario.seed >>> 0]));
            for (const scenario of this.scenarios.values()) scenario.sequence = 0;
        }
        for (const gateway of this.gateways.values()) {
            if (this.runners.get(gateway.id)?.running) continue;
            const runner = new GatewayRunner(this, { ...this.manager.resolveGatewayConfig(gateway), id: gateway.id },
                (eui, value, release) => this.manager.reserveEui(eui, value, release));
            this.runners.set(gateway.id, runner);
            try { await runner.start(); } catch (error) { this.emitEvent('error', { message: error.message, gatewayId: gateway.id }); }
        }
        if (![...this.runners.values()].some((runner) => runner.running)) {
            this.statusValue = 'stopped';
            this.runStartedAt = null;
            this.runStartedBy = null;
            throw Object.assign(new Error('No gateway could be started'), { status: 409 });
        }
        for (const device of this.devices.values()) {
            if (device.activation !== 'ABP') continue;
            if (resuming && device.active && device.state) continue;
            try {
                await this.joinDevice(device.id);
            } catch (error) {
                device.joinError = error.message;
                this.emitEvent('abp_activation_failed', { deviceId: device.id, message: error.message });
                continue;
            }
            try {
                await this.uplinkDevice(device.id, { payload: '00', port: 1 });
                device.startupError = null;
            } catch (error) {
                device.startupError = error.message;
                this.emitEvent('abp_start_uplink_failed', { deviceId: device.id, message: error.message });
            }
        }
        if (this.statusValue !== 'running') return this.publicView();
        if (!resuming) for (const device of this.devices.values()) {
            if (device.activation === 'ABP' || device.active || device.joining) continue;
            try { await this.joinDevice(device.id); }
            catch (error) {
                device.joining = false;
                device.joinError = error.message;
                this.emitEvent('join_failed', { deviceId: device.id, message: error.message });
            }
        }
        for (const scenario of this.scenarios.values()) if (scenario.enabled !== false) this.scheduleScenario(scenario);
        this.emitEvent(resuming ? 'simulation_resumed' : 'simulation_started');
        this.persist();
        return this.publicView();
    }

    pause() { if (this.statusValue !== 'running') return this.publicView(); this.statusValue = 'paused'; this.clearScenarioTimers(); this.emitEvent('simulation_paused'); this.persist(); return this.publicView(); }

    async resume() { if (this.statusValue !== 'paused') return this.start(); return this.start(); }

    stop() {
        this.clearScenarioTimers();
        for (const timer of this.joinTimers.values()) clearTimeout(timer);
        this.joinTimers.clear();
        for (const timer of this.confirmedTimers.values()) clearTimeout(timer);
        this.confirmedTimers.clear();
        for (const runner of this.runners.values()) runner.stop();
        this.runners.clear();
        if (this.runStartedAt) {
            this.runSummaries.push({ id: id('run'), startedAt: new Date(this.runStartedAt).toISOString(), stoppedAt: now(), joins: this.metrics.joins, uplinks: this.metrics.uplinks, downlinks: this.metrics.downlinks });
            this.runSummaries = this.runSummaries.slice(-50);
            this.runStartedAt = null;
        }
        this.statusValue = 'stopped';
        this.runStartedBy = null;
        this.scenarioRandomState?.clear();
        for (const device of this.devices.values()) { device.active = false; device.joining = false; device.joinError = null; device.startupError = null; device.pendingJoin = null; device.state = null; }
        this.emitEvent('simulation_stopped'); this.persist(); return this.publicView();
    }

    clearScenarioTimers() {
        if (!this.scenarioTimers) return;
        for (const timer of this.scenarioTimers.values()) clearTimeout(timer);
        this.scenarioTimers.clear();
    }

    random(scenario) {
        if (!this.scenarioRandomState) this.scenarioRandomState = new Map();
        const current = this.scenarioRandomState.get(scenario.id) ?? scenario.seed ?? this.seed;
        const next = (Math.imul(1664525, current) + 1013904223) >>> 0;
        this.scenarioRandomState.set(scenario.id, next);
        return next / 0x100000000;
    }

    refreshThroughput() {
        const elapsed = Math.max(1, (Date.now() - (this.runStartedAt || Date.now())) / 1000);
        this.metrics.throughput = { uplinksPerSecond: Number((this.metrics.uplinks / elapsed).toFixed(3)), downlinksPerSecond: Number((this.metrics.downlinks / elapsed).toFixed(3)) };
        this.metrics.uplinkSuccessRate = this.metrics.uplinks ? 1 : 0;
        this.metrics.successRate = this.metrics.uplinks ? Number((this.metrics.uplinks / (this.metrics.uplinks + this.metrics.errors)).toFixed(4)) : 0;
    }

    scheduleScenario(scenario) {
        if (scenario.enabled === false || this.statusValue !== 'running') return;
        if (!this.scenarioTimers) this.scenarioTimers = new Map();
        const baseDelay = scenario.profile === 'random'
            ? scenario.intervalMs + this.random(scenario) * (scenario.maxIntervalMs - scenario.intervalMs)
            : scenario.intervalMs;
        const jitter = scenario.jitterMs ? ((this.random(scenario) * 2) - 1) * scenario.jitterMs : 0;
        const delay = Math.max(100, baseDelay + jitter);
        const timer = setTimeout(async () => {
            this.scenarioTimers.delete(scenario.id);
            if (this.statusValue !== 'running' || scenario.enabled === false) return;
            await this.executeScenario(scenario);
            if (this.statusValue === 'running' && scenario.enabled !== false) this.scheduleScenario(scenario);
        }, delay);
        this.scenarioTimers.set(scenario.id, timer);
    }

    async executeScenario(scenario) {
        const ids = scenario.deviceIds.filter((deviceId) => this.devices.has(deviceId));
        const count = scenario.profile === 'burst' || scenario.profile === 'join-storm' ? scenario.burst : 1;
        const targets = scenario.profile === 'periodic'
            ? ids.map((deviceId) => this.devices.get(deviceId))
            : Array.from({ length: count }, () => this.devices.get(ids[Math.floor(this.random(scenario) * ids.length)]));
        for (const device of targets) {
            if (!device) continue;
            try {
                if ((scenario.profile === 'join-storm' || !device.active) && !device.joining)
                    await this.joinDevice(device.id, scenario.createdBy || this.createdBy);
                if (scenario.profile !== 'join-storm' && device.active) {
                    const sequence = scenario.sequence++;
                    const payload = scenario.payloadTemplate
                        ? Buffer.from(scenario.payloadTemplate
                            .replaceAll('{{counter}}', String(sequence))
                            .replaceAll('{{timestamp}}', now()), 'utf8').toString('hex')
                        : scenario.payload;
                    await this.uplinkDevice(device.id, { payload, port: scenario.port }, scenario.createdBy || this.createdBy);
                }
            } catch (error) {
                this.emitEvent('error', { deviceId: device.id, message: error.message });
            }
        }
    }

    async joinDevice(deviceId) {
        const device = this.devices.get(deviceId); if (!device) throw Object.assign(new Error('Device not found'), { status: 404 });
        if (device.activation === 'ABP') {
            device.state = lora.buildAbpSession({ devAddr: device.devAddr, nwkSKey: device.nwkSKey, appSKey: device.appSKey, version: device.version });
            device.active = true;
            device.joining = false;
            device.startupError = null;
            this.recordJoin(device, device.gatewayId || null, 'abp_activated');
            return { active: true, activation: 'ABP' };
        }
        if (device.joining) throw Object.assign(new Error('Device join is already in progress'), { status: 409 });
        const gateway = this.gateways.get(device.gatewayId) || this.gateways.values().next().value;
        const runner = gateway && this.runners.get(gateway.id);
        if (!runner?.running) throw new Error('No running gateway');
        return this.sendJoinAttempt(device, gateway, runner, true);
    }

    async sendJoinAttempt(device, gateway, runner, initial = false) {
        if ((!initial && !device.joining) || this.statusValue !== 'running') return { active: false };
        if (!initial && device.joinAttempts >= gateway.config.maxJoinAttempts) {
            device.joining = false;
            device.joinError = 'Maximum join attempts reached';
            device.pendingJoin = null;
            this.emitEvent('error', { deviceId: device.id, gatewayId: gateway.id, message: 'Maximum join attempts reached' });
            return { active: false, exhausted: true };
        }
        if (initial) { device.joinAttempts = 0; device.joining = true; device.active = false; device.joinError = null; }
        device.joinAttempts += 1;
        const nonce = await this.manager.allocateNonce(this.id, device.devEui);
        const phy = lora.buildJoinRequest({ ...device, devNonce: nonce });
        const joinDataRate = Number(Object.keys(regions.getRegion(gateway.config.region).uplinkDataRates)[0]);
        const datarate = regions.validateDataRate(gateway.config.region, joinDataRate, 'uplink');
        const transmission = await runner.push(phy, gateway.config.channels[0], datarate);
        device.pendingJoin = { devNonce: nonce.toString('hex'), gatewayId: gateway.id, sentAt: now() };
        this.emitEvent(transmission.dropped ? 'packet_lost' : 'join_request', {
            deviceId: device.id,
            gatewayId: gateway.id,
            attempt: device.joinAttempts,
            maximumAttempts: gateway.config.maxJoinAttempts,
            reason: transmission.reason
        });
        clearTimeout(this.joinTimers.get(this.runtimeKey(device.id)));
        const timer = setTimeout(() => {
            this.joinTimers.delete(this.runtimeKey(device.id));
            this.sendJoinAttempt(device, gateway, runner).catch((error) => {
                this.emitEvent('error', { deviceId: device.id, gatewayId: gateway.id, message: error.message });
            });
        }, gateway.config.joinTimeout);
        this.joinTimers.set(this.runtimeKey(device.id), timer);
        this.persist();
        return { active: false, joining: true, attempt: device.joinAttempts };
    }

    recordJoin(device, gatewayId, eventType = 'join_accept') {
        device.joinError = null;
        this.metrics.joins += 1;
        this.metrics.perDevice[device.id] = { ...(this.metrics.perDevice[device.id] || {}), joins: (this.metrics.perDevice[device.id]?.joins || 0) + 1, gatewayId, state: 'joined' };
        if (gatewayId) this.metrics.perGateway[gatewayId] = { ...(this.metrics.perGateway[gatewayId] || {}), joins: (this.metrics.perGateway[gatewayId]?.joins || 0) + 1 };
        this.emitEvent(eventType, { deviceId: device.id, gatewayId });
        this.persist();
    }

    async uplinkDevice(deviceId, input = {}) {
        const device = this.devices.get(deviceId); if (!device) throw Object.assign(new Error('Device not found'), { status: 404 });
        if (!device.active) throw Object.assign(new Error('Device is not joined'), { status: 409 });
        const gateway = this.gateways.get(device.gatewayId) || this.gateways.values().next().value;
        const runner = gateway && this.runners.get(gateway.id); if (!runner?.running) throw new Error('No running gateway');
        const payloadHex = String(input.payload || '').replace(/^0x/i, '');
        if (!/^(?:[0-9A-Fa-f]{2}){1,242}$/.test(payloadHex)) throw new Error('Payload must be 1-242 bytes of hexadecimal data');
        const payload = Buffer.from(payloadHex, 'hex');
        const state = device.state || {};
        if (!state.devAddr) throw new Error('Device has no DevAddr; join-accept is required before uplink');
        const profile = regions.getRegion(gateway.config.region);
        let txDr = Number.isInteger(input.dataRate) ? input.dataRate : null;
        if (txDr === null && Number.isInteger(state.dataRate)) txDr = state.dataRate;
        if (txDr === null && input.spreadingFactor !== undefined) {
            const requested = `SF${Number(input.spreadingFactor)}BW${Number(input.bandwidth || 125)}`;
            const match = Object.entries(profile.uplinkDataRates).find(([, label]) => label === requested);
            if (!match) throw new Error(`${requested} is not valid for ${gateway.config.region}`);
            txDr = Number(match[0]);
        }
        if (txDr === null) txDr = Number(Object.keys(profile.uplinkDataRates).find((key) => profile.uplinkDataRates[key] === 'SF7BW125') ?? 0);
        const datarate = regions.validateDataRate(gateway.config.region, txDr, 'uplink');
        const limit = regions.maxPayload(gateway.config.region, txDr);
        if (payload.length > limit) throw new Error(`Payload exceeds the ${limit}-byte limit for ${gateway.config.region} DR${txDr}`);
        const channelIndex = Number.isInteger(input.channelIndex) ? input.channelIndex : Math.max(0, gateway.config.channels.indexOf(Number(input.frequency)));
        const frequency = input.frequency === undefined ? gateway.config.channels[0] : Number(input.frequency);
        if (!gateway.config.channels.includes(frequency)) throw new Error('Frequency is not enabled on the selected gateway');
        let fOpts = Buffer.alloc(0);
        if (state.pendingMacCommands?.length) {
            const queued = [];
            for (const command of state.pendingMacCommands) {
                const candidate = lora.encodeMacCommands([...queued, command]);
                if (candidate.length > 15) break;
                queued.push(command);
                fOpts = candidate;
            }
        }
        const port = Number(input.port ?? 1);
        if (!Number.isInteger(port) || port < 1 || port > 223) throw new Error('Application port must be 1-223');
        const acknowledgingConfirmedDownlink = Boolean(state.pendingAck);
        const phy = lora.buildUplink({ ...device, ...state, payload, port, txDr, txCh: channelIndex, confirmed: Boolean(input.confirmed), ack: acknowledgingConfirmedDownlink, confFCnt: state.pendingConfFCnt || 0, adr: Boolean(state.adr), fOpts });
        const transmission = await runner.push(phy, frequency, datarate);
        if (transmission.dropped || !transmission.sent) throw new Error(`Uplink dropped by radio model (${transmission.reason || 'not-transmitted'})`);
        state.pendingAck = false;
        if (acknowledgingConfirmedDownlink) delete state.pendingConfFCnt;
        if (fOpts.length) state.pendingMacCommands = [];
        state.fCntUp = (state.fCntUp || 0) + 1; this.metrics.uplinks += 1; this.metrics.bytesUp += payload.length;
        if (input.confirmed) {
            state.pendingConfirmed = { phy, gatewayId: gateway.id, frequency, datarate, attempts: 1, maximumAttempts: Math.max(1, Math.min(8, Number(input.maxAttempts || 3))), timeoutMs: Math.max(1000, Math.min(60000, Number(input.ackTimeoutMs || 3000))) };
            this.scheduleConfirmedRetry(device);
        }
        this.refreshThroughput();
        this.metrics.perDevice[device.id] = { ...(this.metrics.perDevice[device.id] || {}), uplinks: (this.metrics.perDevice[device.id]?.uplinks || 0) + 1, gatewayId: gateway.id, state: 'active' };
        this.metrics.perGateway[gateway.id] = { ...(this.metrics.perGateway[gateway.id] || {}), uplinks: (this.metrics.perGateway[gateway.id]?.uplinks || 0) + 1 };
        this.emitEvent('uplink', { deviceId, gatewayId: gateway.id, bytes: payload.length,
            payloadHex: payload.toString('hex').toUpperCase(), payloadText: payloadDisplayText(payload) }); this.persist();
        return { success: true, fCnt: state.fCntUp - 1, bytes: payload.length };
    }

    scheduleConfirmedRetry(device) {
        clearTimeout(this.confirmedTimers.get(this.runtimeKey(device.id)));
        const pending = device.state?.pendingConfirmed;
        if (!pending) return;
        const timer = setTimeout(async () => {
            this.confirmedTimers.delete(this.runtimeKey(device.id));
            if (!device.active || !device.state?.pendingConfirmed || this.statusValue !== 'running') return;
            if (pending.attempts >= pending.maximumAttempts) {
                device.state.pendingConfirmed = null;
                this.emitEvent('confirmed_uplink_failed', { deviceId: device.id, attempts: pending.attempts });
                return;
            }
            const runner = this.runners.get(pending.gatewayId);
            if (!runner?.running) return;
            pending.attempts += 1;
            try {
                await runner.push(pending.phy, pending.frequency, pending.datarate);
                this.emitEvent('confirmed_uplink_retry', { deviceId: device.id, attempt: pending.attempts, maximumAttempts: pending.maximumAttempts });
                this.scheduleConfirmedRetry(device);
            } catch (error) { this.emitEvent('error', { deviceId: device.id, message: error.message }); }
        }, pending.timeoutMs);
        this.confirmedTimers.set(this.runtimeKey(device.id), timer);
    }

    handleDownlink(gatewayId, phy, radio) {
        const mtype = phy.length ? phy[0] >>> 5 : -1;
        if (mtype === 1) {
            for (const device of this.devices.values()) {
                if (!device.joining || device.pendingJoin?.gatewayId !== gatewayId) continue;
                try {
                    this.acceptJoin(device, gatewayId, phy);
                    return;
                } catch {}
            }
            this.emitEvent('downlink_rejected', { gatewayId, message: 'Join-accept did not match a pending device' });
            return;
        }
        for (const device of this.devices.values()) {
            if (!device.active || !device.state) continue;
            try {
                const downlink = lora.parseDownlink(phy, device.state);
                const accept = () => {
                Object.assign(device.state, downlink.nextCounters);
                device.state.fCntDown = Math.max(device.state.nFCntDown || 0, device.state.aFCntDown || 0);
                if (downlink.ack && device.state.pendingConfirmed) {
                    device.state.pendingConfirmed = null;
                    clearTimeout(this.confirmedTimers.get(this.runtimeKey(device.id)));
                    this.confirmedTimers.delete(this.runtimeKey(device.id));
                }
                if (downlink.confirmed) {
                    device.state.pendingAck = true;
                    device.state.pendingConfFCnt = downlink.confirmedDownlinkCounter;
                }
                let macCommands = [];
                try {
                    if (downlink.fopts.length) macCommands = lora.decodeMacCommands(downlink.fopts, 'down');
                    if (downlink.port === 0 && downlink.payload.length) macCommands.push(...lora.decodeMacCommands(downlink.payload, 'down'));
                } catch (error) { macCommands = [{ error: error.message }]; }
                this.applyMacCommands(device, macCommands.filter((command) => !command.error));
                this.metrics.downlinks += 1;
                this.metrics.bytesDown += phy.length;
                this.refreshThroughput();
                this.metrics.perGateway[gatewayId] = { ...(this.metrics.perGateway[gatewayId] || {}), downlinks: (this.metrics.perGateway[gatewayId]?.downlinks || 0) + 1 };
                this.emitEvent('downlink', {
                    gatewayId,
                    deviceId: device.id,
                    bytes: phy.length,
                    frequency: radio.freq,
                    datarate: radio.datr,
                    port: downlink.port,
                    counter: downlink.counter,
                    counterType: downlink.counterType,
                    confirmed: downlink.confirmed,
                    ack: downlink.ack,
                    pending: downlink.pending,
                    payloadHex: downlink.payload.toString('hex').toUpperCase(),
                    payloadText: payloadDisplayText(downlink.payload),
                    macCommands
                });
                this.persist();
                };
                accept();
                return;
            } catch {}
        }
        this.emitEvent('downlink_rejected', { gatewayId, message: 'Downlink did not verify for an active device' });
    }

    applyMacCommands(device, commands) {
        const state = device.state;
        state.pendingMacCommands ||= [];
        const response = (name, bytes = []) => state.pendingMacCommands.push({ name, bytes });
        for (const command of commands) {
            const bytes = command.bytes;
            if (command.name === 'LinkCheckAns') {
                state.linkMargin = bytes[0];
                state.gatewayCount = bytes[1];
            } else if (command.name === 'LinkADRReq') {
                state.adr = true;
                state.dataRate = bytes[0] >>> 4;
                state.txPowerIndex = bytes[0] & 0x0f;
                state.channelMask = bytes.readUInt16LE(1);
                state.nbTrans = (bytes[3] & 0x0f) || 1;
                response('LinkADRAns', [0x07]);
            } else if (command.name === 'DutyCycleReq') {
                state.maxDutyCycle = bytes[0] & 0x0f;
            } else if (command.name === 'RxParamSetupReq') {
                state.rx1DataRateOffset = (bytes[0] >>> 4) & 0x07;
                state.rx2DataRate = bytes[0] & 0x0f;
                state.rx2Frequency = bytes.readUIntLE(1, 3) / 10000;
                response('RxParamSetupAns', [0x07]);
            } else if (command.name === 'DevStatusReq') {
                response('DevStatusAns', [0xff, 0]);
            } else if (command.name === 'NewChannelReq') {
                state.networkChannels ||= {};
                state.networkChannels[bytes[0]] = { frequency: bytes.readUIntLE(1, 3) / 10000, dataRateRange: bytes[4] };
                response('NewChannelAns', [0x03]);
            } else if (command.name === 'RXTimingSetupReq') {
                state.rx1Delay = (bytes[0] & 0x0f) || 1;
                response('RXTimingSetupAns');
            } else if (command.name === 'TxParamSetupReq') {
                state.downlinkDwellTime = Boolean(bytes[0] & 0x20);
                state.uplinkDwellTime = Boolean(bytes[0] & 0x10);
                state.maxEirpIndex = bytes[0] & 0x0f;
                response('TxParamSetupAns');
            } else if (command.name === 'DlChannelReq') {
                state.downlinkChannels ||= {};
                state.downlinkChannels[bytes[0]] = bytes.readUIntLE(1, 3) / 10000;
                response('DlChannelAns', [0x03]);
            } else if (command.name === 'DeviceTimeAns') {
                state.networkTime = { seconds: bytes.readUInt32LE(0), fractional: bytes[4] / 256 };
            }
        }
    }

    acceptJoin(device, gatewayId, phy) {
        const key = device.version === '1.1' ? device.nwkKey : device.appKey;
        const encrypted = phy.subarray(1);
        if (![16, 32].includes(encrypted.length)) throw new Error('Invalid join-accept length');
        const blocks = [];
        for (let offset = 0; offset < encrypted.length; offset += 16) blocks.push(lora.aesBlock(key, encrypted.subarray(offset, offset + 16)));
        const plaintext = Buffer.concat(blocks);
        const body = plaintext.subarray(0, -4);
        const optNeg = Boolean(body[10] & 0x80);
        const devNonce = Buffer.from(device.pendingJoin.devNonce, 'hex');
        let expected;
        if (device.version === '1.1' && optNeg) {
            const devEuiLe = Buffer.from(device.devEui, 'hex').reverse();
            const { jsIntKey } = lora.deriveJoinServerKeys(device.nwkKey, devEuiLe);
            expected = lora.joinAcceptMic11(jsIntKey, Buffer.from(device.joinEui, 'hex').reverse(), devNonce, phy.subarray(0, 1), body);
        } else expected = lora.aesCmac(key, Buffer.concat([phy.subarray(0, 1), body])).subarray(0, 4);
        if (!crypto.timingSafeEqual(expected, plaintext.subarray(-4))) throw new Error('Invalid join-accept MIC');
        const joinNonce = body.subarray(0, 3);
        const netId = body.subarray(3, 6);
        const devAddr = Buffer.from(body.subarray(6, 10)).reverse().toString('hex').toUpperCase();
        const keys = device.version === '1.1' && optNeg
            ? lora.derive11SessionKeys(device.nwkKey, device.appKey, joinNonce, Buffer.from(device.joinEui, 'hex').reverse(), devNonce)
            : lora.derive10xSessionKeys(device.appKey, joinNonce, netId, devNonce);
        device.state = { ...keys, joinedAt: now(), fCntUp: 0, fCntDown: 0, nFCntDown: 0, aFCntDown: 0, devNonce: device.pendingJoin.devNonce, devAddr, rx1Delay: body[11] || 1 };
        if (body.length === 28) {
            const cfList = lora.decodeCfList(body.subarray(12, 28));
            const gateway = this.gateways.get(gatewayId);
            if (cfList.type === 'frequencies') {
                const additions = cfList.frequencies.filter(Boolean).map((frequency) => frequency / 10000);
                gateway.config.channels = [...new Set([...gateway.config.channels, ...additions])].sort((a, b) => a - b);
            } else gateway.config.channelMasks = cfList.channelMasks;
        }
        device.active = true;
        device.joining = false;
        device.pendingJoin = null;
        clearTimeout(this.joinTimers.get(this.runtimeKey(device.id)));
        this.joinTimers.delete(this.runtimeKey(device.id));
        this.recordJoin(device, gatewayId);
    }

    eventsSince(since) { return since ? this.events.filter((event) => event.timestamp > since) : this.events.slice(); }
}

class SimulationManager extends EventEmitter {
    constructor(options = {}) {
        super();
        this.tenantId = options.tenantId || null;
        this.creator = options.creator;
        this.currentActor = options.currentActor;
        this.viewAccess = options.viewAccess;
        this.eventLimit = Math.max(10, options.eventLimit || 500);
        this.store = options.store || new JsonStore(options.file || 'runtime/simulations.json', { schemaVersion: SCHEMA_VERSION, projects: [], simulations: [], nonceHistory: {} });
        this.data = this.store.load();
        this.defaultOwnerId = this.data.defaultOwnerId || null;
        this.data.schemaVersion = SCHEMA_VERSION;
        this.data.projects = Array.isArray(this.data.projects) ? this.data.projects : [];
        this.data.simulations = Array.isArray(this.data.simulations) ? this.data.simulations : [];
        this.data.nonceHistory = this.data.nonceHistory || {};
        this.data.networkServers = Array.isArray(this.data.networkServers) ? this.data.networkServers : [];
        this.networkServers = new Map(this.data.networkServers.map((server) => [server.id, server]));
        this.simulations = new Map(); this.runningEuis = new Map();
        for (const item of this.data.simulations) { item.status = 'stopped'; const simulation = new Simulation(this, item); simulation.on('event', (event) => this.emit('event', event)); this.simulations.set(simulation.id, simulation); }
    }

    persist() { this.data.simulations = [...this.simulations.values()].map((simulation) => ({ id: simulation.id, name: simulation.name, mode: simulation.mode, createdAt: simulation.createdAt, updatedAt: simulation.updatedAt, seed: simulation.seed, createdBy: simulation.createdBy, gateways: [...simulation.gateways.values()].map((gateway) => ({ ...gateway, config: gateway.config })), devices: [...simulation.devices.values()].map((device) => ({ ...device, state: null, active: false, joining: false, pendingJoin: null })), scenarios: [...simulation.scenarios.values()], events: simulation.events.slice(-this.eventLimit), metrics: simulation.metrics, runSummaries: simulation.runSummaries.slice(-50) })); this.store.save(this.data); }
    restoreCommitted() {
        for (const simulation of this.simulations.values()) {
            for (const timer of simulation.scenarioTimers?.values() || []) clearTimeout(timer);
            for (const runner of simulation.runners.values()) runner.stop();
        }
        this.data = this.store.load();
        this.data.simulations = Array.isArray(this.data.simulations) ? this.data.simulations : [];
        this.data.networkServers = Array.isArray(this.data.networkServers) ? this.data.networkServers : [];
        this.networkServers = new Map(this.data.networkServers.map((server) => [server.id, server]));
        this.simulations = new Map(); this.runningEuis = new Map();
        for (const item of this.data.simulations) {
            item.status = 'stopped';
            const simulation = new Simulation(this, item);
            simulation.on('event', (event) => this.emit('event', event));
            this.simulations.set(simulation.id, simulation);
        }
    }

    setNetworkServer(server) {
        this.networkServers.set(server.id, server);
        this.data.networkServers = [...this.networkServers.values()];
    }
    removeNetworkServer(serverId) {
        this.networkServers.delete(serverId);
        this.data.networkServers = [...this.networkServers.values()];
    }
    resolveGatewayConfig(gateway) {
        const config = gateway.config || gateway;
        if (!config.networkServerId) return config;
        const access = this.viewAccess?.();
        if (access && !access.networkServers?.has(config.networkServerId))
            throw Object.assign(new Error('Network server not found'), { status: 404 });
        const server = this.networkServers.get(config.networkServerId);
        if (!server) throw Object.assign(new Error('Network server not found'), { status: 404 });
        return { ...config, networkHost: server.host, networkPort: server.port };
    }

    list() { const access = this.viewAccess?.(); return [...this.simulations.values()].filter((simulation) => !access || access.simulations.has(simulation.id)).map((simulation) => simulation.publicView()); }
    create(input = {}) {
        if (input.mode !== undefined && input.mode !== 'network')
            throw Object.assign(new Error('Only network simulation mode is supported'), { status: 400 });
        const simulationId = String(input.id || id('sim'));
        if (this.simulations.has(simulationId)) throw Object.assign(new Error('Simulation ID already exists'), { status: 409 });
        const simulation = new Simulation(this, { id: simulationId, name: String(input.name || 'Simulation').trim().slice(0, 120) || 'Simulation', mode: input.mode, seed: input.seed, createdBy: this.creator?.() || this.defaultOwnerId, gateways: [], devices: [], scenarios: [] });
        this.simulations.set(simulation.id, simulation);
        try {
            if (input.gateway) simulation.addGateway(input.gateway);
            this.persist();
        } catch (error) {
            this.simulations.delete(simulation.id);
            throw error;
        }
        return simulation;
    }
    get(simulationId) { const simulation = this.simulations.get(simulationId); const access = this.viewAccess?.(); if (!simulation || (access && !access.simulations.has(simulationId))) throw Object.assign(new Error('Simulation not found'), { status: 404 }); return simulation; }
    remove(simulationId) {
        if (simulationId === 'default') throw Object.assign(new Error('The default simulation cannot be deleted'), { status: 409 });
        const simulation = this.get(simulationId);
        simulation.stop();
        this.simulations.delete(simulationId);
        const prefix = this.tenantId ? `${this.tenantId}:${simulationId}:` : `${simulationId}:`;
        for (const key of Object.keys(this.data.nonceHistory)) {
            if (key.startsWith(prefix)) delete this.data.nonceHistory[key];
        }
        this.persist();
    }
    reserveEui(eui, runner, release = false) {
        const key = `${this.tenantId || 'legacy'}:${eui}`;
        if (release) {
            if (this.runningEuis.get(key) === runner) this.runningEuis.delete(key);
            return true;
        }
        if (this.runningEuis.has(key)) return false;
        this.runningEuis.set(key, runner);
        return true;
    }
    async allocateNonce(simulationId, devEui) {
        const key = this.tenantId ? `${this.tenantId}:${simulationId}:${devEui}` : `${simulationId}:${devEui}`;
        const used = new Set(this.data.nonceHistory[key] || []);
        if (used.size >= 65536) throw new Error('DevNonce space exhausted');
        let nonce;
        do {
            nonce = crypto.randomBytes(2).toString('hex');
        } while (used.has(nonce) || (this.store.reserveNonce && !(await this.store.reserveNonce(simulationId, devEui, nonce))));
        used.add(nonce);
        this.data.nonceHistory[key] = [...used];
        this.persist();
        return Buffer.from(nonce, 'hex');
    }
    shutdown() { for (const simulation of this.simulations.values()) simulation.stop(); this.persist(); }
}

module.exports = { SCHEMA_VERSION, SimulationManager, Simulation, GatewayRunner, gatewayConfig, deviceConfig, publicDevice };
