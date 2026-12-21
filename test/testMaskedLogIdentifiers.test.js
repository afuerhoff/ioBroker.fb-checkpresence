'use strict';

const assert = require('node:assert/strict');
const { maskIpAddress } = require('../lib/ip');
const { maskMacAddress } = require('../lib/mac');
const { Fb } = require('../lib/fb');

describe('Masked log identifiers', () => {
    it('keeps the last two IPv4 octets visible by default', () => {
        assert.equal(maskIpAddress('192.168.1.25'), '*.*.1.25');
    });

    it('reveals enough IPv4 octets to distinguish known addresses', () => {
        const addresses = ['192.168.1.25', '10.2.1.25'];
        assert.equal(maskIpAddress(addresses[0], addresses), '*.168.1.25');
        assert.equal(maskIpAddress(addresses[1], addresses), '*.2.1.25');
    });

    it('supports IPv6 addresses and expands the visible suffix on collision', () => {
        assert.equal(maskIpAddress('2001:db8:1:2:3:4:5:6'), '*:*:*:*:3:4:5:6');

        const addresses = ['2001:db8:1:2:3:4:5:6', '2001:abcd:1:2:3:4:5:6'];
        assert.equal(maskIpAddress(addresses[0], addresses), '*:db8:1:2:3:4:5:6');
        assert.equal(maskIpAddress(addresses[1], addresses), '*:abcd:1:2:3:4:5:6');
    });

    it('keeps the last three MAC bytes visible by default', () => {
        assert.equal(maskMacAddress('AA:BB:CC:11:22:33'), '**:**:**:11:22:33');
    });

    it('reveals enough MAC bytes to distinguish known addresses', () => {
        const addresses = ['AA:BB:CC:11:22:33', 'DD:EE:FF:11:22:33'];
        assert.equal(maskMacAddress(addresses[0], addresses), '**:**:cc:11:22:33');
        assert.equal(maskMacAddress(addresses[1], addresses), '**:**:ff:11:22:33');
    });

    it('masks the configured FRITZ!Box IP in error messages without matching longer addresses', () => {
        const adapter = {
            config: { hostListTimeout: 20, qrcodecolor: '#000000' },
            log: { debug() {}, info() {}, warn() {} },
        };
        const fritzbox = new Fb({ host: '192.168.1.25', uid: 'user', pwd: 'password' }, false, adapter);

        assert.equal(
            fritzbox.getSafeErrorMessage(new Error('connect failed at 192.168.1.25:49000')),
            'connect failed at *.*.1.25:49000',
        );
    });
});
