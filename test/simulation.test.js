const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const lora = require('../lib/lorawan');
const regions = require('../lib/regions');
const { SimulationManager, gatewayConfig } = require('../lib/simulation/manager');
const { JsonStore } = require('../lib/storage/json-store');

function temporaryStore(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'loraforge-test-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return path.join(directory, 'simulations.json');
}

function device(overrides = {}) {
    return {
        name: 'Weather sensor',
        devEui: '0102030405060708',
        joinEui: '1122334455667788',
        appKey: '00112233445566778899AABBCCDDEEFF',
        version: '1.0.2',
        ...overrides
    };
}

test('simulation inventory persists while runtime state and secrets stay private', (t) => {
    const file = temporaryStore(t);
    const first = new SimulationManager({ file });
    const simulation = first.create({ id: 'field-test', name: 'Field test', seed: 1234 });
    const added = simulation.addDevice(device());
    simulation.addGateway({
        id: 'roof-gateway',
        name: 'Roof gateway',
        gatewayEui: '0200000000000001'
    });
    simulation.addScenario({ id: 'telemetry', profile: 'periodic', deviceIds: [added.id], intervalMs: 5000 });

    assert.equal(added.appKey, undefined);
    assert.equal(added.nwkKey, undefined);
    assert.equal(added.hasAppKey, true);

    const second = new SimulationManager({ file });
    const restored = second.get('field-test');
    assert.equal(restored.name, 'Field test');
    assert.equal(restored.statusValue, 'stopped');
    assert.equal(restored.devices.size, 1);
    assert.equal(restored.gateways.size, 1);
    assert.equal(restored.scenarios.size, 1);
    assert.equal(restored.devices.values().next().value.active, false);
    assert.equal(restored.devices.values().next().value.state, null);
    assert.equal(restored.publicView().devices[0].appKey, undefined);
});

test('duplicate simulation and device identifiers cannot silently overwrite data', (t) => {
    const manager = new SimulationManager({ file: temporaryStore(t) });
    const simulation = manager.create({ id: 'unique' });
    simulation.addDevice(device({ id: 'first' }));

    assert.throws(() => simulation.addDevice(device({ devEui: '0102030405060708' })), /DevEUI already exists/);
    assert.throws(() => simulation.addDevice(device({ id: 'first', devEui: '0202030405060708' })), /Device ID already exists/);
    // A stable ID is an external API contract; replacing an existing simulation
    // would destroy its inventory and therefore must be rejected.
    assert.throws(() => manager.create({ id: 'unique' }), /already exists/i);
    assert.throws(() => manager.create({ id: 'invalid', gateway: { gatewayEui: 'invalid' } }), /Gateway EUI/);
    assert.throws(() => manager.get('invalid'), /not found/i);
});

test('gateway and scenario identities remain unique and device assignments are referentially valid', (t) => {
    const manager = new SimulationManager({ file: temporaryStore(t) });
    const simulation = manager.create({ id: 'inventory-contracts' });
    simulation.addGateway({ id: 'primary', gatewayEui: '0200000000000001' });
    assert.throws(() => simulation.addGateway({ id: 'primary', gatewayEui: '0200000000000002' }), /Gateway ID already exists/);
    assert.throws(() => simulation.addGateway({ id: 'secondary', gatewayEui: '0200000000000001' }), /Gateway EUI already exists/);
    assert.throws(() => simulation.addDevice(device({ gatewayId: 'missing' })), /gateway does not exist/i);
    const added = simulation.addDevice(device({ id: 'target', gatewayId: 'primary' }));
    simulation.addScenario({ id: 'traffic', deviceIds: [added.id] });
    assert.throws(() => simulation.addScenario({ id: 'traffic', deviceIds: [added.id] }), /Scenario ID already exists/);
    assert.throws(() => simulation.removeGateway('primary'), /Reassign or delete devices/i);
    assert.throws(() => simulation.removeDevice('target'), /scenarios first/i);
    simulation.removeScenario('traffic');
    simulation.removeDevice('target');
    simulation.removeGateway('primary');
    assert.equal(simulation.gateways.size, 0);
});

