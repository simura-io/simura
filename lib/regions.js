'use strict';

// Regional defaults and limits follow LoRa Alliance RP002-1.0.5. The simulator
// models LoRa data rates; LR-FHSS entries are intentionally not scheduled yet.
function range(start, step, count) {
    return Array.from({ length: count }, (_, index) => start + index * step);
}

const DYNAMIC_UPLINK_RATES = Object.freeze({
    0: 'SF12BW125', 1: 'SF11BW125', 2: 'SF10BW125', 3: 'SF9BW125',
    4: 'SF8BW125', 5: 'SF7BW125', 6: 'SF7BW250', 7: 'FSK50000'
});
const DYNAMIC_PAYLOAD = Object.freeze({ 0: 51, 1: 51, 2: 51, 3: 115, 4: 242, 5: 242, 6: 242, 7: 242 });
const US_UPLINK_RATES = Object.freeze({ 0: 'SF10BW125', 1: 'SF9BW125', 2: 'SF8BW125', 3: 'SF7BW125', 4: 'SF8BW500' });
const US_DOWNLINK_RATES = Object.freeze({ 8: 'SF12BW500', 9: 'SF11BW500', 10: 'SF10BW500', 11: 'SF9BW500', 12: 'SF8BW500', 13: 'SF7BW500' });
const AU_UPLINK_RATES = Object.freeze({ 0: 'SF12BW125', 1: 'SF11BW125', 2: 'SF10BW125', 3: 'SF9BW125', 4: 'SF8BW125', 5: 'SF7BW125', 6: 'SF8BW500' });
const FIXED_PAYLOAD = Object.freeze({ 0: 51, 1: 51, 2: 115, 3: 242, 4: 242, 5: 242, 6: 242 });

function dynamicRegion(id, channels, options) {
    const enabledChannels = channels.concat(options.additionalChannels || []);
    return {
        id,
        plan: 'dynamic',
        joinChannels: channels,
        uplinkChannels: enabledChannels,
        downlinkChannels: enabledChannels,
        uplinkDataRates: DYNAMIC_UPLINK_RATES,
        downlinkDataRates: DYNAMIC_UPLINK_RATES,
        dataRates: DYNAMIC_UPLINK_RATES,
        maxApplicationPayload: options.maxApplicationPayload || DYNAMIC_PAYLOAD,
        defaultRx2: options.defaultRx2,
        frequencyRange: options.frequencyRange,
        rx1OffsetRange: options.rx1OffsetRange || [0, 5],
        maxEirp: options.maxEirp,
        dutyCycle: options.dutyCycle,
        dwellTime: options.dwellTime || { uplinkMs: null, downlinkMs: null },
        channelMask: { type: 'dynamic', blocks: 6, channelsPerBlock: 16, maxChannels: 96 },
        specification: 'RP002-1.0.5'
    };
}

const REGIONS = Object.freeze({
    EU868: dynamicRegion('EU868', [868100000, 868300000, 868500000], {
        additionalChannels: [867100000, 867300000, 867500000, 867700000, 867900000],
        defaultRx2: { frequency: 869525000, dataRate: 0 }, frequencyRange: [863000000, 870000000], maxEirp: 16, dutyCycle: true
    }),
    US915: {
        id: 'US915', plan: 'fixed', joinChannels: range(902300000, 200000, 64),
        uplinkChannels: range(902300000, 200000, 64).concat(range(903000000, 1600000, 8)),
        downlinkChannels: range(923300000, 600000, 8), uplinkDataRates: US_UPLINK_RATES,
        downlinkDataRates: US_DOWNLINK_RATES, dataRates: { ...US_UPLINK_RATES, ...US_DOWNLINK_RATES },
        maxApplicationPayload: { 0: 11, 1: 53, 2: 125, 3: 242, 4: 242 },
        defaultRx2: { frequency: 923300000, dataRate: 8 }, frequencyRange: [902000000, 928000000], rx1OffsetRange: [0, 3], maxEirp: 30,
        dutyCycle: false, dwellTime: { uplinkMs: 400, downlinkMs: 400 },
        channelMask: { type: 'fixed', blocks: 5, channelsPerBlock: 16, channelCount: 72 }, specification: 'RP002-1.0.5'
    },
    AU915: {
        id: 'AU915', plan: 'fixed', joinChannels: range(915200000, 200000, 64),
        uplinkChannels: range(915200000, 200000, 64).concat(range(915900000, 1600000, 8)),
        downlinkChannels: range(923300000, 600000, 8), uplinkDataRates: AU_UPLINK_RATES,
        downlinkDataRates: US_DOWNLINK_RATES, dataRates: { ...AU_UPLINK_RATES, ...US_DOWNLINK_RATES },
        maxApplicationPayload: FIXED_PAYLOAD, defaultRx2: { frequency: 923300000, dataRate: 8 },
        frequencyRange: [915000000, 928000000], rx1OffsetRange: [0, 5], maxEirp: 30, dutyCycle: false,
        dwellTime: { uplinkMs: null, downlinkMs: null, configurableUplinkMs: 400 },
        channelMask: { type: 'fixed', blocks: 5, channelsPerBlock: 16, channelCount: 72 }, specification: 'RP002-1.0.5'
    },
    'AS923-1': dynamicRegion('AS923-1', [923200000, 923400000], {
        defaultRx2: { frequency: 923200000, dataRate: 2 }, frequencyRange: [915000000, 928000000], rx1OffsetRange: [0, 7], maxEirp: 16,
        dutyCycle: true, dwellTime: { uplinkMs: null, downlinkMs: null, configurableMs: 400 }
    }),
    IN865: dynamicRegion('IN865', [865062500, 865402500, 865985000], {
        defaultRx2: { frequency: 866550000, dataRate: 2 }, frequencyRange: [865000000, 867000000], rx1OffsetRange: [0, 7], maxEirp: 30, dutyCycle: true
    }),
    KR920: dynamicRegion('KR920', [922100000, 922300000, 922500000], {
        defaultRx2: { frequency: 921900000, dataRate: 0 }, frequencyRange: [920900000, 923300000], rx1OffsetRange: [0, 5], maxEirp: 14, dutyCycle: true,
        dwellTime: { uplinkMs: 4000, downlinkMs: null }
    })
});

