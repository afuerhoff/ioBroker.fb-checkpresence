'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const path = require('node:path');

// Load the real adapter methods without starting a controller or connecting to a FRITZ!Box.
// The credential storage is the real module of adapter-core, the FRITZ!Box connection is replaced.
const filename = path.join(__dirname, '../main.js');
const localRequire = createRequire(filename);
const Credentials = localRequire(
    path.join(path.dirname(localRequire.resolve('@iobroker/adapter-core')), 'credentials.js'),
);
/** @type {Array<{ host: string, uid: string, pwd: string }>} */
const logins = [];
const fbMock = {
    Fb: {
        /** @param {{ host: string, uid: string, pwd: string }} deviceInfo */
        async init(deviceInfo) {
            logins.push(deviceInfo);
            throw new Error('test: no FRITZ!Box');
        },
    },
};
const sandbox = {
    module: { exports: {} },
    require: name => {
        if (name === '@iobroker/adapter-core') {
            return { Adapter: class {}, Credentials };
        }
        return name === './lib/fb' ? fbMock : localRequire(name);
    },
};
vm.runInNewContext(`${fs.readFileSync(filename, 'utf8')}\nmodule.exports = FbCheckpresence;`, sandbox);
const Adapter = sandbox.module.exports;

const CRED = 'system.credentials.fritzbox';

/**
 * @param {Record<string, unknown>} values
 * @param {string} [type]
 */
function credentialObject(values, type = 'login') {
    return {
        type: 'config',
        common: { name: 'fritzbox' },
        native: { type, version: 1, encryptedFields: ['password'], ...values },
    };
}

/**
 * @param {Record<string, unknown>} config
 * @param {Record<string, any>} objects
 */
function harness(config, objects = {}) {
    const adapter = Object.create(Adapter.prototype);
    const events = new EventEmitter();
    const logs = [];
    const log = level => message => logs.push({ level, message });
    Object.assign(adapter, {
        namespace: 'fb-checkpresence.0',
        config: { ipaddress: '192.0.2.1', username: 'inst-user', password: 'inst-pass', familymembers: [], ...config },
        log: { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') },
        logs,
        restarts: 0,
        stops: 0,
        unsubscribeCredential: null,
        objects,
        on: events.on.bind(events),
        emit: events.emit.bind(events),
        removeListener: events.removeListener.bind(events),
        getForeignObjectAsync: async id => (objects[id] ? JSON.parse(JSON.stringify(objects[id])) : null),
        subscribeForeignObjectsAsync: async () => {},
        unsubscribeForeignObjectsAsync: async () => {},
        decrypt: value => (value.startsWith('enc:') ? value.slice(4) : value),
        restart() {
            this.restarts++;
        },
        async stopAdapter() {
            this.stops++;
        },
    });
    return adapter;
}

describe('Credential storage of the admin', () => {
    beforeEach(() => {
        logins.length = 0;
    });

    it('logs in with user and password of the instance without a credential', async () => {
        const adapter = harness({ credentialId: '' });
        await adapter.onReady();
        assert.deepEqual(
            logins.map(l => [l.uid, l.pwd]),
            [['inst-user', 'inst-pass']],
        );
    });

    it('logs in with login and password of the credential', async () => {
        const adapter = harness(
            { credentialId: CRED },
            { [CRED]: credentialObject({ login: 'cred-user', password: 'enc:cred-pass' }) },
        );
        await adapter.onReady();
        assert.deepEqual(
            logins.map(l => [l.uid, l.pwd]),
            [['cred-user', 'cred-pass']],
        );
        assert.ok(!adapter.logs.some(l => l.message.includes('cred-pass')), 'the password must not be logged');
    });

    it('restarts when the credential is changed or deleted', async () => {
        const objects = { [CRED]: credentialObject({ login: 'cred-user', password: 'enc:cred-pass' }) };
        const adapter = harness({ credentialId: CRED }, objects);
        await adapter.onReady();

        adapter.emit('objectChange', CRED, credentialObject({ login: 'cred-user', password: 'enc:new' }));
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(adapter.restarts, 1);

        adapter.emit('objectChange', CRED, null);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(adapter.restarts, 2);
        assert.ok(adapter.logs.some(l => l.message === `The credential "${CRED}" was deleted - restarting`));

        await adapter.onUnload(() => {});
        assert.equal(adapter.unsubscribeCredential, null);
    });

    it('does not log in with the instance fields when the credential does not exist', async () => {
        const adapter = harness({ credentialId: CRED });
        await adapter.onReady();
        assert.deepEqual(logins, []);
        assert.equal(adapter.stops, 1);
        const warning = adapter.logs.find(
            l => l.level === 'warn' && l.message.includes(`Cannot read the credential "${CRED}": `),
        );
        assert.ok(warning, JSON.stringify(adapter.logs));
        assert.ok(!warning.message.includes('..'), 'no double dot');
    });

    it('does not log in when the credential has no login and password', async () => {
        const adapter = harness({ credentialId: CRED }, { [CRED]: credentialObject({ key: 'enc:abc' }, 'key') });
        await adapter.onReady();
        assert.deepEqual(logins, []);
        assert.equal(adapter.stops, 1);
        assert.ok(adapter.logs.some(l => l.message.includes('has no login and password')));
    });
});