test('device imports validate and persist as one transaction', (t) => {
    const file = temporaryStore(t);
    const manager = new SimulationManager({ file });
    const simulation = manager.create({ id: 'imports' });
    const imported = simulation.importDevices([
        device({ id: 'first-import' }),
        device({ id: 'second-import', devEui: '0202030405060708' })
    ]);
    assert.equal(imported.length, 2);
    assert.equal(new SimulationManager({ file }).get('imports').devices.size, 2);
    assert.throws(() => simulation.importDevices([
        device({ id: 'third-import', devEui: '0302030405060708' }),
        device({ id: 'fourth-import', devEui: '0302030405060708' })
    ]), /Duplicate DevEUI/);
    assert.equal(simulation.devices.size, 2);
});

test('scenario creation rejects invalid payload, port, timing and targets', (t) => {
    const manager = new SimulationManager({ file: temporaryStore(t) });
    const simulation = manager.create({ id: 'validation' });

    assert.throws(() => simulation.addScenario({ profile: 'unknown' }), /profile/i);
    assert.throws(() => simulation.addScenario({ profile: 'periodic', intervalMs: -10 }), /interval/i);
    assert.throws(() => simulation.addScenario({ profile: 'periodic', payload: 'XYZ' }), /payload/i);
    assert.throws(() => simulation.addScenario({ profile: 'periodic', port: 300 }), /port/i);
    assert.throws(() => simulation.addScenario({ profile: 'periodic', deviceIds: ['missing'] }), /device/i);
});

test('gateway validation rejects unsafe hosts and invalid radio configuration', () => {
    assert.throws(() => gatewayConfig({ networkHost: 'https://example.test' }), /hostname or IPv4/);
    assert.throws(() => gatewayConfig({ networkHost: 'example.test', networkPort: 0 }), /port/);
    assert.throws(() => gatewayConfig({ gatewayEui: 'NOT-AN-EUI' }), /Gateway EUI/);
});

test('configured OTAA join interval and packet count stop retries at the selected limit', async (t) => {
    const manager = new SimulationManager({ file: temporaryStore(t) });
    const simulation = manager.create({ id: 'join-retry-controls' });
    const gateway = simulation.addGateway({ id: 'retry-gateway', gatewayEui: '0200000000000001',
        joinTimeout: 1000, maxJoinAttempts: 2 });
    const joined = simulation.addDevice(device({ gatewayId: gateway.id }));
    const packets = [];
    simulation.statusValue = 'running';
    simulation.runners.set(gateway.id, { running: true, push: async (phy) => {
        packets.push(phy);
        return { sent: true };
    }, stop() {} });
    try {
        await simulation.joinDevice(joined.id);
        assert.equal(packets.length, 1);
        await waitFor(() => packets.length === 2, 1600);
        await waitFor(() => simulation.devices.get(joined.id).joinError, 1600);
        assert.equal(packets.length, 2);
        assert.equal(simulation.devices.get(joined.id).joinAttempts, 2);
        assert.match(simulation.devices.get(joined.id).joinError, /Maximum join attempts/);
        assert.throws(() => gatewayConfig({ joinTimeout: 999 }), /Join timeout/);
        assert.throws(() => gatewayConfig({ maxJoinAttempts: 11 }), /Maximum join attempts/);
    } finally { simulation.stop(); }
});

test('run actor is tracked independently from simulation creator', async (t) => {
    const manager = new SimulationManager({ file: temporaryStore(t),
        creator: () => 'creator', currentActor: () => 'assigned-operator' });
    const simulation = manager.create({ id: 'assigned-run' });
    simulation.addGateway({ gatewayEui: '0200000000000003', networkHost: '127.0.0.1' });
    try {
        await simulation.start();
        assert.equal(simulation.createdBy, 'creator');
        assert.equal(simulation.runStartedBy, 'assigned-operator');
    } finally { simulation.stop(); }
    assert.equal(simulation.runStartedBy, null);
});

test('two independent simulations run concurrently with separate server endpoints', async (t) => {
    const manager = new SimulationManager({ file: temporaryStore(t) });
    const chirp = manager.create({ id: 'chirp', name: 'ChirpStack' });
    const tts = manager.create({ id: 'tts', name: 'TTS' });
    chirp.addGateway({ gatewayEui: '0200000000000003', networkHost: '127.0.0.1', networkPort: 1700 });
    tts.addGateway({ gatewayEui: '0200000000000004', networkHost: '127.0.0.2', networkPort: 1700 });
    try {
        await chirp.start();
        await tts.start();
        assert.equal(chirp.statusValue, 'running');
        assert.equal(tts.statusValue, 'running');
        assert.equal(manager.runningEuis.size, 2);
        chirp.stop();
        assert.equal(tts.statusValue, 'running');
    } finally { chirp.stop(); tts.stop(); }
});

