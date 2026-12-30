'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const path = require('node:path');
const { describe, it } = require('mocha');

const filename = path.join(__dirname, '../main.js');
const localRequire = createRequire(filename);
const sandbox = {
    module: { exports: {} },
    require: name => (name === '@iobroker/adapter-core' ? { Adapter: class {} } : localRequire(name)),
};
vm.runInNewContext(`${fs.readFileSync(filename, 'utf8')}\nmodule.exports = FbCheckpresence;`, sandbox);
const Adapter = sandbox.module.exports;

/**
 * @param {string} name - Hostname
 * @param {number} nr - Last part of the addresses
 * @param {object} [options] - Changed values of the entry
 * @returns {object} entry of the FRITZ!Box host list
 */
function entry(name, nr, options = {}) {
    return {
        HostName: name,
        MACAddress: `02:00:00:00:00:0${nr}`,
        IPAddress: `192.0.2.${nr}`,
        Active: '1',
        InterfaceType: '802.11',
        'X_AVM-DE_Speed': '100',
        'X_AVM-DE_Guest': '1',
        'X_AVM-DE_VPN': '0',
        'X_AVM-DE_Disallow': '0',
        ...options,
    };
}

/**
 * @param {object[]} deviceList - Host list of the FRITZ!Box
 * @param {string[]} [known] - Hostnames that exist as fb-devices already
 * @returns {Promise<{ json: object[], html: string, states: Map<string, any>, hosts: object[], adapter: any }>} written guest states
 */
async function run(deviceList, known = deviceList.map(item => item.HostName)) {
    const states = new Map();
    const adapter = Object.create(Adapter.prototype);
    Object.assign(adapter, {
        namespace: 'fb-checkpresence.0',
        FORBIDDEN_CHARS: /[\][.*,;'"`<>\\?\s]+/g,
        Fb: { deviceList },
        config: { fbdevices: true, guestinfo: true },
        enabled: true,
        HTML_END: '</table>',
        HTML_GUEST: '<table>',
        HTML_FB: '<table>',
        isFbDeviceSelected: () => true,
        log: { debug() {}, info() {}, warn() {} },
        errorHandler(error) {
            throw error;
        },
        async getDevicesAsync() {
            return [...new Set(known)].map(name => ({
                _id: `fb-checkpresence.0.fb-devices.${name}`,
                common: { name: `fb-devices.${name}`, desc: name },
            }));
        },
        async setStateChangedAsync(id, state) {
            states.set(id, state.val);
        },
    });
    await adapter.getAllFbObjects();
    assert.equal(await adapter.getDeviceInfo(), true);
    return {
        json: JSON.parse(states.get('guest.listJson')),
        html: states.get('guest.listHtml'),
        states,
        hosts: adapter.hosts,
        adapter,
    };
}

const row = (name, nr, disabled = false) => ({
    Hostname: name,
    'IP-Address': `192.0.2.${nr}`,
    'MAC-Address': `02:00:00:00:00:0${nr}`,
    disabled,
});

describe('Guest devices', () => {
    it('lists and counts active guests with the same hostname individually', async () => {
        const { json, html, states } = await run([
            entry('phone', 1),
            entry('tablet', 2),
            entry('phone', 3),
            entry('phone', 4),
        ]);
        assert.deepEqual(json, [row('phone', 1), row('phone', 3), row('phone', 4), row('tablet', 2)]);
        assert.equal(states.get('guest.count'), 4);
        assert.equal(states.get('guest.presence'), true);
        assert.equal(states.get('guest.presentGuests'), 'phone, phone, phone, tablet');
        assert.equal(html.split('<tr>').length - 1, 4);
        assert.ok(html.includes('<tr><td>phone</td><td>192.0.2.3</td><td>02:00:00:00:00:03</td></tr>'));
    });

    it('lists new guests with the same hostname individually, if there is no fb-device yet', async () => {
        const { json, states } = await run([entry('phone', 1), entry('phone', 2)], []);
        assert.deepEqual(json, [row('phone', 1), row('phone', 2)]);
        assert.equal(states.get('guest.count'), 2);
    });

    it('does not list an inactive guest with the hostname of an active one', async () => {
        const { json, states } = await run([entry('phone', 1, { Active: '0' }), entry('phone', 2)]);
        assert.deepEqual(json, [row('phone', 2)]);
        assert.equal(states.get('guest.count'), 1);
        assert.equal(states.get('guest.presence'), true);
    });

    it('counts an active guest without an IP address', async () => {
        const { json, states } = await run([entry('phone', 1, { Active: '0' }), entry('phone', 2, { IPAddress: '' })]);
        assert.deepEqual(json, [{ ...row('phone', 2), 'IP-Address': '' }]);
        assert.equal(states.get('guest.count'), 1);
        assert.equal(states.get('guest.presence'), true);
    });

    it('lists only the guest, if a device of the home network has the same hostname', async () => {
        const { json } = await run([entry('phone', 1, { 'X_AVM-DE_Guest': '0' }), entry('phone', 2)]);
        assert.deepEqual(json, [row('phone', 2)]);
    });

    it('lists a device only once, if the FRITZ!Box reports its MAC address twice', async () => {
        const { json, states } = await run([entry('phone', 1), entry('phone', 1, { IPAddress: '192.0.2.9' })]);
        assert.deepEqual(json, [row('phone', 1)]);
        assert.equal(states.get('guest.count'), 1);
    });

    it('lists a single guest', async () => {
        const { json, states } = await run([entry('phone', 1), entry('pc', 2, { 'X_AVM-DE_Guest': '0' })]);
        assert.deepEqual(json, [row('phone', 1)]);
        assert.equal(states.get('guest.count'), 1);
        assert.equal(states.get('guest.presentGuests'), 'phone');
    });

    it('lists nothing without an active guest', async () => {
        const { json, html, states } = await run([
            entry('phone', 1, { Active: '0' }),
            entry('pc', 2, { 'X_AVM-DE_Guest': '0' }),
        ]);
        assert.deepEqual(json, []);
        assert.equal(html, '<table></table>');
        assert.equal(states.get('guest.count'), 0);
        assert.equal(states.get('guest.presence'), false);
        assert.equal(states.get('guest.presentGuests'), '');
    });

    it('writes the disabled value of the guest itself', async () => {
        const { json } = await run([
            entry('pc', 1, { 'X_AVM-DE_Disallow': '1' }),
            entry('phone', 2, { 'X_AVM-DE_Disallow': '0' }),
            entry('tablet', 3, { 'X_AVM-DE_Disallow': '1' }),
        ]);
        assert.deepEqual(json, [row('pc', 1, true), row('phone', 2, false), row('tablet', 3, true)]);
    });

    it('keeps the guests, if the host list could not be loaded', async () => {
        const { adapter, states } = await run([entry('phone', 1), entry('phone', 2)]);
        states.clear();
        adapter.Fb.deviceList = null;
        await adapter.getAllFbObjects();
        await adapter.getDeviceInfo();
        assert.equal(states.get('guest.count'), 2);
        assert.equal(states.get('guest.presence'), true);
    });

    it('keeps one merged entry per hostname in fb-devices', async () => {
        const { states, hosts } = await run([entry('phone', 1), entry('phone', 2, { Active: '0' })]);
        assert.equal(hosts.length, 1);
        assert.equal(states.get('fb-devices.phone.macaddress'), '02:00:00:00:00:01, 02:00:00:00:00:02');
        assert.equal(states.get('fb-devices.phone.ipaddress'), '192.0.2.1, 192.0.2.2');
        assert.equal(JSON.parse(states.get('fb-devices.json')).length, 1);
    });
});
