'use strict';

const assert = require('node:assert/strict');
const axios = require('axios');
const { Fb } = require('../lib/fb');

describe('FRITZ!Box host list timeout', () => {
    const originalAdapter = axios.defaults.adapter;
    /** @type {Array<number | undefined>} */
    let requestTimeouts;
    /** @type {string[]} */
    let warnings;

    before(() => {
        axios.defaults.adapter = async config => {
            requestTimeouts.push(config.timeout);
            return {
                data: '<List><Item><HostName>device</HostName></Item></List>',
                status: 200,
                statusText: 'OK',
                headers: {},
                config,
            };
        };
    });

    after(() => {
        axios.defaults.adapter = originalAdapter;
    });

    beforeEach(() => {
        requestTimeouts = [];
        warnings = [];
    });

    function createFb(hostListTimeout) {
        const adapter = {
            log: {
                debug() {},
                info() {},
                warn: message => warnings.push(message),
            },
            config: { qrcodecolor: '#000000', hostListTimeout },
        };
        const fb = new Fb({ host: 'fritz.box', uid: '', pwd: '' }, false, adapter);
        fb.soapAction = async () => ({ 'NewX_AVM-DE_HostListPath': '/hosts.xml' });
        return fb;
    }

    it('uses the 20-second default for existing configurations without the setting', async () => {
        const fb = createFb(undefined);

        assert.equal(await fb.getDeviceList(), true);
        assert.deepEqual(requestTimeouts, [20000]);
        assert.equal(fb.timeout, 16000);
        assert.deepEqual(warnings, []);
    });

    it('uses the configured timeout in seconds for the host list download', async () => {
        const fb = createFb(45);

        assert.equal(await fb.getDeviceList(), true);
        assert.deepEqual(requestTimeouts, [45000]);
        assert.deepEqual(warnings, []);
    });

    it('warns and uses the default when the configured timeout is outside the supported range', async () => {
        const fb = createFb(0);

        assert.equal(await fb.getDeviceList(), true);
        assert.deepEqual(requestTimeouts, [20000]);
        assert.match(warnings[0], /Invalid host list timeout/);
    });
});
