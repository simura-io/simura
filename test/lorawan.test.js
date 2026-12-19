const assert = require('node:assert/strict');
const test = require('node:test');
const { aesCmac, buildJoinRequest, buildUplink, cryptPayload, derive10xSessionKeys, derive11SessionKeys, deriveJoinServerKeys, joinAcceptMic11 } = require('../lib/lorawan');

test('AES-CMAC matches NIST empty-message vector', () => {
    assert.equal(aesCmac('2b7e151628aed2a6abf7158809cf4f3c', Buffer.alloc(0)).toString('hex'), 'bb1d6929e95937287fa37d129b756746');
});

test('AES-CMAC matches NIST one-block vector', () => {
    assert.equal(aesCmac('2b7e151628aed2a6abf7158809cf4f3c', Buffer.from('6bc1bee22e409f96e93d7e117393172a', 'hex')).toString('hex'), '070a16b46b4d4144f79bdd9dd04a287c');
});

test('join request has the required wire length and byte order', () => {
    const frame = buildJoinRequest({ devEui:'0102030405060708', joinEui:'1122334455667788', appKey:'00112233445566778899AABBCCDDEEFF', nwkKey:'00112233445566778899AABBCCDDEEFF', version:'1.0.2', devNonce:Buffer.from('3412','hex') });
    assert.equal(frame.length, 23);
    assert.equal(frame.subarray(1, 9).toString('hex'), '8877665544332211');
    assert.equal(frame.subarray(9, 17).toString('hex'), '0807060504030201');
});

test('payload cipher is symmetric and supports 32-bit counters', () => {
    const input = Buffer.from('00112233445566778899aabbccddeeff00', 'hex');
    const key = '00112233445566778899aabbccddeeff';
    const encrypted = cryptPayload(input, key, 0x01020304, 0, 70000);
    assert.deepEqual(cryptPayload(encrypted, key, 0x01020304, 0, 70000), input);
});

test('1.0.x derives distinct network and application keys', () => {
    const keys = derive10xSessionKeys('00112233445566778899aabbccddeeff', Buffer.from('010203','hex'), Buffer.from('040506','hex'), Buffer.from('0708','hex'));
    assert.notEqual(keys.fNwkSIntKey, keys.appSKey);
    assert.equal(keys.fNwkSIntKey, keys.sNwkSIntKey);
});

test('1.1 derives four purpose-specific keys', () => {
    const keys = derive11SessionKeys('00112233445566778899aabbccddeeff', 'ffeeddccbbaa99887766554433221100', Buffer.from('010203','hex'), Buffer.from('0807060504030201','hex'), Buffer.from('090a','hex'));
    assert.equal(new Set(Object.values(keys)).size, 4);
});

test('1.1 derives join-server keys and a four-byte join MIC', () => {
    const keys = deriveJoinServerKeys('00112233445566778899aabbccddeeff', Buffer.from('1020304050607080', 'hex'));
    assert.notEqual(keys.jsEncKey, keys.jsIntKey);
    const mic = joinAcceptMic11(keys.jsIntKey, Buffer.from('0807060504030201', 'hex'), Buffer.from('090a', 'hex'), Buffer.from([0x20]), Buffer.alloc(12));
    assert.equal(mic.length, 4);
});

test('1.1 uplink MIC uses both network integrity keys', () => {
    const base = { devAddr:'01020304', fCntUp:70000, port:1, payload:Buffer.from('abcd','hex'), appSKey:'00112233445566778899aabbccddeeff', fNwkSIntKey:'102132435465768798a9bacbdcedfe0f', sNwkSIntKey:'ffeeddccbbaa99887766554433221100', version:'1.1', txDr:5, txCh:2 };
    const first = buildUplink(base);
    const second = buildUplink({ ...base, sNwkSIntKey:'00112233445566778899aabbccddeeff' });
    assert.equal(first.length, 15);
    assert.notDeepEqual(first.subarray(-4), second.subarray(-4));
});