test('atomic JSON store recovers defaults from a corrupt document', (t) => {
    const file = temporaryStore(t);
    fs.writeFileSync(file, '{broken', 'utf8');
    const store = new JsonStore(file, { schemaVersion: 2, simulations: [] });

    assert.deepEqual(store.load(), { schemaVersion: 2, simulations: [] });
    assert.equal(fs.readdirSync(path.dirname(file)).some((name) => name.startsWith('simulations.json.corrupt-')), true);
    store.save({ schemaVersion: 2, simulations: [{ id: 'saved' }] });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).simulations, [{ id: 'saved' }]);
});

test('JSON store restores an interrupted Windows replacement backup', (t) => {
    const file = temporaryStore(t);
    fs.writeFileSync(`${file}.backup`, JSON.stringify({ schemaVersion: 2, simulations: [{ id: 'recovered' }] }), 'utf8');
    const store = new JsonStore(file, { schemaVersion: 2, simulations: [] });

    assert.equal(store.load().simulations[0].id, 'recovered');
    assert.equal(fs.existsSync(file), true);
    assert.equal(fs.existsSync(`${file}.backup`), false);
});

function attachFakeGateway(simulation) {
    const gateway = simulation.addGateway({ id: 'fake-gateway', gatewayEui: '0200000000000001' });
    simulation.statusValue = 'running';
    simulation.runners.set(gateway.id, { running: true, push: async () => ({ sent: true }) });
    return gateway;
}

function waitFor(check, timeoutMs = 1000) {
    return new Promise((resolve, reject) => {
        const deadline = Date.now() + timeoutMs;
        const timer = setInterval(() => {
            const value = check();
            if (value) { clearInterval(timer); resolve(value); }
            else if (Date.now() >= deadline) { clearInterval(timer); reject(new Error('Timed out waiting for UDP packet')); }
        }, 5);
    });
}

function buildDataDownlink(session, counter, confirmed = false) {
    const address = Number.parseInt(session.devAddr, 16) >>> 0;
    const header = Buffer.alloc(7);
    Buffer.from(session.devAddr, 'hex').reverse().copy(header);
    header.writeUInt16LE(counter, 5);
    const encrypted = lora.cryptPayload(Buffer.from('beef', 'hex'), session.appSKey, address, 1, counter);
    const body = Buffer.concat([Buffer.from([confirmed ? 0xa0 : 0x60]), header, Buffer.from([1]), encrypted]);
    return Buffer.concat([body, lora.dataMic(body, session.sNwkSIntKey, address, 1, counter)]);
}

function encryptJoinAccept(appKey, body) {
    const mhdr = Buffer.from([0x20]);
    const plaintext = Buffer.concat([body, lora.aesCmac(appKey, Buffer.concat([mhdr, body])).subarray(0, 4)]);
    const decipher = crypto.createDecipheriv('aes-128-ecb', Buffer.from(appKey, 'hex'), null);
    decipher.setAutoPadding(false);
    return Buffer.concat([mhdr, decipher.update(plaintext), decipher.final()]);
}

test('network OTAA waits for and verifies a matching join-accept', async (t) => {
    const manager = new SimulationManager({ file: temporaryStore(t) });
    const simulation = manager.create({ id: 'otaa-network', mode: 'network' });
    const gateway = attachFakeGateway(simulation);
    const added = simulation.addDevice(device({ id: 'otaa-device', gatewayId: gateway.id }));
    t.after(() => {
        for (const timer of simulation.joinTimers.values()) clearTimeout(timer);
    });

    const request = await simulation.joinDevice(added.id);
    assert.equal(request.joining, true);
    assert.equal(simulation.devices.get(added.id).active, false);

    const body = Buffer.concat([
        Buffer.from('010203', 'hex'),
        Buffer.from('040506', 'hex'),
        Buffer.from('DA1B0126', 'hex'),
        Buffer.from([0, 1])
    ]);
    simulation.handleDownlink(gateway.id, encryptJoinAccept(device().appKey, body), { freq: 869.525, datr: 'SF12BW125' });

    const joined = simulation.devices.get(added.id);
    assert.equal(joined.active, true);
    assert.equal(joined.joining, false);
    assert.equal(joined.state.devAddr, '26011BDA');
    assert.equal(joined.state.fCntUp, 0);
    assert.equal(simulation.metrics.joins, 1);
});

