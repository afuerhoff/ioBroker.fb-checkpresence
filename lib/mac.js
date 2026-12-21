'use strict';

/**
 * @param {unknown} hostAddresses comma-separated MAC addresses
 * @param {unknown} configuredAddress configured MAC address
 * @returns {boolean} whether the configured address is present exactly
 */
function matchesMacAddress(hostAddresses, configuredAddress) {
    if (typeof hostAddresses !== 'string' || typeof configuredAddress !== 'string') {
        return false;
    }

    const normalize = value => value.trim().replace(/[-:.]/g, '').toLowerCase();
    const address = normalize(configuredAddress);
    return address !== '' && hostAddresses.split(',').some(hostAddress => normalize(hostAddress) === address);
}

function normalizeMacAddress(value) {
    if (typeof value !== 'string') {
        return null;
    }
    const address = value.trim().replace(/[-:.]/g, '').toLowerCase();
    return /^[0-9a-f]{12}$/.test(address) ? address : null;
}

/**
 * Mask MAC addresses while retaining enough trailing bytes to distinguish known addresses.
 *
 * @param {unknown} value - One address or a comma-separated list
 * @param {string[]} [candidates] - Other known addresses to check for collisions
 * @returns {string} Masked address(es)
 */
function maskMacAddress(value, candidates = []) {
    if (typeof value !== 'string') {
        return 'not available';
    }

    const knownAddresses = [...candidates, value].flatMap(address =>
        typeof address === 'string' ? address.split(',').map(part => normalizeMacAddress(part)) : [],
    );
    return value
        .split(',')
        .map(part => {
            const address = normalizeMacAddress(part);
            if (!address) {
                return 'not available';
            }

            let visibleBytes = 3;
            while (
                visibleBytes < 6 &&
                knownAddresses.some(
                    candidate =>
                        candidate !== null &&
                        candidate !== address &&
                        candidate.slice(-visibleBytes * 2) === address.slice(-visibleBytes * 2),
                )
            ) {
                visibleBytes++;
            }

            const hiddenBytes = 6 - visibleBytes;
            const visible = address.slice(-visibleBytes * 2).match(/.{2}/g) || [];
            return [...Array(hiddenBytes).fill('**'), ...visible].join(':');
        })
        .join(', ');
}

module.exports = { maskMacAddress, matchesMacAddress };
