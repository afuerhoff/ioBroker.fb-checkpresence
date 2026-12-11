'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const path = require('node:path');

// Load the real adapter methods without starting a controller or connecting to a FRITZ!Box.
const filename = path.join(__dirname, '../main.js');
const localRequire = createRequire(filename);
const sandbox = {
    module: { exports: {} },
    require: name => (name === '@iobroker/adapter-core' ? { Adapter: class {} } : localRequire(name)),
};
vm.runInNewContext(`${fs.readFileSync(filename, 'utf8')}\nmodule.exports = FbCheckpresence;`, sandbox);
const Adapter = sandbox.module.exports;

const hostList = [
    { HostName: 'device-a', IPAddress: '192.0.2.10', MACAddress: '02:00:00:00:00:0A', Active: '1' },
    { HostName: 'device-b', IPAddress: '192.0.2.11', MACAddress: '02:00:00:00:00:0B', Active: '0' },
];

function harness() {
    const adapter = Object.create(Adapter.prototype);
    const fb = {
        GETPATH: true,
        /** @type {Array<Record<string, string>> | null} */
        deviceList: null,
        downloads: 0,
        fail: false,
        async getDeviceList() {
            this.downloads++;
            // let the other messages arrive while the download is running
            await new Promise(resolve => setImmediate(resolve));
            if (this.fail) {
                throw new Error('timeout of 10000ms exceeded');
            }
            this.deviceList = hostList;
            return true;
        },
    };
    Object.assign(adapter, {
        Fb: fb,
        _CONFIG_DEVICE_LIST_MAX_AGE: 30000,
        _configDeviceListRequest: null,
        _configDeviceListTime: 0,
    });
    return { adapter, fb };
}

describe('Host list for the admin configuration', () => {
    it('downloads the host list only once for parallel config messages', async () => {
        const { adapter, fb } = harness();

        const results = await Promise.all(Array.from({ length: 9 }, () => adapter.getFbDevices(false, true)));

        assert.equal(fb.downloads, 1);
        for (const devices of results) {
            assert.equal(devices.length, 2);
            assert.equal(devices[0].mac, '02:00:00:00:00:0A');
        }
    });

    it('reuses a recent host list and reads it again when it is outdated', async () => {
        const { adapter, fb } = harness();

        await adapter.getFbDevices(false, true);
        await adapter.getFbDevices(false, true);
        assert.equal(fb.downloads, 1);

        adapter._configDeviceListTime = Date.now() - 31000;
        await adapter.getFbDevices(false, true);
        assert.equal(fb.downloads, 2);
    });

    it('rejects all waiting messages on failure and tries again with the next message', async () => {
        const { adapter, fb } = harness();
        fb.fail = true;

        const results = await Promise.allSettled([
            adapter.getFbDevices(false, true),
            adapter.getFbDevices(false, true),
        ]);
        assert.deepEqual(
            results.map(result => result.status),
            ['rejected', 'rejected'],
        );
        assert.equal(fb.downloads, 1);

        fb.fail = false;
        const devices = await adapter.getFbDevices(false, true);
        assert.equal(fb.downloads, 2);
        assert.equal(devices.length, 2);
    });
});
