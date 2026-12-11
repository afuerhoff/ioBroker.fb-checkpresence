'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const path = require('node:path');

/**
 * Minimal stand-in for the adapter base class of js-controller 8.0.0.
 * There, sendTo() with a callback is implemented via this.sendToAsync()
 * (@iobroker/js-controller-adapter 8.0.0, build/cjs/lib/adapter/adapter.js:4901):
 *   this.sendToAsync(instanceName, command, message, options).then(reply => cb(reply), err => cb(err));
 * A subclass method named sendToAsync that calls this.sendTo() therefore recurses endlessly.
 */
class ControllerV8Adapter {
    /** @type {{instanceName: string, command: string, message: any}[]} */
    sent = [];
    /** @type {(command: string, message: any) => any} */
    reply = () => null;

    sendTo(instanceName, command, message, callback) {
        if (typeof callback === 'function') {
            this.sendToAsync(instanceName, command, message).then(
                reply => callback(reply),
                err => callback(err),
            );
        }
    }

    sendToAsync(instanceName, command, message) {
        this.sent.push({ instanceName, command, message });
        return Promise.resolve(this.reply(command, message));
    }
}

/**
 * @param {string} file
 * @param {string} exportExpr
 * @param {Function} Base
 * @returns {any}
 */
function loadWithBase(file, exportExpr, Base) {
    const filename = path.join(__dirname, '..', file);
    const localRequire = createRequire(filename);
    const sandbox = {
        module: { exports: {} },
        require: name => (name === '@iobroker/adapter-core' ? { Adapter: Base } : localRequire(name)),
        console,
    };
    vm.runInNewContext(`${fs.readFileSync(filename, 'utf8')}\nmodule.exports = ${exportExpr};`, sandbox, { filename });
    return sandbox.module.exports;
}

const FbCheckpresence = loadWithBase('main.js', 'FbCheckpresence', ControllerV8Adapter);
/** @type {(that: any, cfg: any, group: string, member: string, historyAlive: boolean) => Promise<boolean>} */
const enableHistory = loadWithBase('lib/objects.js', '_enableHistory', ControllerV8Adapter);

function makeAdapter(reply) {
    const adapter = Object.create(FbCheckpresence.prototype);
    Object.assign(adapter, {
        namespace: 'fb-checkpresence.0',
        config: { history: 'history.0', compatibility: false },
        log: { debug() {}, info() {}, warn() {}, error() {} },
        sent: [],
        reply,
    });
    return adapter;
}

describe('history messages with js-controller 8 sendTo semantics', () => {
    it('does not override the adapter method sendToAsync', () => {
        assert.equal(Object.prototype.hasOwnProperty.call(FbCheckpresence.prototype, 'sendToAsync'), false);
    });

    it('getHistoryData returns the reply of the history instance', async () => {
        const entries = [{ ts: 1, val: true }];
        const adapter = makeAdapter(() => ({ result: entries }));
        const res = await adapter.getHistoryData('history.0', 'fb-checkpresence.0.x.presence', 0, 1, 5000);
        assert.deepEqual(res.result, entries);
        assert.equal(adapter.sent.length, 1);
        assert.equal(adapter.sent[0].command, 'getHistory');
    });

    it('getHistoryTable queries twice and returns the second reply', async () => {
        let call = 0;
        const adapter = makeAdapter(() => {
            call++;
            return { result: call === 1 ? [{ val: true }, { val: false }] : [{ val: 1 }, { val: 2 }, { val: 3 }] };
        });
        const res = await adapter.getHistoryTable(adapter, 'Max', 'familyMembers.Max.presence', 0, 1);
        assert.equal(res.result.length, 3);
        assert.equal(adapter.sent.length, 2);
        assert.equal(adapter.sent[1].message.options.count, 3);
        assert.equal(adapter.sent[1].message.id, 'fb-checkpresence.0.familyMembers.Max.presence');
    });

    for (const [name, reply] of [
        ['null', null],
        ['an error object', { error: 'not found' }],
        ['a reply without result array', { result: null }],
    ]) {
        it(`getHistoryTable rejects with an Error when the reply is ${name}`, async () => {
            const adapter = makeAdapter(() => reply);
            // Errors come from the vm context, so check name/message instead of instanceof.
            await assert.rejects(
                adapter.getHistoryTable(adapter, 'Max', 'familyMembers.Max.presence', 0, 1),
                /** @param {any} err */
                err => err.name === 'Error' && typeof err.message === 'string' && err.message.length > 0,
            );
        });
    }

    it('_enableHistory (lib/objects.js) enables history via the history instance', async () => {
        const adapter = makeAdapter((command, message) =>
            command === 'getEnabledDPs' ? {} : { success: true, id: message.id },
        );
        const res = await enableHistory(adapter, adapter.config, '', 'Max', true);
        assert.equal(res, true);
        assert.deepEqual(
            adapter.sent.map(m => m.command),
            ['getEnabledDPs', 'enableHistory'],
        );
        assert.equal(adapter.sent[1].message.id, 'fb-checkpresence.0.familyMembers.Max.presence');
    });
});