test('simulation start joins OTAA, activates and uplinks ABP, and skips disabled scenarios', async (t) => {
    let simulation;
    t.after(() => simulation?.stop());
    const manager = new SimulationManager({ file: temporaryStore(t) });
    simulation = manager.create({ id: 'automatic-joins' });
    const gateway = simulation.addGateway({ id: 'join-gateway', gatewayEui: '0200000000000001' });
    const first = simulation.addDevice(device({ id: 'join-one', gatewayId: gateway.id }));
    const second = simulation.addDevice(device({ id: 'join-two', devEui: '0102030405060709', gatewayId: gateway.id }));
    const abp = simulation.addDevice({ id: 'abp-start', activation: 'ABP', version: '1.0.2',
        devEui: '1111111111111111', devAddr: '26011BDB', gatewayId: gateway.id,
        nwkSKey: '00112233445566778899AABBCCDDEEFF', appSKey: 'FFEEDDCCBBAA99887766554433221100' });
    const scenario = simulation.addScenario({ id: 'disabled-traffic', profile: 'periodic',
        deviceIds: [first.id], intervalMs: 1000, enabled: false });
    const sends = [];
    const events = [];
    simulation.on('event', (event) => events.push(event));
    simulation.runners.set(gateway.id, { running: true, push: async (packet) => { sends.push(packet); return { sent: true }; }, stop() {} });
    await simulation.start();
    assert.equal(sends.length, 3);
    assert.equal(sends.filter((packet) => (packet[0] & 0xe0) === 0x00).length, 2);
    assert.equal(sends.filter((packet) => (packet[0] & 0xe0) === 0x40).length, 1);
    assert.equal(simulation.devices.get(first.id).joining, true);
    assert.equal(simulation.devices.get(second.id).joining, true);
    assert.equal(simulation.devices.get(abp.id).active, true);
    assert.equal(simulation.devices.get(abp.id).state.fCntUp, 1);
    assert(events.some((event) => event.type === 'abp_activated' && event.details.deviceId === abp.id));
    assert.deepEqual(events.filter((event) => event.type === 'join_request').map((event) => event.details.deviceId).sort(), [first.id, second.id].sort());
    assert.deepEqual(events.filter((event) => event.type === 'uplink').map((event) => event.details.deviceId), [abp.id]);
    assert.equal(simulation.scenarioTimers?.has(scenario.id) || false, false);
    simulation.pause();
    await simulation.resume();
    assert.equal(sends.length, 3);
    assert.equal(simulation.devices.get(abp.id).state.fCntUp, 1);
    simulation.updateScenario(scenario.id, { enabled: true });
    assert.equal(simulation.scenarioTimers.has(scenario.id), true);
    simulation.updateScenario(scenario.id, { enabled: false });
    assert.equal(simulation.scenarioTimers.has(scenario.id), false);
});

test('ABP startup reports a failed first uplink while retaining its local session', async (t) => {
    let simulation;
    t.after(() => simulation?.stop());
    const manager = new SimulationManager({ file: temporaryStore(t) });
    simulation = manager.create({ id: 'abp-startup-failure' });
    const gateway = simulation.addGateway({ id: 'abp-gateway', gatewayEui: '0200000000000001' });
    const abp = simulation.addDevice({ id: 'abp-device', activation: 'ABP', version: '1.0.2',
        devEui: '1111111111111111', devAddr: '26011BDB', gatewayId: gateway.id,
        nwkSKey: '00112233445566778899AABBCCDDEEFF', appSKey: 'FFEEDDCCBBAA99887766554433221100' });
    const events = [];
    simulation.on('event', (event) => events.push(event));
    simulation.runners.set(gateway.id, { running: true,
        push: async () => ({ sent: false, dropped: true, reason: 'test loss' }), stop() {} });
    await simulation.start();
    const active = simulation.devices.get(abp.id);
    assert.equal(active.active, true);
    assert.equal(active.state.fCntUp, 0);
    assert.match(active.startupError, /test loss/);
    assert(events.some((event) => event.type === 'abp_start_uplink_failed' && event.details.deviceId === abp.id));
});

