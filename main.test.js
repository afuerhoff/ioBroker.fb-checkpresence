'use strict';

/**
 * This is a dummy TypeScript test file using chai and mocha
 *
 * It's automatically excluded from npm and its build output is excluded from both git and npm.
 * It is advised to test all your modules with accompanying *.test.js-files
 */

// tslint:disable:no-unused-expression

const { expect } = require('chai');
// import { functionToTest } from "./moduleToTest";

describe('module to test => function to test', () => {
    // initializing logic
    const expected = 5;

    it(`should return ${expected}`, () => {
        const result = 5;
        // assign result a value from functionToTest
        expect(result).to.equal(expected);
        // or using the should() syntax
        //result.should.equal(expected);
    });
    // ... more tests => it

});

// ... more test suites => describe

// Regression for #453: with js-controller 8, failed sendTo replies arrive as
// { error: ... } instead of null. getHistoryTable used to dereference
// result.result.length on that shape, throwing inside the sendTo callback
// (unhandled rejection -> controller retry loop -> stack overflow -> exit 6).
describe('getHistoryTable reply handling (#453)', () => {
    const Module = require('node:module');

    function loadAdapterClass() {
        const originalLoad = Module._load;
        class FakeAdapter {
            constructor() {
                this._listeners = {};
            }
            on(event, cb) {
                this._listeners[event] = cb;
            }
        }
        Module._load = function (request, parent, isMain) {
            if (request === '@iobroker/adapter-core') {
                return { Adapter: FakeAdapter };
            }
            if (request.startsWith('./lib/') || request.startsWith('../lib/')) {
                return request.includes('matchesIpAddress')
                    ? { matchesIpAddress: () => false }
                    : request.includes('matchesMacAddress')
                      ? { matchesMacAddress: () => false }
                      : {};
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[require.resolve('./main.js')];
            const mod = require('./main.js');
            // main.js exports a factory: (options) => new FbCheckpresence(options)
            const instance = typeof mod === 'function' ? mod({}) : mod;
            return instance.constructor;
        } finally {
            Module._load = originalLoad;
        }
    }

    function fakeThis(replies) {
        let call = 0;
        return {
            namespace: 'fb-checkpresence.0',
            config: { history: 'history.0' },
            log: { debug() {}, warn() {}, error() {}, info() {} },
            sendTo(_adapter, _cmd, _options, cb) {
                cb(replies[Math.min(call++, replies.length - 1)]);
            },
        };
    }

    it('rejects (does not crash) on an error-shaped reply after js-controller 8', async () => {
        const AdapterClass = loadAdapterClass();
        const proto = AdapterClass.prototype ?? AdapterClass;
        const getHistoryTable = proto.getHistoryTable;
        expect(getHistoryTable, 'getHistoryTable must be reachable').to.be.a('function');

        const self = fakeThis([{ error: 'history adapter not running' }]);
        let caught = null;
        try {
            await getHistoryTable.call(self, self, 'mum', 'familyMembers.mum.presence', 0, 1);
        } catch (error) {
            caught = error;
        }
        expect(caught).to.be.an.instanceOf(Error);
        expect(caught.message).to.contain('can not read history from mum');
        expect(caught.message).to.contain('history adapter not running');
    });

    it('rejects on a null reply instead of dereferencing result.error', async () => {
        const AdapterClass = loadAdapterClass();
        const getHistoryTable = (AdapterClass.prototype ?? AdapterClass).getHistoryTable;
        const self = fakeThis([null]);
        let caught = null;
        try {
            await getHistoryTable.call(self, self, 'mum', 'familyMembers.mum.presence', 0, 1);
        } catch (error) {
            caught = error;
        }
        expect(caught).to.be.an.instanceOf(Error);
        expect(caught.message).to.contain('no response from history adapter');
    });

    it('resolves with the second reply when both replies are well-formed', async () => {
        const AdapterClass = loadAdapterClass();
        const getHistoryTable = (AdapterClass.prototype ?? AdapterClass).getHistoryTable;
        const rows = [{ ts: 1, val: true }];
        const self = fakeThis([{ result: rows }, { result: rows }]);
        const resolved = await getHistoryTable.call(self, self, 'mum', 'familyMembers.mum.presence', 0, 1);
        expect(resolved.result).to.deep.equal(rows);
    });
});

// ... more test suites => describe
