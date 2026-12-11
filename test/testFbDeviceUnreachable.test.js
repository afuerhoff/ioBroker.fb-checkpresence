'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const path = require('node:path');
const { describe, it } = require('mocha');
const objects = require('../lib/objects');

const filename = path.join(__dirname, '../main.js');
const localRequire = createRequire(filename);
const sandbox = {
    module: { exports: {} },
    require: name => (name === '@iobroker/adapter-core' ? { Adapter: class {} } : localRequire(name)),
};
vm.runInNewContext(`${fs.readFileSync(filename, 'utf8')}\nmodule.exports = FbCheckpresence;`, sandbox);
const Adapter = sandbox.module.exports;

describe('FRITZ!Box device unreachable state', () => {
    it('creates a boolean indicator with the unreach maintenance role', async () => {
        const createdObjects = new Map();
        const adapter = {
            config: { fbdevices: true },
            adapterStates: [],
            isFbDeviceSelected: () => true,
            async getObjectAsync() {
                return null;
            },
            async setObjectNotExistsAsync(id, object) {
                createdObjects.set(id, object);
                return true;
            },
            async getStateAsync() {
                return null;
            },
            log: { warn() {} },
        };

        const success = await objects.createFbDeviceObjects(
            adapter,
            adapter.adapterStates,
            [{ hn: 'device-a', hnOrg: 'Device A', mac: '02:00:00:00:00:0A' }],
            true,
        );

        assert.equal(success, true);
        assert.deepEqual(createdObjects.get('fb-devices.device-a.unreachable').common, {
            name: 'device-a.unreachable',
            desc: 'Unreachable state of the device',
            role: 'indicator.maintenance.unreach',
            type: 'boolean',
            def: true,
            read: true,
            write: false,
            unit: undefined,
        });
    });

    it('sets unreachable to the inverse of active for online and offline devices', async () => {
        const adapter = Object.create(Adapter.prototype);
        const writtenStates = new Map();
        Object.assign(adapter, {
            hosts: [
                { hn: 'online', mac: '02:00:00:00:00:01', ip: '192.0.2.1', active: true },
                { hn: 'offline', mac: '02:00:00:00:00:02', ip: '192.0.2.2', active: false },
            ],
            config: { fbdevices: true },
            enabled: true,
            HTML_END: '</table>',
            HTML_GUEST: '<table>',
            HTML_FB: '<table>',
            isFbDeviceSelected: () => true,
            createHTMLTableRow: () => '',
            log: { debug() {} },
            async setStateChangedAsync(id, state) {
                writtenStates.set(id, state);
            },
        });

        const success = await adapter.getDeviceInfo();

        assert.equal(success, true);
        assert.equal(writtenStates.get('fb-devices.online.active').val, true);
        assert.equal(writtenStates.get('fb-devices.online.unreachable').val, false);
        assert.equal(writtenStates.get('fb-devices.offline.active').val, false);
        assert.equal(writtenStates.get('fb-devices.offline.unreachable').val, true);
    });
});