test('network mode rejects offline activation and supports ABP sessions', async (t) => {
    const manager = new SimulationManager({ file: temporaryStore(t) });
    assert.throws(() => manager.create({ id: 'offline', mode: 'synthetic' }), /Only network simulation mode/);
    const simulation = manager.create({ id: 'abp-network', mode: 'network' });
    attachFakeGateway(simulation);

    const abp = simulation.addDevice({
        id: 'abp-device',
        name: 'ABP meter',
        activation: 'ABP',
        version: '1.0.2',
        devEui: '1111111111111111',
        devAddr: '26011BDB',
        nwkSKey: '00112233445566778899AABBCCDDEEFF',
        appSKey: 'FFEEDDCCBBAA99887766554433221100'
    });
    await simulation.joinDevice(abp.id);
    assert.equal(simulation.devices.get(abp.id).state.devAddr, '26011BDB');
    const publicAbp = simulation.publicView().devices.find((entry) => entry.id === abp.id);
    assert.equal(publicAbp.appSKey, undefined);
    assert.equal(publicAbp.state, undefined);
    assert.equal(publicAbp.pendingJoin, undefined);
    assert.equal(publicAbp.fCntUp, 0);
    assert.equal(JSON.stringify(publicAbp).includes('FFEEDDCCBBAA99887766554433221100'), false);
});

test('uplink input rejects truncated hexadecimal payloads and reserved application ports', async (t) => {
    const manager = new SimulationManager({ file: temporaryStore(t) });
    const simulation = manager.create({ id: 'uplink-validation', mode: 'network' });
    const gateway = attachFakeGateway(simulation);
    const added = simulation.addDevice({
        id: 'abp-uplink', activation: 'ABP', version: '1.0.4', devEui: '1111111111111111',
        devAddr: '26011BDB', nwkSKey: '00112233445566778899AABBCCDDEEFF', appSKey: 'FFEEDDCCBBAA99887766554433221100', gatewayId: gateway.id
    });
    await simulation.joinDevice(added.id);

    await assert.rejects(() => simulation.uplinkDevice(added.id, { payload: 'ABC', port: 1 }), /hexadecimal/);
    await assert.rejects(() => simulation.uplinkDevice(added.id, { payload: '01', port: 224 }), /1-223/);
});

test('a 1.1 ACK uplink retains the confirmed-downlink counter in its MIC until transmission succeeds', async (t) => {
    const manager = new SimulationManager({ file: temporaryStore(t) });
    const simulation = manager.create({ id: 'confirmed-1-1', mode: 'network' });
    const gateway = simulation.addGateway({ id: 'capture', gatewayEui: '0200000000000001' });
    let transmitted;
    let transmitSucceeds = false;
    simulation.statusValue = 'running';
    simulation.runners.set(gateway.id, { running: true, push: async (phy) => { transmitted = phy; return transmitSucceeds ? { sent: true } : { dropped: true, reason: 'packet-loss' }; } });
    const added = simulation.addDevice({ id: 'v11', activation: 'ABP', version: '1.1', devEui: '1111111111111111', devAddr: '26011BDB', nwkSKey: '00112233445566778899AABBCCDDEEFF', appSKey: 'FFEEDDCCBBAA99887766554433221100', gatewayId: gateway.id });
    await simulation.joinDevice(added.id);
    const state = simulation.devices.get(added.id).state;
    simulation.handleDownlink(gateway.id, buildDataDownlink(state, 8, true), { freq: 869.525, datr: 'SF12BW125' });
    assert.equal(state.pendingAck, true);
    assert.equal(state.pendingConfFCnt, 8);
    await assert.rejects(() => simulation.uplinkDevice(added.id, { payload: '01', port: 1 }), /packet-loss/);
    assert.equal(state.pendingAck, true);
    assert.equal(state.pendingConfFCnt, 8);
    transmitSucceeds = true;
    await simulation.uplinkDevice(added.id, { payload: '01', port: 1 });
    const uplink = simulation.eventsSince().findLast((event) => event.type === 'uplink');
    assert.equal(uplink.details.payloadHex, '01');
    assert.equal(uplink.details.payloadText, '\u0001');
    const expected = lora.uplink11Mic(transmitted.subarray(0, -4), { ...state, fCntUp: 0 }, 5, 0, 8);
    const wrong = lora.uplink11Mic(transmitted.subarray(0, -4), { ...state, fCntUp: 0 }, 5, 0, 0);
    assert.deepEqual(transmitted.subarray(-4), expected);
    assert.notDeepEqual(transmitted.subarray(-4), wrong);
    assert.equal(state.pendingAck, false);
    assert.equal(state.pendingConfFCnt, undefined);
});

