'use strict';

const { isIP } = require('node:net');

/**
 * Check whether a configured IP matches one of a host's IP addresses.
 *
 * @param {unknown} hostAddresses - One IP address or a comma-separated list
 * @param {unknown} configuredAddress - The configured IP address
 * @returns {boolean} Whether the configured address is present
 */
function matchesIpAddress(hostAddresses, configuredAddress) {
    if (typeof hostAddresses !== 'string' || typeof configuredAddress !== 'string') {
        return false;
    }

    const address = configuredAddress.trim();
    return address !== '' && hostAddresses.split(',').some(hostAddress => hostAddress.trim() === address);
}

function normalizeIpAddress(value) {
    if (typeof value !== 'string') {
        return null;
    }

    let address = value.trim().split('%')[0];
    const family = isIP(address);
    if (family === 4) {
        return { family, parts: address.split('.') };
    }
    if (family !== 6) {
        return null;
    }

    if (address.includes('.')) {
        const lastColon = address.lastIndexOf(':');
        const octets = address
            .slice(lastColon + 1)
            .split('.')
            .map(Number);
        const upper = ((octets[0] << 8) | octets[1]).toString(16);
        const lower = ((octets[2] << 8) | octets[3]).toString(16);
        address = `${address.slice(0, lastColon + 1)}${upper}:${lower}`;
    }

    const halves = address.toLowerCase().split('::');
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const zeroCount = 8 - left.length - right.length;
    const groups = halves.length === 2 ? [...left, ...Array(zeroCount).fill('0'), ...right] : left;
    if (groups.length !== 8 || zeroCount < 0) {
        return null;
    }
    return { family, parts: groups.map(group => Number.parseInt(group, 16).toString(16)) };
}

function splitAddresses(values) {
    return values.flatMap(value => (typeof value === 'string' ? value.split(',').map(part => part.trim()) : []));
}

function maskSingleIpAddress(address, candidates) {
    const normalized = normalizeIpAddress(address);
    if (!normalized) {
        return 'not available';
    }

    const normalizedCandidates = candidates
        .map(normalizeIpAddress)
        .filter(candidate => candidate && candidate.family === normalized.family);
    const minimumVisibleParts = normalized.family === 4 ? 2 : 4;
    let visibleParts = minimumVisibleParts;

    while (
        visibleParts < normalized.parts.length &&
        normalizedCandidates.some(
            candidate =>
                candidate.parts.join(':') !== normalized.parts.join(':') &&
                candidate.parts.slice(-visibleParts).join(':') === normalized.parts.slice(-visibleParts).join(':'),
        )
    ) {
        visibleParts++;
    }

    const hiddenParts = normalized.parts.length - visibleParts;
    const separator = normalized.family === 4 ? '.' : ':';
    return [...Array(hiddenParts).fill('*'), ...normalized.parts.slice(-visibleParts)].join(separator);
}

/**
 * Mask IP addresses while retaining enough trailing parts to distinguish known addresses.
 *
 * @param {unknown} value - One address or a comma-separated list
 * @param {string[]} [candidates] - Other known addresses to check for collisions
 * @returns {string} Masked address(es)
 */
function maskIpAddress(value, candidates = []) {
    if (typeof value !== 'string') {
        return 'not available';
    }
    const knownAddresses = splitAddresses([...candidates, value]);
    return splitAddresses([value])
        .map(address => maskSingleIpAddress(address, knownAddresses))
        .join(', ');
}

module.exports = { maskIpAddress, matchesIpAddress };
