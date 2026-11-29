'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const path = require('node:path');

const filename = path.join(__dirname, '../main.js');
const localRequire = createRequire(filename);
const sandbox = {
    module: { exports: {} },
    require: name => (name === '@iobroker/adapter-core' ? { Adapter: class {} } : localRequire(name)),
};
vm.runInNewContext(`${fs.readFileSync(filename, 'utf8')}\nmodule.exports = FbCheckpresence;`, sandbox);
const Adapter = sandbox.module.exports;

describe('FRITZ!Box cleanup scheduling', () => {
    it('uses a daily timer for cleanup values above the setInterval limit', async () => {
        const adapter = Object.create(Adapter.prototype);
        let now = 1_000;
        let timerCallback = async () => {};
        let timerDelay;
        let resyncCount = 0;

        Object.assign(adapter, {
            config: { syncfbdevicesMaxDays: 90 },
            log: { info() {} },
            _cleanupTimer: null,
            _cleanupNextRun: null,
            _cleanupRunning: false,
            getCleanupNow: () => now,
            setInterval(callback, delay) {
                timerCallback = callback;
                timerDelay = delay;
                return 'cleanup-timer';
            },
            resyncFbObjects: async () => {
                resyncCount++;
            },
        });

        adapter.scheduleFbCleanup([{ HostName: 'router' }]);

        assert.ok(timerCallback);
        assert.equal(timerDelay, 24 * 60 * 60 * 1000);
        assert.equal(adapter._cleanupNextRun, 1_000 + 90 * 24 * 60 * 60 * 1000);

        await timerCallback();
        assert.equal(resyncCount, 0);

        now = adapter._cleanupNextRun;
        await timerCallback();
        assert.equal(resyncCount, 1);
        assert.equal(adapter._cleanupNextRun, now + 90 * 24 * 60 * 60 * 1000);
    });

    it('does not schedule cleanup for zero or invalid day values', () => {
        for (const value of [0, -1, null, 'invalid']) {
            const adapter = Object.create(Adapter.prototype);
            adapter.config = { syncfbdevicesMaxDays: value };
            adapter.setInterval = () => {
                throw new Error('setInterval must not be called');
            };
            adapter.scheduleFbCleanup([]);
        }
    });
});
