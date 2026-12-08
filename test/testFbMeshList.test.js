'use strict';

const assert = require('node:assert/strict');
const axios = require('axios');
const { Fb } = require('../lib/fb');

describe('FRITZ!Box mesh list', () => {
    const originalAdapter = axios.defaults.adapter;
    /** @type {Array<'timeout' | 'cancel' | 'ok'>} */
    let responses;
    let requestCount;
    let logs;
    let fb;

    const meshData = { nodes: [{ uid: 'n-1' }] };

    // simulates the http layer of axios: each request consumes the next planned response
    const fakeAdapter = async config => {
        requestCount++;
        const next = responses.shift();
        if (next === 'timeout') {
            throw new axios.AxiosError(`timeout of ${config.timeout}ms exceeded`, 'ECONNABORTED', config);
        }
        if (next === 'cancel') {
            throw new axios.CanceledError(undefined, undefined, config);
        }
        return { data: meshData, status: 200, statusText: 'OK', headers: {}, config };
    };

    const warnings = () => logs.filter(entry => entry.level === 'warn');
    const infos = () => logs.filter(entry => entry.level === 'info');

    before(() => {
        axios.defaults.adapter = fakeAdapter;
    });

    after(() => {
        axios.defaults.adapter = originalAdapter;
    });

    beforeEach(() => {
        responses = [];
        requestCount = 0;
        logs = [];
        const adapter = {
            log: {
                debug: message => logs.push({ level: 'debug', message }),
                info: message => logs.push({ level: 'info', message }),
                warn: message => logs.push({ level: 'warn', message }),
            },
            config: { qrcodecolor: '#000000' },
        };
        fb = new Fb({ host: 'fritz.box', uid: '', pwd: '' }, false, adapter);
        fb.soapAction = async () => ({ 'NewX_AVM-DE_MeshListPath': '/meshlist.lua?sid=test' });
    });

    it('retries once after a timeout and sets the mesh list without warning', async () => {
        responses = ['timeout', 'ok'];

        assert.equal(await fb.getMeshList(), true);
        assert.equal(requestCount, 2);
        assert.deepEqual(fb.meshList, meshData.nodes);
        assert.equal(fb._meshListFailures, 0);
        assert.equal(warnings().length, 0);
    });

    it('warns exactly once after three consecutive failures and keeps the old mesh list', async () => {
        const oldMeshList = [{ uid: 'old' }];
        fb.meshList = oldMeshList;
        responses = Array(8).fill('timeout');

        for (let i = 0; i < 4; i++) {
            assert.equal(await fb.getMeshList(), false);
        }

        assert.equal(requestCount, 8);
        assert.equal(fb._meshListFailures, 4);
        assert.equal(warnings().length, 1);
        assert.match(warnings()[0].message, /consecutive failures: 3/);
        assert.equal(fb.meshList, oldMeshList);
    });

    it('logs "available again" once and resets the counter after a success', async () => {
        responses = [...Array(6).fill('timeout'), 'ok', 'ok'];

        for (let i = 0; i < 3; i++) {
            await fb.getMeshList();
        }
        assert.equal(await fb.getMeshList(), true);
        assert.equal(await fb.getMeshList(), true);

        assert.equal(fb._meshListFailures, 0);
        assert.equal(warnings().length, 1);
        assert.equal(infos().length, 1);
        assert.match(infos()[0].message, /mesh list available again/);
    });

    it('does not log "available again" after failures below the warning threshold', async () => {
        responses = ['timeout', 'timeout', 'ok'];

        assert.equal(await fb.getMeshList(), false);
        assert.equal(await fb.getMeshList(), true);

        assert.equal(fb._meshListFailures, 0);
        assert.equal(warnings().length, 0);
        assert.equal(infos().length, 0);
    });

    it('does not retry a canceled request', async () => {
        responses = ['cancel', 'ok'];

        await assert.rejects(fb.getMeshList(), { name: 'getMeshList' });
        assert.equal(requestCount, 1);
        assert.equal(fb._meshListFailures, 0);
    });
});