test('Semtech UDP loopback acknowledges PULL_DATA and validates/schedules PULL_RESP', async (t) => {
    const server = dgram.createSocket('udp4');
    await new Promise((resolve) => server.bind(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const packets = [];
    let peer;
    server.on('message', (packet, remote) => { packets.push(packet); peer = remote; });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'loraforge-udp-test-'));
    const file = path.join(directory, 'simulations.json');
    const manager = new SimulationManager({ file });
    const simulation = manager.create({ id: 'udp-loop', mode: 'network' });
    const gateway = simulation.addGateway({ gatewayEui: '0200000000000001', networkHost: '127.0.0.1', networkPort: port });
    const original = simulation.handleDownlink.bind(simulation);
    let handled = 0;
    simulation.handleDownlink = (...args) => { handled += 1; return original(...args); };
    t.after(async () => {
        simulation.stop();
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(directory, { recursive: true, force: true });
    });
    await simulation.start();
    const pull = await waitFor(() => packets.find((packet) => packet[3] === 2));
    server.send(Buffer.from([2, pull[1], pull[2], 4]), peer.port, peer.address);
    const runner = simulation.runners.get(gateway.id);
    await waitFor(() => !runner.pending.has(Buffer.from([pull[1], pull[2]]).toString('hex')));
    const phy = Buffer.alloc(13); phy[0] = 0x60;
    const valid = { imme: false, tmst: (runner.concentratorTime() + 80000) >>> 0, freq: 869.525, modu: 'LORA', datr: 'SF12BW125', data: phy.toString('base64').replace(/=+$/, '') };
    assert.equal(runner.validatePullResponse(valid).error, undefined);
    assert.equal(runner.validatePullResponse({ ...valid, data: 'A' }).error, 'COLLISION_PACKET');
    assert.equal(runner.validatePullResponse({ ...valid, data: 'AB' }).error, 'COLLISION_PACKET');
    assert.equal(runner.validatePullResponse({ ...valid, freq: '869.525' }).error, 'TX_FREQ');
    assert.equal(runner.validatePullResponse({ ...valid, tmst: undefined, tmms: 1 }).error, 'GPS_UNLOCKED');
    server.send(Buffer.concat([Buffer.from([2, 0x44, 0x55, 3]), Buffer.from(JSON.stringify({ txpk: valid }))]), peer.port, peer.address);
    const accepted = await waitFor(() => packets.find((packet) => packet[3] === 5 && packet[1] === 0x44));
    assert.equal(JSON.parse(accepted.subarray(12).toString()).txpk_ack.error, 'NONE');
    assert.equal(handled, 0);
    await waitFor(() => handled === 1, 500);
    const invalid = { ...valid, imme: true, freq: 850.1 };
    server.send(Buffer.concat([Buffer.from([2, 0x66, 0x77, 3]), Buffer.from(JSON.stringify({ txpk: invalid }))]), peer.port, peer.address);
    const rejected = await waitFor(() => packets.find((packet) => packet[3] === 5 && packet[1] === 0x66));
    assert.equal(JSON.parse(rejected.subarray(12).toString()).txpk_ack.error, 'TX_FREQ');
    assert.equal(handled, 1);
    server.send(Buffer.from([2, 0x22, 0x33, 3]), peer.port, peer.address);
    const malformed = await waitFor(() => packets.find((packet) => packet[3] === 5 && packet[1] === 0x22));
    assert.equal(JSON.parse(malformed.subarray(12).toString()).txpk_ack.error, 'COLLISION_PACKET');
});

test('regional metadata supplies RX defaults, RX1 mapping and payload limits', () => {
    assert.equal(regions.getRegion('AS923').id, 'AS923-1');
    assert.equal(regions.getRegion('IN865').defaultRx2.frequency, 866550000);
    assert.equal(regions.rx1DataRate('US915', 0, 0), 10);
    assert.equal(regions.rx1DataRate('EU868', 5, 3), 2);
    assert.equal(regions.maxPayload('US915', 0), 11);
    assert.equal(regions.maxPayload('EU868', 5), 242);
    assert.equal(regions.getRegion('US915').channelMask.channelCount, 72);
});