function normalizeRegionId(id) {
    const normalized = String(id || 'EU868').toUpperCase();
    return normalized === 'AS923' ? 'AS923-1' : normalized;
}

function getRegion(id) {
    const normalized = normalizeRegionId(id);
    const region = REGIONS[normalized];
    if (!region) throw new Error(`Unsupported LoRaWAN region: ${id}. Supported regions: ${Object.keys(REGIONS).join(', ')}`);
    return region;
}

function getChannel(regionId, index, direction = 'uplink') {
    const region = getRegion(regionId);
    const channels = direction === 'downlink' ? region.downlinkChannels : region.uplinkChannels;
    if (!Number.isInteger(index) || index < 0 || index >= channels.length) throw new RangeError(`Channel ${index} is not valid for ${region.id} ${direction}`);
    return channels[index];
}

function validateDataRate(regionId, dataRate, direction = 'uplink') {
    const region = getRegion(regionId);
    const rates = direction === 'downlink' ? region.downlinkDataRates : region.uplinkDataRates;
    if (!Number.isInteger(dataRate) || !Object.prototype.hasOwnProperty.call(rates, dataRate)) throw new RangeError(`Data rate DR${dataRate} is not valid for ${region.id} ${direction}`);
    return rates[dataRate];
}

function validateFrequency(regionId, frequency, direction = 'uplink') {
    const region = getRegion(regionId);
    const channels = direction === 'downlink' ? region.downlinkChannels : region.uplinkChannels;
    if (!Number.isInteger(frequency) || !channels.includes(frequency)) throw new RangeError(`Frequency ${frequency} is not an enabled ${region.id} ${direction} channel`);
    return frequency;
}

function rx1DataRate(regionId, uplinkDataRate, offset = 0, downlinkDwellTime = false) {
    const region = getRegion(regionId);
    validateDataRate(regionId, uplinkDataRate, 'uplink');
    if (!Number.isInteger(offset) || offset < region.rx1OffsetRange[0] || offset > region.rx1OffsetRange[1]) throw new RangeError(`RX1 offset ${offset} is not valid for ${region.id}`);
    let result;
    if (region.id === 'US915') result = Math.max(8, Math.min(13, uplinkDataRate + 10 - offset));
    else if (region.id === 'AU915') result = Math.max(8, Math.min(13, uplinkDataRate + 8 - offset));
    else if (region.id === 'AS923-1' && downlinkDwellTime) result = Math.max(2, uplinkDataRate - offset);
    else if (offset <= 5) result = Math.max(0, uplinkDataRate - offset);
    else result = Math.min(7, uplinkDataRate + offset - 5);
    validateDataRate(regionId, result, 'downlink');
    return result;
}

function isFrequencyInBand(regionId, frequency) {
    const region = getRegion(regionId);
    return Number.isInteger(frequency) && frequency >= region.frequencyRange[0] && frequency <= region.frequencyRange[1];
}

function isDownlinkFrequencyAllowed(regionId, frequency) {
    const region = getRegion(regionId);
    if (!isFrequencyInBand(regionId, frequency)) return false;
    return region.plan === 'dynamic' || region.downlinkChannels.includes(frequency);
}

function maxPayload(regionId, dataRate) {
    const region = getRegion(regionId);
    validateDataRate(regionId, dataRate, 'uplink');
    const limit = region.maxApplicationPayload[dataRate];
    if (!Number.isInteger(limit)) throw new RangeError(`No LoRa application payload limit is defined for ${region.id} DR${dataRate}`);
    return limit;
}

module.exports = { REGIONS, getChannel, getRegion, isDownlinkFrequencyAllowed, isFrequencyInBand, maxPayload, normalizeRegionId, rx1DataRate, validateDataRate, validateFrequency };
