const assert = require('node:assert/strict');
const test = require('node:test');
const lora = require('../lib/lorawan');
const regions = require('../lib/regions');

const keys = { devAddr: '26011BDA', appSKey: '00112233445566778899aabbccddeeff', fNwkSIntKey: '102132435465768798a9bacbdcedfe0f', sNwkSIntKey: 'ffeeddccbbaa99887766554433221100', nwkSEncKey: 'ffeeddccbbaa99887766554433221100' };

function downlink({ counter, port, payload = Buffer.alloc(0), fOpts = Buffer.alloc(0), confirmed = false }) {
    const address = Number.parseInt(keys.devAddr, 16) >>> 0;
    const header = Buffer.alloc(7);
    Buffer.from(keys.devAddr, 'hex').reverse().copy(header);
    header[4] = fOpts.length;
    header.writeUInt16LE(counter & 0xffff, 5);
    const encrypted = port === null ? Buffer.alloc(0) : lora.cryptPayload(payload, port === 0 ? keys.nwkSEncKey : keys.appSKey, address, 1, counter);
    const body = Buffer.concat([Buffer.from([confirmed ? 0xa0 : 0x60]), header, fOpts, port === null ? Buffer.alloc(0) : Buffer.from([port]), encrypted]);
    return Buffer.concat([body, lora.dataMic(body, keys.sNwkSIntKey, address, 1, counter)]);
}

test('uplinks carry confirmed bit, FOpts and MAC-port encryption', () => {
    const frame = lora.buildUplink({ ...keys, fCntUp: 9, port: 0, payload: Buffer.from('0203', 'hex'), fOpts: Buffer.from('aabb', 'hex'), confirmed: true, version: '1.0.4' });
    assert.equal(frame[0] >>> 5, lora.MTYPE.CONFIRMED_UP);
    assert.equal(frame[5] & 15, 2);
    assert.notDeepEqual(frame.subarray(-6, -4), Buffer.from('0203', 'hex'));
    assert.throws(() => lora.buildUplink({ ...keys, fCntUp: 0, payload: Buffer.from([1]) }), /FPort/);
    assert.throws(() => lora.buildUplink({ ...keys, fCntUp: 0, port: 1, fOpts: Buffer.alloc(16) }), /FOpts/);
});

test('downlink parser selects 1.1 NFCntDown and AFCntDown without mutating state', () => {
    const session = { ...keys, nFCntDown: 4, aFCntDown: 40 };
    const network = lora.parseDownlink(downlink({ counter: 5, port: 0, payload: Buffer.from('01', 'hex') }), session);
    assert.equal(network.counterType, 'NFCntDown');
    assert.deepEqual(network.nextCounters, { nFCntDown: 6 });
    assert.equal(session.nFCntDown, 4);
    const application = lora.parseDownlink(downlink({ counter: 41, port: 12, payload: Buffer.from('cafe', 'hex') }), session);
    assert.equal(application.counterType, 'AFCntDown');
    assert.equal(application.payload.toString('hex'), 'cafe');
    assert.throws(() => lora.parseDownlink(downlink({ counter: 3, port: 0 }), session), /replay/);
});

test('ABP, rejoin and both CFList forms have deterministic wire contracts', () => {
    const session = lora.buildAbpSession({ devAddr: keys.devAddr, nwkSKey: keys.nwkSEncKey, appSKey: keys.appSKey });
    assert.equal(session.nFCntDown, 0);
    assert.equal(lora.buildRejoinRequest({ type: 1, joinEui: '0102030405060708', devEui: '1122334455667788', rjCount: 7, micKey: keys.sNwkSIntKey }).length, 24);
    assert.equal(lora.buildRejoinRequest({ type: 0, netId: '000013', devEui: '1122334455667788', rjCount: 7, micKey: keys.sNwkSIntKey }).length, 19);
    assert.deepEqual(lora.decodeCfList(lora.encodeCfList({ frequencies: [8681000, 8683000, 8685000, 0, 0] })).frequencies.slice(0, 3), [8681000, 8683000, 8685000]);
    assert.deepEqual(lora.decodeCfList(lora.encodeCfList({ channelMasks: [1, 2, 3, 4, 5] })).channelMasks, [1, 2, 3, 4, 5]);
});

test('MAC command envelopes reject malformed payloads', () => {
    const encoded = lora.encodeMacCommands([
        { name: 'LinkADRReq', bytes: Buffer.from('51030001', 'hex') },
        { name: 'TxParamSetupReq', bytes: Buffer.from([0x31]) },
        { name: 'DlChannelReq', bytes: Buffer.from('01020304', 'hex') }
    ]);
    assert.equal(encoded.toString('hex'), '035103000109310a01020304');
    assert.deepEqual(lora.decodeMacCommands(encoded, 'down').map((command) => command.name), ['LinkADRReq', 'TxParamSetupReq', 'DlChannelReq']);
    assert.throws(() => lora.encodeMacCommands([{ name: 'LinkADRReq', bytes: Buffer.from([1]) }]), /requires/);
    assert.throws(() => lora.decodeMacCommands(Buffer.from([3, 1])), /Truncated/);
});

test('regional profiles expose valid channel and DR contracts', () => {
    for (const id of ['EU868', 'US915', 'AU915', 'AS923-1', 'IN865', 'KR920']) assert.ok(regions.getRegion(id).uplinkChannels.length > 0);
    assert.equal(regions.getChannel('US915', 0), 902300000);
    assert.equal(regions.validateDataRate('EU868', 5), 'SF7BW125');
    assert.deepEqual(regions.getRegion('EU868').joinChannels, [868100000, 868300000, 868500000]);
    assert.equal(regions.validateFrequency('EU868', 867100000), 867100000);
    assert.throws(() => regions.validateDataRate('EU868', 13), /not valid/);
    assert.throws(() => regions.validateFrequency('EU868', 902300000), /not an enabled/);
    assert.equal(regions.isDownlinkFrequencyAllowed('EU868', 869525000), true);
    assert.equal(regions.isDownlinkFrequencyAllowed('US915', 869525000), false);
    assert.equal(regions.isDownlinkFrequencyAllowed('US915', 923300000), true);
});
