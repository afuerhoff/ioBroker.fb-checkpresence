'use strict';
/*
 * Created with @iobroker/create-adapter vunknown
 */

// The adapter-core module gives you access to the core ioBroker functions
const utils = require('@iobroker/adapter-core');

// load your modules here, e.g.:
//const dateFormat = require('dateformat');

// own libraries
const fb = require('./lib/fb');
const filteredPresence = require('./lib/filteredPresence');
const obj = require('./lib/objects');
const { maskIpAddress, matchesIpAddress } = require('./lib/ip');
const { maskMacAddress, matchesMacAddress } = require('./lib/mac');
const dateFormat = require('./lib/dateformat/dateformat');

const CLEANUP_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

function configuredStatus(value) {
    return value !== null && value !== undefined && (typeof value !== 'string' || value.trim() !== '')
        ? 'configured'
        : 'not configured';
}

class Warn extends Error {
    constructor(message) {
        super(message);
        this.name = 'Warning';
        this.toString = function () {
            return `${this.name}: ${this.message}`;
        };
    }
}

class FbCheckpresence extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - adapter options
     */
    constructor(options) {
        super({
            ...options,
            name: 'fb-checkpresence',
        });

        //events
        this.on('ready', this.onReady.bind(this));
        //this.on('objectChange', this.onObjectChange);
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', obj => {
            void this.onMessage(obj);
        });
        this.on('unload', this.onUnload.bind(this));

        //constants
        this.urn = 'urn:dslforum-org:service:';
        this.HTML =
            '<table class="mdui-table"><thead><tr><th>Name</th><th>Status</th><th>Kommt</th><th>Geht</th></tr></thead><tbody>';
        this.HTML_HISTORY = '<table class="mdui-table"><thead><tr><th>Status</th><th>Date</th></tr></thead><tbody>';
        this.HTML_END = '</body></table>';
        this.HTML_GUEST =
            '<table class="mdui-table"><thead><tr><th>Hostname</th><th>IPAddress</th><th>MACAddress</th></tr></thead><tbody>';
        this.HTML_FB =
            '<table class="mdui-table"><thead><tr><th>Hostname</th><th>IPAddress</th><th>MACAddress</th><th>Active</th><th>Type</th></tr></thead><tbody>';

        this.FORBIDDEN_CHARS = /[\][.*,;'"`<>\\?\s]+/g;

        this.errorCntMax = 10;

        this.allDevices = [];
        this.allDevicesOnlyActive = undefined;
        this.adapterStates = [];
        this.memberStates = [];
        /** @type {ioBroker.State | { val: boolean } | null | undefined} */
        this.historyAlive = { val: false };
        this.hosts = null;
        this.jsonTab = [];
        this.htmlTab = this.HTML;
        /** @type {boolean} */
        this.enabled = true;
        this.errorCnt = 0;
        this.Fb = null;
        /** @type {(() => Promise<void>) | null} stops watching the credential of config.credentialId */
        this.unsubscribeCredential = null;
        this.tout = null;
        this.suppressMesg = false;
        this.suppressMesgEmptyHostname = false;
        this.suppressArr = [];
        this.duplicateActiveHostWarnings = new Map();
        this.triggerActive = false;
        this._cleanupTimer = null;
        this._cleanupNextRun = null;
        this._cleanupRunning = false;
        this._CONFIG_DEVICE_LIST_MAX_AGE = 30000;
        this._configDeviceListRequest = null;
        this._configDeviceListTime = 0;
    }

    /**
     * @param {Error | string | unknown} error - error object or message
     * @param {string} title - error name
     */
    errorHandler(error, title) {
        //if(adapter === null) adapter = this;
        const errorName = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
        const errorMessage =
            error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
        if (!this.enabled && /cancel|abort/i.test(`${errorName} ${errorMessage}`)) {
            this.log.debug(`${title.trimEnd()} operation cancelled during adapter shutdown`);
            return;
        }
        if (typeof error === 'string') {
            if (error === undefined) {
                this.log.warn(`${title} error unknown`);
            } else {
                this.log.warn(`${title}: ${error}`);
            }
        } else if (typeof error === 'object') {
            if (error === null) {
                this.log.warn(`${title} error unknown`);
            } else if (error instanceof TypeError) {
                if (error.name === undefined || error.message === undefined) {
                    this.log.warn(title); // + ' ' + JSON.stringify(error));
                } else {
                    this.log.warn(`${title} ${error.name}: ${error.message}`);
                }
            } else if (error instanceof Error) {
                if (error.message == 'NoSuchEntryInArray' && this.suppressMesg == false) {
                    this.log.warn(
                        `${title} ${error.name}: ${
                            error.message
                        } -> please check entry (mac, ip, hostname) in configuration! It is not listed in the Fritzbox device list`,
                    );
                    this.suppressMesg = true;
                }
                if (error.message.includes('EHOSTUNREACH')) {
                    this.log.warn(
                        `${title} ${error.name}: ${
                            error.message
                        } -> please check fritzbox connection! Ip-address in configuration correct?`,
                    );
                }
                if (error.message != 'NoSuchEntryInArray' && !error.message.includes('EHOSTUNREACH')) {
                    if (error.name === undefined || error.message === undefined) {
                        this.log.warn(title); // + ' ' + JSON.stringify(error));
                    } else {
                        this.log.warn(`${title} ${error.name}: ${error.message}`);
                    }
                }
            } else {
                const name = 'name' in error ? String(error.name) : 'Error';
                const message = 'message' in error ? String(error.message) : String(error);
                this.log.warn(`${title} ${name}: ${message}`);
            }
        }
    }

    /**
     * @param {number} milliseconds - delay in milli seconds
     */
    _sleep(milliseconds) {
        return new Promise(resolve => this.setTimeout(resolve, milliseconds, undefined));
    }

    getCleanupNow() {
        return Date.now();
    }

    scheduleFbCleanup(items) {
        const maxDays = Number(this.config.syncfbdevicesMaxDays);
        if (!Number.isFinite(maxDays) || maxDays <= 0) {
            return;
        }

        const duration = maxDays * 24 * 60 * 60 * 1000;
        this._cleanupNextRun = this.getCleanupNow() + duration;
        this._cleanupTimer = this.setInterval(async () => {
            if (this._cleanupRunning || this._cleanupNextRun === null || this.getCleanupNow() < this._cleanupNextRun) {
                return;
            }

            this._cleanupRunning = true;
            try {
                await this.resyncFbObjects(items);
            } finally {
                this._cleanupRunning = false;
                this._cleanupNextRun = this.getCleanupNow() + duration;
            }
        }, CLEANUP_CHECK_INTERVAL_MS);
        this.log.info(`fb-device cleanup check scheduled daily (inactive devices removed after ${maxDays} days)`);
    }

    createHTMLTableRow(dataArray) {
        return `<tr>${dataArray.map(data => `<td>${data}</td>`).join('')}</tr>`;
    }

    getAdapterState(id) {
        try {
            const ind = this.adapterStates.findIndex(x => x.id == id);
            if (ind != -1) {
                return true;
            }
            return false;
        } catch (error) {
            this.errorHandler(error, 'getAdapterState: ');
        }
    }

    /**
     * @param {{ HostName: string }[]} items - fb-device objects of the adapter
     */
    async resyncFbObjects(items) {
        try {
            // Get all fb-device objects of this adapter
            if (items) {
                const devices = await this.getDevicesAsync();
                for (const id in devices) {
                    if (devices[id] != undefined && devices[id].common != undefined) {
                        const dName = devices[id].common.name;
                        if (typeof dName !== 'string') {
                            continue;
                        }
                        const shortName = dName.replace('fb-devices.', '');
                        let found = false;
                        if (dName.includes('fb-devices.')) {
                            for (let i = 0; i < items.length; i++) {
                                let hostName = items[i]['HostName'];
                                hostName = hostName.replace(this.FORBIDDEN_CHARS, '-');
                                if (shortName == hostName) {
                                    found = true;
                                    break;
                                }
                            }
                            if (found == false && !dName.includes('whitelist')) {
                                const states = await this.getStatesAsync(`${dName}.*`);
                                for (const idS in states) {
                                    await this.delObjectAsync(idS);
                                    await this.delStateAsync(idS);
                                }
                                const ch = await this.getChannelsOfAsync();
                                for (const c in ch) {
                                    if (ch[c]._id.includes(`${dName}.`)) {
                                        await this.delObjectAsync(ch[c]._id);
                                    }
                                }
                                await this.delObjectAsync(devices[id]._id);
                                this.log.info('Obsolete fb-device object successfully deleted');
                            }
                        }
                    }
                }
                if (this.config.syncfbdevices === true) {
                    const adapterObj = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
                    if (adapterObj) {
                        adapterObj.native.syncfbdevices = false;
                        this.config.syncfbdevices = false;
                        await this.setForeignObjectAsync(`system.adapter.${this.namespace}`, adapterObj);
                        //this.log.info('fb-devices synchronized successfully');
                    } else {
                        this.log.info('resyncFbObjects: could not clear the resync checkbox! ');
                    }
                }
                this.log.info('fb-devices successfully synchronized!');
            }
        } catch (error) {
            this.errorHandler(error, 'resyncFbObjects: ');
        }
    }

    async checkDevices() {
        try {
            if (this && this.Fb && (this.config.fbdevices === true || this.config.guestinfo === true)) {
                await this.Fb.getDeviceList();
                if (this.Fb && this.Fb.deviceList) {
                    await this.getAllFbObjects();
                    if (this.hosts) {
                        if (this.config.fbdevices === true) {
                            await this.ensureFbDeviceObjects();
                            const selectedHosts = this.hosts.filter(host => this.isFbDeviceSelected(host.mac));
                            await obj.createFbDeviceObjects(
                                this,
                                this.adapterStates,
                                selectedHosts,
                                this.enabled,
                                true,
                            );
                            await this.setDeviceStates();
                        }
                        //this.log.warn('devicelist2: ' + JSON.stringify(this.hosts));
                        if (this.config.enableWl == true) {
                            await this.getWlBlInfo();
                        }
                        await this.getDeviceInfo();
                        if (
                            this.Fb.GETMESHPATH != null &&
                            this.Fb.GETMESHPATH == true &&
                            this.config.meshinfo == true
                        ) {
                            if (!(await this.Fb.getMeshList())) {
                                return; // failure already logged by getMeshList
                            }
                        }
                        if (this.Fb.meshList && this.config.meshinfo == true) {
                            await this.getMeshInfo();
                        }
                    }
                }
            }
        } catch (error) {
            this.errorHandler(error, 'checkDevices: ');
        }
    }

    async ensureFbDeviceObjects() {
        const objectIds = [
            'fb-devices',
            'fb-devices.count',
            'fb-devices.active',
            'fb-devices.inactive',
            'fb-devices.json',
            'fb-devices.mesh',
            'fb-devices.jsonActive',
            'fb-devices.jsonInactive',
            'fb-devices.html',
            'fb-devices.jsonActiveVPN',
        ];
        if (this.config.compatibility === true) {
            objectIds.push('devices', 'activeDevices');
        }

        const objects = await Promise.all(objectIds.map(id => this.getObjectAsync(id)));
        if (objects.some(object => object == null)) {
            await obj.createGlobalObjects(
                this,
                this.adapterStates,
                this.HTML + this.HTML_END,
                this.HTML_GUEST + this.HTML_END,
                this.enabled,
                true,
            );
        }
    }

    async connCheck() {
        try {
            if (this && this.Fb && (await this.Fb.connectionCheck())) {
                await this.setStateChangedAsync('info.connection', { val: true, ack: true });
            } else {
                await this.setStateChangedAsync('info.connection', { val: false, ack: true });
            }
            await this.setStateChangedAsync('info.lastUpdate', { val: new Date().toString(), ack: true });
        } catch (error) {
            this.errorHandler(error, 'connCheck: ');
        }
    }

    /**
     * @param {number} cnt1 - loop counter family members
     * @param {number} cnt2 - loop counter fb-devices
     * @param {number} int1 - max count family members
     * @param {number} int2 - max count fb-devices
     */
    async loop(cnt1, cnt2, int1, int2) {
        const fb = this.Fb;
        if (!fb) {
            this.errorHandler(
                new Error('Cannot start the polling loop before the Fritzbox connection is initialized'),
                'loop: ',
            );
            return;
        }
        while (this.enabled === true) {
            this.tout = this.setTimeout(() => {
                this.log.error('cycle error! Adapter restarted');
                this.startAdapter();
            }, 300000);
            let time = null;
            let work = null;
            try {
                await this._sleep(1000);
                cnt1++;
                cnt2++;
                work = process.hrtime();
                cnt1 < cnt2 && cnt1 >= int1 ? await this.connCheck() : cnt2 >= int2 ? await this.connCheck() : null;
                if (cnt1 >= int1) {
                    cnt1 = 0;
                    await this.checkPresence(false);
                    time = process.hrtime(work);
                    this.log.debug(`loop family ends after ${time} s`);
                }
                if (cnt2 >= int2) {
                    cnt2 = 0;
                    if (this.config.extip === true) {
                        await this.setStateChangedAsync('info.extIp', { val: await fb.getExtIp(), ack: true });
                        await this.setStateChangedAsync('info.extIpv6', { val: await fb.getExtIpv6(), ack: true });
                        await this.setStateChangedAsync('info.extIpv6Prf', {
                            val: await fb.getExtIpv6Prefix(),
                            ack: true,
                        });
                    }
                    if (this.config.guestinfo === true) {
                        await this.setStateChangedAsync('guest.wlan', { val: await fb.getGuestWlan(), ack: true });
                    }
                    if (this.config.qrcode === true) {
                        await this.setStateChangedAsync('guest.wlanQR', { val: await fb.getGuestQR(), ack: true });
                    }
                    if (fb.GETPATH === true) {
                        await this.checkDevices();
                    }
                    time = process.hrtime(work);
                    this.log.debug(`loop main ends after ${time} s`);
                }
            } catch (error) {
                this.errorHandler(error, 'loop: ');
            } finally {
                this.clearTimeout(this.tout);
                this.tout = null;
            }
        }
    }

    async setDeviceStates() {
        try {
            const fb = this.Fb;
            if (!fb || !fb.deviceList) {
                throw new Error('Cannot update device states: Fritzbox device list is unavailable');
            }
            const deviceList = fb.deviceList;
            if (this.config.compatibility == true) {
                await this.setStateChangedAsync('devices', { val: deviceList.length, ack: true });
            }
            await this.setStateChangedAsync('fb-devices.count', { val: deviceList.length, ack: true });
            let inActiveHosts = deviceList.filter(host => host.Active == '0');
            await this.setStateChangedAsync('fb-devices.inactive', { val: inActiveHosts.length, ack: true });
            inActiveHosts = null;
            let activeHosts = deviceList.filter(host => host.Active == '1');
            await this.setStateChangedAsync('fb-devices.active', { val: activeHosts.length, ack: true });
            if (this.config.compatibility == true) {
                await this.setStateChangedAsync('activeDevices', { val: activeHosts.length, ack: true });
            }
            activeHosts = null;
        } catch (error) {
            this.errorHandler(error, 'setDeviceStates: ');
        }
    }

    isFbDeviceSelected(mac) {
        const useDeviceList = this.config.useDeviceList === true || this.config.useDeviceList === 'true';
        if (!useDeviceList) {
            return true;
        }

        const selectedMacs = new Set(
            (Array.isArray(this.config.devicelist) ? this.config.devicelist : [])
                .filter(value => typeof value === 'string')
                .map(value => value.trim().toLowerCase())
                .filter(Boolean),
        );

        return String(mac || '')
            .split(',')
            .some(value => selectedMacs.has(value.trim().toLowerCase()));
    }

    warnDuplicateActiveMacs(items) {
        if (!Array.isArray(items)) {
            return;
        }
        if (!(this.duplicateActiveHostWarnings instanceof Map)) {
            this.duplicateActiveHostWarnings = new Map();
        }

        const activeHosts = new Map();
        for (const item of items) {
            const hostName = typeof item?.HostName === 'string' ? item.HostName.trim() : '';
            const mac = typeof item?.MACAddress === 'string' ? item.MACAddress.trim() : '';
            const active = item?.Active === '1' || item?.Active === 1 || item?.Active === true;
            if (!hostName || !mac || !active) {
                continue;
            }
            if (!activeHosts.has(hostName)) {
                activeHosts.set(hostName, []);
            }
            activeHosts.get(hostName).push(mac);
        }

        const currentWarnings = new Set();
        const allMacs = items.map(item => item?.MACAddress).filter(value => typeof value === 'string');
        for (const [hostName, macs] of activeHosts) {
            const normalizedMacs = new Map(macs.map(mac => [mac.replace(/[-:.]/g, '').toLowerCase(), mac]));
            const uniqueMacs = [...normalizedMacs.values()].sort((a, b) => a.localeCompare(b));
            if (uniqueMacs.length < 2) {
                continue;
            }
            const normalizedKey = [...normalizedMacs.keys()].sort((a, b) => a.localeCompare(b)).join(',');
            const key = `${hostName}\u0000${normalizedKey}`;
            currentWarnings.add(key);
            if (!this.duplicateActiveHostWarnings.has(key)) {
                const maskedMacs = uniqueMacs.map(mac => this.getMaskedMacAddress(mac, allMacs));
                this.log.info(
                    `Potential presence conflict: hostname has multiple active MAC addresses (${maskedMacs.join(', ')}). ` +
                        'This can be expected for devices with multiple network interfaces. Otherwise, check for MAC randomization or duplicate hostnames.',
                );
                this.duplicateActiveHostWarnings.set(key, true);
            }
        }

        for (const key of this.duplicateActiveHostWarnings.keys()) {
            if (!currentWarnings.has(key)) {
                this.duplicateActiveHostWarnings.delete(key);
            }
        }
    }

    async getAllFbObjects() {
        try {
            const fb = this.Fb;
            if (!fb) {
                throw new Error('Cannot get Fritzbox objects before the Fritzbox connection is initialized');
            }
            const items = fb.deviceList;
            if (items === null || items === false) {
                return null;
            }
            this.warnDuplicateActiveMacs(items);
            // Get all fb-device objects of this adapter
            let hosts = [];
            let devices = await this.getDevicesAsync();
            let fbDevices = devices.filter(x => x._id.includes(`${this.namespace}` + '.fb-devices.'));
            const warnEmptyHostname = mac => {
                if (this.suppressMesgEmptyHostname === false) {
                    this.log.warn(
                        `getAllFbObjects: Hostname of fritzbox device with MAC ${this.getMaskedMacAddress(
                            mac,
                            items.map(item => item?.MACAddress).filter(value => typeof value === 'string'),
                        )} is empty!`,
                    );
                    this.log.warn(
                        'getAllFbObjects: To delete this device in the fritzbox please add it manually with a hostname and identify it by the displayed MAC address. After a reboot you can hopefully delete the device.',
                    );
                    this.suppressMesgEmptyHostname = true;
                }
            };
            for (let i = 0; i < items.length; i++) {
                const originalHostName = items[i]?.['HostName'];
                if (typeof originalHostName !== 'string' || originalHostName.trim() === '') {
                    warnEmptyHostname(items[i]?.['MACAddress']);
                    continue;
                }
                const hostName = originalHostName.replace(this.FORBIDDEN_CHARS, '-');
                if (hostName === '') {
                    warnEmptyHostname(items[i]?.['MACAddress']);
                    continue;
                }
                const host = fbDevices.filter(
                    x => x._id.replace(`${this.namespace}` + '.fb-devices.', '') === hostName,
                );
                let item = items.filter(x => x.HostName == items[i].HostName);
                let itemActive = items.filter(x => x.HostName == items[i].HostName && x.Active == '1');
                if (!host || host.length == 0) {
                    //new devices
                    if (!item || item.length == 1) {
                        const device = {
                            status: 'new',
                            dp: `fb-devices.${hostName}`,
                            hn: hostName,
                            hnOrg: items[i]['HostName'],
                            mac: items[i]['MACAddress'],
                            ip: items[i]['IPAddress'],
                            active: items[i]['Active'] == 1 ? true : false,
                            data: items[i],
                            interfaceType: items[i]['InterfaceType'],
                            speed: parseInt(items[i]['X_AVM-DE_Speed']),
                            guest: items[i]['X_AVM-DE_Guest'] == 0 ? false : true,
                        };
                        hosts.push(device);
                    }
                    if (!item || item.length > 1) {
                        let mac = '';
                        let ip = '';
                        let active = false;
                        for (let it = 0; it < item.length; it++) {
                            mac += mac == '' ? item[it].MACAddress : `, ${item[it].MACAddress}`;
                            ip += ip == '' ? item[it].IPAddress : `, ${item[it].IPAddress}`;
                        }
                        if (itemActive && itemActive.length > 0) {
                            active = true;
                        }
                        const device = {
                            status: 'unchanged',
                            dp: `fb-devices.${hostName}`,
                            hn: hostName,
                            hnOrg: items[i]['HostName'],
                            mac: mac,
                            ip: ip,
                            active: active,
                            data: active == true ? itemActive[0] : items[i],
                            devices: item,
                            interfaceType: active == true ? itemActive[0]['InterfaceType'] : items[i]['InterfaceType'],
                            speed:
                                active == true
                                    ? parseInt(itemActive[0]['X_AVM-DE_Speed'])
                                    : parseInt(items[i]['X_AVM-DE_Speed']),
                            guest:
                                active == true
                                    ? itemActive[0]['X_AVM-DE_Guest'] == 0
                                        ? false
                                        : true
                                    : items[i]['X_AVM-DE_Guest'] == 0
                                      ? false
                                      : true,
                        };
                        const temp = hosts.filter(x => x.hn == hostName);
                        if (temp.length == 0) {
                            hosts.push(device);
                        }
                    }
                } else {
                    if (!item || item.length == 1) {
                        const device = {
                            status: 'unchanged',
                            dp: `fb-devices.${hostName}`,
                            hn: hostName,
                            hnOrg: items[i]['HostName'],
                            mac: items[i]['MACAddress'],
                            ip: items[i]['IPAddress'],
                            active: items[i]['Active'] == 1 ? true : false,
                            data: items[i],
                            interfaceType: items[i]['InterfaceType'],
                            speed: parseInt(items[i]['X_AVM-DE_Speed']),
                            guest: items[i]['X_AVM-DE_Guest'] == 0 ? false : true,
                        };
                        hosts.push(device);
                    }
                    if (!item || item.length > 1) {
                        let mac = '';
                        let ip = '';
                        let active = false;
                        for (let it = 0; it < item.length; it++) {
                            mac += mac == '' ? item[it].MACAddress : `, ${item[it].MACAddress}`;
                            ip += ip == '' ? item[it].IPAddress : `, ${item[it].IPAddress}`;
                        }
                        if (itemActive && itemActive.length > 0) {
                            active = true;
                        }
                        const device = {
                            status: 'unchanged',
                            dp: `fb-devices.${hostName}`,
                            hn: hostName,
                            hnOrg: items[i]['HostName'],
                            mac: mac,
                            ip: ip,
                            active: active,
                            data: active == true ? itemActive[0] : items[i],
                            devices: item,
                            interfaceType: active == true ? itemActive[0]['InterfaceType'] : items[i]['InterfaceType'],
                            speed:
                                active == true
                                    ? parseInt(itemActive[0]['X_AVM-DE_Speed'])
                                    : parseInt(items[i]['X_AVM-DE_Speed']),
                            guest:
                                active == true
                                    ? itemActive[0]['X_AVM-DE_Guest'] == 0
                                        ? false
                                        : true
                                    : items[i]['X_AVM-DE_Guest'] == 0
                                      ? false
                                      : true,
                        };
                        const temp = hosts.filter(x => x.hn == hostName);
                        if (temp.length == 0) {
                            hosts.push(device);
                        }
                    }
                }
                item = null;
                itemActive = null;
            }

            for (const id in fbDevices) {
                if (fbDevices[id] != undefined && fbDevices[id].common != undefined) {
                    const dName = fbDevices[id].common.name;
                    if (typeof dName !== 'string') {
                        continue;
                    }
                    const shortName = dName.replace('fb-devices.', '');
                    const shortNameOrg = fbDevices[id].common.desc;
                    //shortNameOrg = shortNameOrg.replace('-', '.');
                    let host = items.filter(x => x.HostName === shortName);
                    if (host && host.length == 0) {
                        let host = items.filter(x => x.HostName === shortNameOrg);
                        if (host && host.length == 0) {
                            const device = {
                                status: 'old',
                                dp: `fb-devices.${shortName}`,
                                hn: shortName,
                                hnOrg: shortNameOrg,
                                mac: '', //await this.getStateAsync('fb-devices.' + shortName + '.macaddress').val,
                                ip: '', //await this.getStateAsync('fb-devices.' + shortName + '.ipaddress').val,
                                active: false,
                                data: null,
                                interfaceType: '',
                                speed: 0,
                                guest: false,
                            };
                            hosts.push(device);
                        }
                        host = null;
                    }
                    host = null;
                }
            }
            const newObjs = hosts.filter(host => host.status === 'new' && this.isFbDeviceSelected(host.mac));

            if (newObjs.length > 0) {
                await obj.createFbDeviceObjects(this, this.adapterStates, newObjs, this.enabled);
            }
            /*let newObjs = hosts.filter(host => host.status == 'new');
            if (newObjs) {
                await obj.createFbDeviceObjects(this, this.adapterStates, newObjs, this.enabled);
            }*/
            this.hosts = hosts;
            return true;
        } catch (error) {
            this.errorHandler(error, 'getAllFbObjects: ');
            return null;
        }
    }

    async stopAdapter() {
        try {
            const adapterObj = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
            if (!adapterObj) {
                throw new Error(`Adapter object system.adapter.${this.namespace} not found`);
            }
            adapterObj.common.enabled = false; // Adapter ausschalten
            await this.setForeignObjectAsync(`system.adapter.${this.namespace}`, adapterObj);
        } catch (error) {
            this.errorHandler(error, 'stopAdapter: ');
        }
    }

    async startAdapter() {
        try {
            const adapterObj = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
            if (!adapterObj) {
                throw new Error(`Adapter object system.adapter.${this.namespace} not found`);
            }
            adapterObj.common.enabled = true; // Adapter ausschalten
            await this.setForeignObjectAsync(`system.adapter.${this.namespace}`, adapterObj);
        } catch (error) {
            this.errorHandler(error, 'startAdapter: ');
        }
    }

    /**
     * Takes user and password from the central credential storage of the admin ("Settings -> Credentials")
     * instead of the instance configuration and restarts the instance when the credential is changed or deleted
     *
     * @param {string} id - ID of the credential, e.g. system.credentials.fritzbox
     */
    async useCredential(id) {
        let credential;
        try {
            credential = await utils.Credentials.getCredentials(this, id);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const safeMessage = id ? message.split(id).join('configured credential') : message;
            throw new Error(
                `Cannot read the configured credential: ${safeMessage.replace(/\.+$/, '')}. Select another credential or clear the field to use user and password of the instance. Adapter shuts down!`,
            );
        }
        this.unsubscribeCredential = await utils.Credentials.subscribeCredentials(this, id, (_id, changed) => {
            this.log.info(`The configured credential was ${changed ? 'changed' : 'deleted'} - restarting`);
            this.restart();
        });
        const { login, password } = credential.values;
        if (typeof login !== 'string' || login === '' || typeof password !== 'string') {
            throw new Error(
                'The configured credential has no login and password. Select a credential with login and password. Adapter shuts down!',
            );
        }
        this.config.username = login;
        this.config.password = password;
        this.log.debug('Using user and password from the configured credential');
    }

    logConfiguration() {
        const familyMembers = this.config.familymembers;
        const enabledMembers = familyMembers.filter(member => member.enabled === true).length;

        this.log.debug(`configuration ip address: ${configuredStatus(this.config.ipaddress)}`);
        this.log.debug(`configuration credential: ${configuredStatus(this.config.credentialId)}`);
        this.log.debug(`configuration user: ${configuredStatus(this.config.username)}`);
        this.log.debug(`configuration password: ${configuredStatus(this.config.password)}`);
        this.log.debug(`configuration familymembers count: ${enabledMembers} enabled of ${familyMembers.length}`);

        familyMembers.forEach((member, index) => {
            this.log.debug(
                `configuration familymember ${index + 1}: enabled=${member.enabled}, ` +
                    `macaddress=${configuredStatus(member.macaddress)}, ` +
                    `group=${configuredStatus(member.group)}, ` +
                    `familymember=${configuredStatus(member.familymember)}, ` +
                    `devicename=${configuredStatus(member.devicename)}, ` +
                    `ipaddress=${configuredStatus(member.ipaddress)}, ` +
                    `usage=${member.usage}, usefilter=${member.usefilter}, ` +
                    `comment=${configuredStatus(member.comment)}`,
            );
        });
    }

    getKnownHostAddresses(field) {
        const hostField = field === 'mac' ? 'mac' : 'ip';
        const deviceField = field === 'mac' ? 'MACAddress' : 'IPAddress';
        const hosts = Array.isArray(this.hosts) ? this.hosts : [];
        const hostAddresses = hosts.flatMap(host =>
            typeof host[hostField] === 'string' ? host[hostField].split(',').map(value => value.trim()) : [],
        );
        if (hostAddresses.length > 0) {
            return hostAddresses;
        }
        return Array.isArray(this.Fb?.deviceList)
            ? this.Fb.deviceList.map(device => device?.[deviceField]).filter(value => typeof value === 'string')
            : [];
    }

    getMaskedMacAddress(value, candidates = this.getKnownHostAddresses('mac')) {
        return maskMacAddress(value, candidates);
    }

    getMaskedIpAddress(value, candidates = this.getKnownHostAddresses('ip')) {
        return maskIpAddress(value, candidates);
    }

    getFamilyMemberLabel(memberRow) {
        const familyMembers = Array.isArray(this.config.familymembers) ? this.config.familymembers : [];
        let index = familyMembers.findIndex(member => member === memberRow);
        if (index === -1 && memberRow && typeof memberRow === 'object') {
            index = familyMembers.findIndex(
                member =>
                    member.macaddress === memberRow.macaddress &&
                    member.ipaddress === memberRow.ipaddress &&
                    member.devicename === memberRow.devicename &&
                    member.group === memberRow.group &&
                    member.familymember === memberRow.familymember,
            );
        }
        return index === -1 ? 'family member' : `family member #${index + 1}`;
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    async onReady() {
        try {
            // Initialize your adapter here
            const membersFiltered = this.config.familymembers.filter(x => x.enabled == true);
            const familyGroups = this.removeDuplicates(membersFiltered);

            // a credential which cannot be read does not fall back to the hidden user and password of the instance
            if (this.config.credentialId) {
                await this.useCredential(this.config.credentialId);
            }

            if (this.config.username === '') {
                throw new Error('username is empty! You have to define a username! Adapter shuts down!');
            }
            this.Fb = await fb.Fb.init(
                {
                    host: this.config.ipaddress,
                    uid: this.config.username,
                    pwd: this.config.password,
                },
                this.config.ssl,
                this,
                this.config.sslVerifyCertificate,
            );

            if (this.Fb.services === null) {
                this.log.error('Can not get services! Adapter stops');
                this.stopAdapter();
            }
            //Logging of adapter start
            this.log.info(
                `start ` +
                    `${this.namespace}` +
                    `: ${this.Fb.modelName} version: ${this.Fb.version} ip-address: ${configuredStatus(
                        this.config.ipaddress,
                    )} - interval devices: ${this.config.interval} s` +
                    ` - interval members: ${this.config.intervalFamily} s`,
            );
            if (this.config.username === '' || this.config.username === null) {
                this.log.warn('please insert a user for full functionality');
            }
            this.logConfiguration();
            this.log.debug(`configuration history: <${this.config.history}>`);
            this.log.debug(`configuration dateformat: <${this.config.dateformat}>`);
            this.log.debug(`configuration fb-devices ${this.config.fbdevices}`);
            this.log.debug(`configuration mesh info: ${this.config.meshinfo}`);
            this.log.debug(`configuration whitelist: ${this.config.enableWl}`);
            this.log.debug(`configuration compatibility: ${this.config.compatibility}`);
            this.log.debug(`configuration ssl: ${this.config.ssl}`);
            this.log.debug(`configuration qr code: ${this.config.qrcode}`);
            this.log.debug(`configuration guest info: ${this.config.guestinfo}`);
            this.log.debug(`configuration external ip address: ${this.config.extip}`);
            this.log.debug(`configuration filter delay: ${this.config.delay}`);

            const mesg = this.Fb.connection == null ? '-' : this.Fb.connection;
            this.log.info(`configuration default connection: ${mesg}`);

            this.Fb.suportedServices.forEach(element => {
                element.enabled
                    ? this.log.info(`${element.name} is supported`)
                    : this.log.warn(`${element.name} is not supported! Feature is deactivated!`);
            });

            //Configuration changes if needed
            let adapterObj = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
            if (!adapterObj) {
                throw new Error(`Adapter object system.adapter.${this.namespace} not found`);
            }
            let adapterObjChanged = false; //for changes

            // Migrate whitelist from old table format to MAC address array
            if (Array.isArray(this.config.whitelist)) {
                const hasOldWhitelistFormat = this.config.whitelist.some(
                    entry =>
                        entry &&
                        typeof entry === 'object' &&
                        !Array.isArray(entry) &&
                        typeof entry.white_macaddress === 'string',
                );

                if (hasOldWhitelistFormat) {
                    this.log.info('Migrating whitelist from table format to MAC address format');

                    const whitelist = this.config.whitelist
                        .map(entry => {
                            if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
                                return entry.white_macaddress;
                            }

                            if (typeof entry === 'string') {
                                return entry;
                            }

                            return null;
                        })
                        .filter(entry => typeof entry === 'string');

                    const uniqueWhitelist = [...new Set(whitelist)];

                    adapterObj.native.whitelist = uniqueWhitelist;
                    this.config.whitelist = uniqueWhitelist;
                    adapterObjChanged = true;

                    this.log.info(`Whitelist migrated successfully: ${uniqueWhitelist.length} MAC address(es)`);
                }
            }

            if (this.config.interval_seconds === false) {
                //Workaround: Switch interval to seconds
                this.log.warn('Interval changed to seconds!');
                adapterObj.native.interval_seconds = true;
                adapterObj.native.interval = adapterObj.native.interval * 60;
                adapterObjChanged = true;
            }
            //if interval <= 0 than set to 1
            if (this.config.interval <= 0) {
                adapterObj.native.interval = 60;
                adapterObjChanged = true;
                this.config.interval = 60;
                this.log.warn('interval is less than 1. Set to 60 s');
            }

            //if interval <= 9 than set to 10
            if (this.config.intervalFamily <= 9) {
                adapterObj.native.intervalFamily = 10;
                adapterObjChanged = true;
                this.config.intervalFamily = 10;
                this.log.warn('interval is less than 10. Set to 10s.');
            }

            //create new configuration items -> workaround for older versions
            for (let i = 0; i < this.config.familymembers.length; i++) {
                const familyMemberLabel = `family member #${i + 1}`;
                if (this.config.familymembers[i].usefilter == undefined) {
                    this.log.warn(`${familyMemberLabel} usefilter is undefined! Changed to false`);
                    adapterObj.native.familymembers[i].usefilter = false;
                    adapterObjChanged = true;
                }
                if (this.config.familymembers[i].group == undefined) {
                    this.log.warn(`${familyMemberLabel} group is undefined! Changed to ""`);
                    adapterObj.native.familymembers[i].group = '';
                    adapterObjChanged = true;
                }
                if (this.config.familymembers[i].devicename == undefined) {
                    this.log.warn(`${familyMemberLabel} devicename is undefined! Changed to ""`);
                    adapterObj.native.familymembers[i].devicename = '';
                    adapterObjChanged = true;
                }
                if (this.config.familymembers[i].usage == undefined) {
                    if (this.config.familymembers[i].useip == true) {
                        adapterObj.native.familymembers[i].usage = 'IP';
                    }
                    if (this.config.familymembers[i].usename == true) {
                        adapterObj.native.familymembers[i].usage = 'Hostname';
                    }
                    if (this.config.familymembers[i].usename == false && this.config.familymembers[i].useip == false) {
                        adapterObj.native.familymembers[i].usage = 'MAC';
                    }
                    if (adapterObj.native.familymembers[i].usage == undefined) {
                        adapterObj.native.familymembers[i].usage = 'MAC';
                    }
                    this.log.warn(
                        `family member #${i + 1} usage is undefined! Changed to ${adapterObj.native.familymembers[i].usage}`,
                    );
                    adapterObjChanged = true;
                }
            }

            //suppress messages from family members after one occurence
            for (let i = 0; i < this.config.familymembers.length; i++) {
                if (this.config.familymembers[i].enabled === true) {
                    this.suppressArr[i] = {
                        name: this.config.familymembers[i].familymember,
                        suppress: false,
                        hostname: this.config.familymembers[i].devicename,
                        mac: this.config.familymembers[i].macaddress,
                        ip: this.config.familymembers[i].ipaddress,
                    };
                }
            }

            if (adapterObjChanged === true) {
                //Save changes
                this.log.info('some familymember attributes were changed! Please check the configuration');
                this.log.info('Adapter restarts');
                await this.setForeignObjectAsync(`system.adapter.${this.namespace}`, adapterObj);
            }

            const intDev = this.config.interval;
            const intFamily = this.config.intervalFamily;

            if (this.config.compatibility === true) {
                this.log.warn(
                    'In a future version some states are not more existent. Please disable the compatibility mode in the adapter settings by unchecking the box.',
                );
                this.log.warn('With this change in the adapter settings the new folder familyMembers will be created');
                this.log.warn('Then you should manually delete the old family member data points!');
            }

            //Create global objects
            await obj.createGlobalObjects(
                this,
                this.adapterStates,
                this.HTML + this.HTML_END,
                this.HTML_GUEST + this.HTML_END,
                this.enabled,
            );

            this.Fb.suportedServices.forEach(async element => {
                await this.setState(`info.${element.id}`, { val: element.enabled, ack: true });
            });
            await this.setState('reboot', { val: false, ack: true });
            await this.setState('reconnect', { val: false, ack: true });

            if (this.config.extip === false) {
                //await this.setStateChangedAsync('info.extIp', { val: '', ack: true });
            }

            //If history is enbled, check if history adapter is running.
            if (this.config.history != '') {
                this.historyAlive = await this.getForeignStateAsync(`system.adapter.${this.config.history}.alive`);

                if (!this.historyAlive || this.historyAlive.val === undefined || this.historyAlive.val === null) {
                    this.historyAlive = { val: false };
                }

                if (this.historyAlive.val === false) {
                    for (let to = 0; to < 6; to++) {
                        this.log.warn('history adapter is not alive! Waiting 10s');
                        await this._sleep(10000);

                        this.historyAlive = await this.getForeignStateAsync(
                            `system.adapter.${this.config.history}.alive`,
                        );

                        if (
                            !this.historyAlive ||
                            this.historyAlive.val === undefined ||
                            this.historyAlive.val === null
                        ) {
                            this.historyAlive = { val: false };
                        }

                        if (this.historyAlive.val === true) {
                            break;
                        }
                    }
                    if (this.historyAlive.val === false) {
                        this.stopAdapter();
                    }
                }
            }

            await obj.createMemberObjects(
                this,
                membersFiltered,
                familyGroups,
                this.adapterStates,
                this.memberStates,
                this.config,
                this.HTML_HISTORY + this.HTML_END,
                this.enabled,
                this.historyAlive?.val ?? false,
            );

            //create Fb devices
            const fbConnection = this.Fb;
            if (!fbConnection) {
                throw new Error('Fritzbox connection is unavailable after initialization');
            }
            if (fbConnection.GETPATH === true && this.config.fbdevices === true) {
                await fbConnection.getDeviceList();
                if (fbConnection.deviceList != null) {
                    await this.getAllFbObjects();
                    const hosts = this.hosts;
                    if (!hosts) {
                        throw new Error('Cannot create Fritzbox device objects: host list is unavailable');
                    }
                    const selectedHosts = hosts.filter(host => this.isFbDeviceSelected(host.mac));
                    const res = await obj.createFbDeviceObjects(this, this.adapterStates, selectedHosts, this.enabled);
                    //const res = await obj.createFbDeviceObjects(this, this.adapterStates, this.hosts, this.enabled);
                    if (res === true) {
                        this.log.info('createFbDeviceObjects finished successfully');
                    }
                } else {
                    this.log.error('createFbDeviceObjects -> ' + "can't read devices from fritzbox! Adapter stops");
                    adapterObj = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
                    if (!adapterObj) {
                        throw new Error(`Adapter object system.adapter.${this.namespace} not found`);
                    }
                    adapterObj.common.enabled = false; // Adapter ausschalten
                    await this.setForeignObject(`system.adapter.${this.namespace}`, adapterObj);
                }
                // Start once if syncfbdevices is set to true
                if (this.config.syncfbdevices === true) {
                    await this.resyncFbObjects(fbConnection.deviceList);
                }
                /*if (this.config.syncfbdevicesMaxDays > 0) {
                    await this.resyncFbObjects(fbConnection.deviceList);
                }*/
                // Schedule cleanup with a safe daily timer, regardless of the configured age.
                if (this.config.fbdevices && this.config.syncfbdevicesMaxDays > 0) {
                    this.scheduleFbCleanup(fbConnection.deviceList);
                }
            }

            // states changes inside the adapters namespace are subscribed
            if (this.Fb.SETENABLE === true && this.Fb.WLAN3INFO === true && this.config.guestinfo === true) {
                this.subscribeStates(`${this.namespace}` + '.guest.wlan');
            }
            if (this.Fb.DISALLOWWANACCESSBYIP === true && this.Fb.GETWANACCESSBYIP === true) {
                this.subscribeStates(`${this.namespace}` + '.fb-devices.*.disabled');
            }
            if (this.Fb.REBOOT === true) {
                this.subscribeStates(`${this.namespace}` + '.reboot');
            }
            if (this.Fb.RECONNECT === true) {
                this.subscribeStates(`${this.namespace}` + '.reconnect');
            }
            this.log.info('states successfully subscribed');

            this.loop(intFamily - 1, intDev - 3, intFamily, intDev); //values must be less than intFamily or intDev
            this.log.info('loop successfully started');
        } catch (error) {
            this.errorHandler(error, 'onReady: ');
            this.stopAdapter();
        }
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param callback - callback
     */
    async onUnload(callback) {
        try {
            this.enabled = false;
            if (this.unsubscribeCredential) {
                this.unsubscribeCredential().catch(() => {});
                this.unsubscribeCredential = null;
            }
            if (this.Fb != null) {
                this.Fb.exitRequest();
            }
            this.tout && clearTimeout(this.tout);
            this._cleanupTimer && clearInterval(this._cleanupTimer);
            this.setState('info.connection', { val: false, ack: true });
            this.log.info('cleaned everything up ...');
            callback && callback();
            //setTimeout(callback, 1000);
        } catch (e) {
            this.log.error(`onUnload: ${e.name} ${e.message}`);
            callback && callback();
        }
    }

    /**
     * Is called if a subscribed object changes
     *
     * @param {string} id
     * @param {ioBroker.Object | null | undefined} obj
     */
    /*onObjectChange(id, obj) {
        if (obj) {
            // The object was changed
            this.log.debug(`object ${id} changed: ${JSON.stringify(obj)}`);
        } else {
            // The object was deleted
            this.log.debug(`object ${id} deleted`);
        }
    }*/

    /**
     * Is called if a subscribed state changes
     *
     * @param id - id of the changed state
     * @param state - name of the changed state
     */
    async onStateChange(id, state) {
        try {
            if (state) {
                const fb = this.Fb;
                if (!fb) {
                    throw new Error('Cannot handle state changes before the Fritzbox connection is initialized');
                }
                //Enable/disable Guest WLAN
                if (
                    id == `${this.namespace}` + '.guest.wlan' &&
                    fb.SETENABLE == true &&
                    state.ack === false &&
                    fb.WLAN3INFO === true &&
                    this.config.guestinfo === true
                ) {
                    this.log.info(`state ${id} changed: ${state.val} (ack = ${state.ack})`);
                    const val = state.val ? '1' : '0';
                    const soapResult = await fb.soapAction(
                        '/upnp/control/wlanconfig3',
                        'urn:dslforum-org:service:' + 'WLANConfiguration:3',
                        'SetEnable',
                        [[1, 'NewEnable', val]],
                    );
                    //if (guestwlan['status'] == 200 || guestwlan['result'] == true) {
                    if (soapResult) {
                        await fb.getGuestWlan();
                        //if(state.val == wlanStatus) this.setState('guest.wlan', { val: wlanStatus, ack: true });
                    } else {
                        throw {
                            name: `onStateChange ${id}`,
                            message: `Can not change state${JSON.stringify(soapResult)}`,
                        };
                    }
                }

                //Enable/disable Internet
                if (id.includes('disabled') && !state.ack && fb.DISALLOWWANACCESSBYIP && fb.GETWANACCESSBYIP) {
                    // IP-Adresse des Geräts holen
                    const ipId = `${id.replace('.disabled', '')}.ipaddress`;
                    const ipaddress = await this.getStateAsync(ipId);
                    const maskedIp =
                        ipaddress && typeof ipaddress.val === 'string'
                            ? this.getMaskedIpAddress(ipaddress.val)
                            : 'not available';
                    this.log.info(
                        `device with IP address ${maskedIp} state changed: ${state.val} (ack = ${state.ack})`,
                    );
                    const val = state.val ? '1' : '0';

                    if (!ipaddress || ipaddress.val === '') {
                        throw { name: 'onStateChange', message: 'Cannot change state. IP address is empty!' };
                    }

                    const soapResult = await fb.soapAction(
                        '/upnp/control/x_hostfilter',
                        'urn:dslforum-org:service:' + 'X_AVM-DE_HostFilter:1',
                        'DisallowWANAccessByIP',
                        [
                            [1, 'NewIPv4Address', ipaddress.val],
                            [2, 'NewDisallow', val],
                        ],
                    );

                    if (!soapResult) {
                        throw {
                            name: 'onStateChange',
                            message: `Cannot change state: ${JSON.stringify(soapResult)}`,
                        };
                    }

                    // Kurz warten und Zugriffsstatus überprüfen
                    await this._sleep(1000);
                    const newDisallow = (await fb.getWanAccess(ipaddress)) !== '0';

                    if (newDisallow === state.val) {
                        this.setState(id, { val: newDisallow, ack: true });
                        this.log.info(`device with IP address ${maskedIp} state changed: ${state.val} (ack = true)`);
                    } else {
                        this.log.warn(`device with IP address ${maskedIp} state changed: ${state.val} (ack = false)`);
                    }
                }

                //Reboot Fritzbox
                if (id == `${this.namespace}` + '.reboot' && fb.REBOOT === true) {
                    this.log.info(`state ${id} changed: ${state.val} (ack = ${state.ack})`);
                    if (state.val === true) {
                        const soapResult = await fb.soapAction(
                            '/upnp/control/deviceconfig',
                            'urn:dslforum-org:service:' + 'DeviceConfig:1',
                            'Reboot',
                            null,
                        );
                        //if (reboot['status'] == 200 || reboot['result'] == true) {
                        if (soapResult) {
                            this.setState(`${this.namespace}` + '.reboot', { val: false, ack: true });
                        } else {
                            this.setState(`${this.namespace}` + '.reboot', { val: false, ack: true });
                            throw Error(`reboot failure! ${JSON.stringify(soapResult)}`);
                        }
                    }
                }

                //Reconnect
                if (id == `${this.namespace}` + '.reconnect' && fb.RECONNECT === true) {
                    this.log.info(`state ${id} changed: ${state.val} (ack = ${state.ack})`);
                    if (state.val === true) {
                        let soapResult = null;
                        if (fb.RECONNECT && fb.RECONNECT == true && fb.connection == '1.WANPPPConnection.1') {
                            soapResult = await fb.soapAction(
                                '/upnp/control/wanpppconn1',
                                'urn:dslforum-org:service:' + 'WANPPPConnection:1',
                                'ForceTermination',
                                null,
                            );
                        } else {
                            soapResult = await fb.soapAction(
                                '/upnp/control/wanipconnection1',
                                'urn:dslforum-org:service:' + 'WANIPConnection:1',
                                'ForceTermination',
                                null,
                            );
                        }
                        if (soapResult) {
                            this.setState(`${this.namespace}` + '.reconnect', { val: false, ack: true });
                        } else {
                            this.setState(`${this.namespace}` + '.reconnect', { val: false, ack: true });
                            throw `reconnect failure! ${JSON.stringify(soapResult)}`;
                        }
                    }
                }
            } else {
                // The state was deleted
                this.log.debug('state deleted');
            }
        } catch (error) {
            if (error.message == 'DisconnectInProgress') {
                this.setState(`${this.namespace}` + '.reconnect', { val: false, ack: true });
                this.log.info('Fritzbox reconnect in progress');
                await this._sleep(5000);
            } else {
                this.log.error(`onStateChange: ${error.message || String(error)}`);
            }
        }
    }

    /**
     * The admin config normally uses the host list maintained by adapter polling. If it is not
     * available yet, share one download between the parallel config requests.
     */
    async refreshDeviceListForConfig() {
        if (!this.Fb) {
            return;
        }
        if (this._configDeviceListRequest) {
            return this._configDeviceListRequest;
        }
        if (this.Fb.deviceList && Date.now() - this._configDeviceListTime < this._CONFIG_DEVICE_LIST_MAX_AGE) {
            return;
        }
        this._configDeviceListRequest = this.Fb.getDeviceList()
            .then(() => {
                this._configDeviceListTime = Date.now();
            })
            .finally(() => {
                this._configDeviceListRequest = null;
            });
        return this._configDeviceListRequest;
    }

    /**
     * @param {boolean} onlyActive - return only active devices
     * @param {boolean} reread - refresh an existing host list before returning it
     */
    async getFbDevices(onlyActive = true, reread = true) {
        const devices = [];

        if (!this.Fb || this.Fb.GETPATH !== true) {
            return devices;
        }

        if (reread || !this.Fb.deviceList) {
            await this.refreshDeviceListForConfig();
        }

        if (!Array.isArray(this.Fb.deviceList)) {
            return devices;
        }

        for (const device of this.Fb.deviceList) {
            const active = device.Active === '1' || device.Active === 1 || device.Active === true;

            if (onlyActive && !active) {
                continue;
            }

            devices.push({
                name: device.HostName || '',
                ip: device.IPAddress || '',
                mac: device.MACAddress || '',
                active,
            });
        }
        return devices;
    }

    /**
     * Some message was sent to this instance over message box. Used by email, pushover, text2speech, ...
     * Using this method requires "common.message" property to be set to true in io-package.json
     *
     * @param {ioBroker.Message} obj - message object
     */
    async onMessage(obj) {
        try {
            //this.log.debug(`[MSSG] Received: ${JSON.stringify(obj)}`);
            if (!obj) {
                return;
            }
            //this.log.warn(`MESSAGE: ${JSON.stringify(obj)}`);
            if (typeof obj === 'object') {
                const reply = result => {
                    this.sendTo(obj.from, obj.command, JSON.stringify(result), obj.callback);
                };

                switch (obj.command) {
                    case 'triggerPresence': {
                        this.log.info('triggerPresence');
                        if (this.triggerActive === false) {
                            this.triggerActive = true;
                            await this.checkPresence(true);
                            await this._sleep(10000);
                            this.triggerActive = false;
                            reply(true);
                        } else {
                            reply(false);
                        }
                        return true;
                    }

                    case 'getDevicesForConfig': {
                        //this.log.debug('getDevicesForConfig: CASE erreicht');

                        if (!obj.callback) {
                            this.log.warn('getDevicesForConfig: KEIN CALLBACK');
                            return false;
                        }

                        try {
                            const devices = await this.getFbDevices(false, false);

                            const options = devices
                                .filter(device => device.mac)
                                .map(device => ({
                                    value: device.mac,
                                    label: device.name ? `${device.name} (${device.mac})` : device.mac,
                                    description: device.ip || '',
                                }));

                            //this.log.debug(`getDevicesForConfig: ${JSON.stringify(options)}`);

                            this.sendTo(obj.from, obj.command, options, obj.callback);
                        } catch (error) {
                            this.log.warn(
                                `getDevicesForConfig ERROR: ${error instanceof Error ? error.name : 'unknown error'}`,
                            );
                            reply([]);
                        }

                        return true;
                    }

                    case 'getDeviceNameForConfig': {
                        if (!obj.callback) {
                            return false;
                        }

                        try {
                            const mac = obj.message?.mac;

                            if (!mac) {
                                this.sendTo(obj.from, obj.command, [], obj.callback);
                                return true;
                            }

                            const devices = await this.getFbDevices(false, false);

                            const device = devices.find(d => d.mac.toLowerCase() === mac.toLowerCase());

                            const result = device?.name ? [{ value: device.name, label: device.name }] : [];

                            this.log.debug(
                                `getDeviceNameForConfig MAC ${this.getMaskedMacAddress(
                                    mac,
                                    devices.map(device => device.mac),
                                )}: hostname ${configuredStatus(device?.name)}`,
                            );

                            this.sendTo(obj.from, obj.command, result, obj.callback);
                        } catch (error) {
                            this.log.warn(
                                `getDeviceNameForConfig ERROR: ${error instanceof Error ? error.name : 'unknown error'}`,
                            );
                            this.sendTo(obj.from, obj.command, [], obj.callback);
                        }

                        return true;
                    }

                    case 'getDeviceIpForConfig': {
                        if (!obj.callback) {
                            return false;
                        }

                        try {
                            const mac = obj.message?.mac;

                            if (!mac) {
                                this.sendTo(obj.from, obj.command, [], obj.callback);
                                return true;
                            }

                            const devices = await this.getFbDevices(false, false);

                            const device = devices.find(d => d.mac.toLowerCase() === mac.toLowerCase());

                            const result = device?.ip ? [{ value: device.ip, label: device.ip }] : [];

                            // this.log.debug(`getDeviceIpForConfig ${mac}: ${JSON.stringify(result)}`);

                            this.sendTo(obj.from, obj.command, result, obj.callback);
                        } catch (error) {
                            this.log.warn(
                                `getDeviceIpForConfig ERROR: ${error instanceof Error ? error.name : 'unknown error'}`,
                            );
                            this.sendTo(obj.from, obj.command, [], obj.callback);
                        }

                        return true;
                    }

                    case 'getDevices': {
                        let onlyActive, reread;
                        if (typeof obj.message === 'object') {
                            onlyActive = obj.message.onlyActive;
                            reread = obj.message.reread;
                        }
                        if (!obj.callback) {
                            return false;
                        }
                        if (!reread && this.allDevices.length > 0 && this.allDevicesOnlyActive === onlyActive) {
                            reply(this.allDevices);
                            return true;
                        }
                        this.allDevices = [];
                        this.allDevicesOnlyActive = onlyActive;
                        if (this.Fb && this.Fb.GETPATH && this.Fb.GETPATH == true) {
                            await this.Fb.getDeviceList();
                            if (this.Fb.deviceList == null) {
                                reply(this.allDevices);
                                return;
                            }
                            for (let i = 0; i < this.Fb.deviceList.length; i++) {
                                const active = this.Fb.deviceList[i]['Active'];
                                if (!onlyActive || active) {
                                    this.allDevices.push({
                                        name: this.Fb.deviceList[i]['HostName'],
                                        ip: this.Fb.deviceList[i]['IPAddress'],
                                        mac: this.Fb.deviceList[i]['MACAddress'],
                                        active: active,
                                    });
                                }
                            }
                        }
                        reply(this.allDevices);
                        return true;
                    }
                    case 'addDeviceToWhitelist': {
                        const hostName = obj.message.hostname;
                        if (this.Fb) {
                            //check, if the mac is in the fritzbox devicelist
                            const hosts = this.hosts;
                            if (!hosts) {
                                throw new Error('Cannot add a device to the whitelist: host list is unavailable');
                            }
                            const host = hosts.filter(x => x.hnOrg == hostName); //find fb-device
                            if (host.length === 0) {
                                throw new Error('sendTo addDeviceToWhitelist: Cannot find device in fritzbox!');
                            }
                            const macs = host[0].mac.split(', ');
                            const maskedMac = this.getMaskedMacAddress(
                                obj.message.mac,
                                hosts.flatMap(entry => (typeof entry.mac === 'string' ? entry.mac.split(', ') : [])),
                            );
                            let count = 0;
                            for (let m = 0; m < macs.length; m++) {
                                if (obj.message.mac == macs[m]) {
                                    count++;
                                }
                            }
                            if (count == 0) {
                                throw new Error('sendTo addDeviceToWhitelist: Cannot find MAC address in fritzbox!');
                            }
                            //check, if the mac is always in whitelist
                            let adapterObj = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
                            if (!adapterObj) {
                                throw new Error(`Adapter object system.adapter.${this.namespace} not found`);
                            }
                            const wl = adapterObj.native.whitelist.filter(x => x.white_macaddress == obj.message.mac);
                            if (wl.length > 0) {
                                throw new Error(
                                    `sendTo addDeviceToWhitelist: Device with MAC ${maskedMac} is already in the whitelist!`,
                                );
                            }
                            if (wl.length == 0) {
                                adapterObj.native.whitelist.push({
                                    white_device: obj.message.hostname,
                                    white_macaddress: obj.message.mac,
                                });
                                await this.setForeignObject(`system.adapter.${this.namespace}`, adapterObj);
                                this.log.info(
                                    `sendTo addDeviceToWhitelist: Device with MAC ${maskedMac} added to whitelist`,
                                );
                            }
                        }
                        return true;
                    }
                    default:
                        this.log.warn(`Unknown command: ${obj.command}`);
                        break;
                }
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, obj.message, obj.callback);
                }
                return true;
            }
        } catch (error) {
            this.log.error(`onMessage: ${error.message}`);
        }
    }

    async getMeshInfo() {
        try {
            const hosts = this.hosts;
            const fb = this.Fb;
            if (!fb) {
                throw new Error('Cannot get mesh info before the Fritzbox connection is initialized');
            }
            const mesh = fb.meshList;
            if (!hosts) {
                return false;
            }
            if (!mesh) {
                return false;
            }

            const enabledMeshInfo = this.config.meshinfo;
            const ch = await this.getChannelsOfAsync(); //get all channels

            if (mesh) {
                await this.setStateChangedAsync('fb-devices.mesh', { val: JSON.stringify(mesh), ack: true });
            }
            for (let i = 0; i < hosts.length; i++) {
                if (!this.isFbDeviceSelected(hosts[i]['mac'])) {
                    continue;
                }
                const hostName = hosts[i]['hn'];
                const hostMacs = String(hosts[i]['mac'] || '')
                    .split(',')
                    .map(mac => mac.trim().toLowerCase())
                    .filter(Boolean);
                //hostName = hostName.replace(this.FORBIDDEN_CHARS, '-');
                const hostCh = ch.filter(ch => ch._id.includes(`.${hostName}.`));
                //Get mesh info for device
                if (fb.GETMESHPATH === true && enabledMeshInfo == true) {
                    if (mesh != null) {
                        let meshdevice = mesh.find(el =>
                            String(el.device_mac_address || '')
                                .split(',')
                                .some(mac => hostMacs.includes(mac.trim().toLowerCase())),
                        );
                        if (meshdevice == null) {
                            meshdevice = mesh.find(el => el.device_name === hosts[i]['hnOrg']);
                        }
                        if (meshdevice != null) {
                            //host in the meshlist
                            await this.setStateChangedAsync(`fb-devices.${hostName}.meshstate`, {
                                val: true,
                                ack: true,
                            });

                            //delete old interfaces
                            for (const c in hostCh) {
                                let found = false;
                                for (let ni = 0; ni < meshdevice['node_interfaces'].length; ni++) {
                                    const nInterface = meshdevice['node_interfaces'][ni];
                                    const ifType = nInterface['type'];
                                    const ifName = nInterface['name'];
                                    const ifNewName = ifName == '' ? ifType : ifName;
                                    if (hostCh[c]._id.includes(`.${hostName}.${ifNewName}`)) {
                                        found = true;
                                        break;
                                    }
                                }
                                if (found == false) {
                                    //old interfaces
                                    this.log.debug(
                                        `Interface data not found for device with MAC ${this.getMaskedMacAddress(
                                            hosts[i]['mac'],
                                            hosts.map(host => host.mac),
                                        )}`,
                                    );
                                    if (
                                        Number.isInteger(
                                            parseInt(
                                                hostCh[c]._id.replace(`${this.namespace}.fb-devices.${hostName}.`, ''),
                                            ),
                                        )
                                    ) {
                                        const states = await this.getStatesAsync(`${hostCh[c]._id}.*`);
                                        if (states) {
                                            for (const idS in states) {
                                                await this.delObjectAsync(idS);
                                                await this.delStateAsync(idS);
                                            }
                                        }
                                        await this.delObjectAsync(hostCh[c]._id);
                                    } else {
                                        await this.setStateChangedAsync(`fb-devices.${hostName}.meshstate`, {
                                            val: false,
                                            ack: true,
                                        });
                                        await this.setStateChangedAsync(`${hostCh[c]._id}.cur_data_rate_rx`, {
                                            val: 0,
                                            ack: true,
                                        });
                                        await this.setStateChangedAsync(`${hostCh[c]._id}.cur_data_rate_tx`, {
                                            val: 0,
                                            ack: true,
                                        });
                                        await this.setStateChangedAsync(`${hostCh[c]._id}.rx_rcpi`, {
                                            val: 0,
                                            ack: true,
                                        });
                                        await this.setStateChangedAsync(`${hostCh[c]._id}.link`, {
                                            val: '',
                                            ack: true,
                                        });
                                    }
                                }
                            }
                            for (let ni = 0; ni < meshdevice['node_interfaces'].length; ni++) {
                                const nInterface = meshdevice['node_interfaces'][ni];
                                const ifType = nInterface['type'];
                                const ifName = nInterface['name'];
                                const ifNewName = ifName == '' ? ifType : ifName;
                                let found = false;
                                for (const c in hostCh) {
                                    //if (hostCh[c]._id.includes('.' + hostName + '.' + ifNewName)){
                                    if (hostCh[c]._id == `${this.namespace}.fb-devices.${hostName}.${ifNewName}`) {
                                        found = true;
                                        break;
                                    }
                                }
                                if (found == false) {
                                    //new interfaces
                                    this.log.info(
                                        `New interface found for device with MAC ${this.getMaskedMacAddress(
                                            hosts[i]['mac'],
                                            hosts.map(host => host.mac),
                                        )} (interface type: ${ifType})`,
                                    );
                                }
                                await obj.createMeshObject(this, hostName, ifNewName, this.enabled, true);
                            }

                            for (let ni = 0; ni < meshdevice['node_interfaces'].length; ni++) {
                                const nInterface = meshdevice['node_interfaces'][ni];
                                let interfaceName = nInterface['name'];
                                let ifType = nInterface['type'];
                                const ifName = nInterface['name'];
                                const ifNewName = ifName == '' ? ifType : ifName;
                                if (interfaceName == '') {
                                    interfaceName = ifType;
                                }

                                await this.setStateChangedAsync(`fb-devices.${hostName}.${ifNewName}.name`, {
                                    val: ifName,
                                    ack: true,
                                });

                                if (nInterface['node_links'].length > 0) {
                                    //filter empty interfaces
                                    let link = '';
                                    let data_rate_rx = 0;
                                    let data_rate_tx = 0;

                                    for (let nl = 0; nl < nInterface['node_links'].length; nl++) {
                                        const nodelinks = nInterface['node_links'][nl];
                                        if (nodelinks['state'] == 'CONNECTED') {
                                            if (nodelinks['node_1_uid'] != meshdevice['uid']) {
                                                //Top connection
                                                const node1 = mesh.find(el => el.uid === nodelinks['node_1_uid']);
                                                link =
                                                    link == ''
                                                        ? (link += node1['device_name'])
                                                        : (link += `,${node1['device_name']}`);
                                                const intf = node1.node_interfaces.find(
                                                    el => el.uid === nodelinks['node_interface_1_uid'],
                                                );
                                                ifType += ` ${intf['name']}`;
                                            }
                                            if (nodelinks['node_2_uid'] != meshdevice['uid']) {
                                                //Down connection
                                                const node1 = mesh.find(el => el.uid === nodelinks['node_2_uid']);
                                                link =
                                                    link == ''
                                                        ? (link += node1['device_name'])
                                                        : (link += `,${node1['device_name']}`);
                                            }
                                            data_rate_rx = Math.round(nodelinks['cur_data_rate_rx'] / 1000);
                                            data_rate_tx = Math.round(nodelinks['cur_data_rate_tx'] / 1000);
                                        }
                                        await this.setStateChangedAsync(`fb-devices.${hostName}.${ifNewName}.rx_rcpi`, {
                                            val: Math.round(nodelinks['rx_rcpi']),
                                            ack: true,
                                        });
                                        await this.setStateChangedAsync(
                                            `fb-devices.${hostName}.${ifNewName}.cur_data_rate_rx`,
                                            { val: data_rate_rx, ack: true },
                                        );
                                        await this.setStateChangedAsync(
                                            `fb-devices.${hostName}.${ifNewName}.cur_data_rate_tx`,
                                            { val: data_rate_tx, ack: true },
                                        );
                                    }
                                    await this.setStateChangedAsync(`fb-devices.${hostName}.${ifNewName}.link`, {
                                        val: link,
                                        ack: true,
                                    });
                                } else {
                                    //Interface without links
                                    await this.setStateChangedAsync(`fb-devices.${hostName}.${ifNewName}.link`, {
                                        val: '',
                                        ack: true,
                                    });
                                    await this.setStateChangedAsync(`fb-devices.${hostName}.${ifNewName}.rx_rcpi`, {
                                        val: 0,
                                        ack: true,
                                    });
                                    await this.setStateChangedAsync(
                                        `fb-devices.${hostName}.${ifNewName}.cur_data_rate_rx`,
                                        { val: 0, ack: true },
                                    );
                                    await this.setStateChangedAsync(
                                        `fb-devices.${hostName}.${ifNewName}.cur_data_rate_tx`,
                                        { val: 0, ack: true },
                                    );
                                }
                                await this.setStateChangedAsync(`fb-devices.${hostName}.${ifNewName}.type`, {
                                    val: ifType,
                                    ack: true,
                                });
                            }
                        } else {
                            //host not in meshlist
                            for (const c in hostCh) {
                                this.log.debug(
                                    `Host with MAC ${this.getMaskedMacAddress(
                                        hosts[i]['mac'],
                                        hosts.map(host => host.mac),
                                    )} not in mesh list`,
                                );
                                //delete channel with number
                                if (
                                    Number.isInteger(
                                        parseInt(
                                            hostCh[c]._id.replace(`${this.namespace}.fb-devices.${hostName}.`, ''),
                                        ),
                                    )
                                ) {
                                    const states = await this.getStatesAsync(`${hostCh[c]._id}.*`);
                                    if (states) {
                                        for (const idS in states) {
                                            await this.delObjectAsync(idS);
                                            await this.delStateAsync(idS);
                                        }
                                    }
                                    await this.delObjectAsync(hostCh[c]._id);
                                } else {
                                    //old channel
                                    await this.setStateChangedAsync(`fb-devices.${hostName}.meshstate`, {
                                        val: false,
                                        ack: true,
                                    });
                                    await this.setStateChangedAsync(`${hostCh[c]._id}.cur_data_rate_rx`, {
                                        val: 0,
                                        ack: true,
                                    });
                                    await this.setStateChangedAsync(`${hostCh[c]._id}.cur_data_rate_tx`, {
                                        val: 0,
                                        ack: true,
                                    });
                                    await this.setStateChangedAsync(`${hostCh[c]._id}.rx_rcpi`, { val: 0, ack: true });
                                    await this.setStateChangedAsync(`${hostCh[c]._id}.link`, { val: '', ack: true });
                                }
                            }
                        }
                        meshdevice = null;
                    }
                }
            }
        } catch (error) {
            this.log.error(`getMeshInfo: ${error.message}`);
            return false;
        }
    }

    async getWlBlInfo() {
        try {
            const hosts = this.hosts;
            const fb = this.Fb;
            if (!fb || !fb.deviceList || !hosts) {
                throw new Error('Cannot get whitelist and blacklist info: Fritzbox device data is unavailable');
            }
            const items = fb.deviceList;
            //let wlCnt = 0;
            let blCnt = 0;
            const jsonWlRow = [];
            let htmlWlRow = this.HTML_GUEST;
            const jsonBlRow = [];
            let htmlBlRow = this.HTML_GUEST;

            for (let i = 0; i < items.length; i++) {
                if (this.enabled == false) {
                    break;
                }
                //let deviceType = '-';
                //const wl = this.config.whitelist.filter(x => x.white_macaddress == items[i]['MACAddress']);
                //const wlFound = wl.length > 0 ? true : false;
                const wlFound = this.config.whitelist.includes(items[i]['MACAddress']);
                if (wlFound == false && items[i] != null) {
                    //blacklist
                    //deviceType = 'blacklist';
                    if (items[i]['X_AVM-DE_Guest'] == false) {
                        htmlBlRow += this.createHTMLTableRow([
                            items[i]['HostName'],
                            items[i]['IPAddress'],
                            items[i]['MACAddress'],
                        ]);
                        //jsonBlRow += this.createJSONTableRow(blCnt, ['Hostname', items[i]['HostName'], 'IP-Address', items[i]['IPAddress'], 'MAC-Address', items[i]['MACAddress']]);
                        jsonBlRow.push({
                            Hostname: items[i]['HostName'],
                            'IP-Address': items[i]['IPAddress'],
                            'MAC-Address': items[i]['MACAddress'],
                        });
                        blCnt += 1;
                    }
                }
                if (wlFound == true) {
                    //deviceType = 'whitelist';
                    htmlWlRow += this.createHTMLTableRow([
                        items[i]['HostName'],
                        items[i]['IPAddress'],
                        items[i]['MACAddress'],
                    ]);
                    //jsonWlRow += this.createJSONTableRow(wlCnt, ['Hostname', items[i]['HostName'], 'IP-Address', items[i]['IPAddress'], 'MAC-Address', items[i]['MACAddress']]);
                    jsonWlRow.push({
                        Hostname: items[i]['HostName'],
                        'IP-Address': items[i]['IPAddress'],
                        'MAC-Address': items[i]['MACAddress'],
                    });
                    //wlCnt += 1;
                }

                const host = hosts.filter(x => x.hnOrg == items[i]['HostName']); //find fb-device
                if (host && host.length > 0) {
                    const macs = host[0].mac.split(', ');
                    let count = 0;
                    for (let m = 0; m < macs.length; m++) {
                        //const wldevice = this.config.whitelist.filter(x => x.white_macaddress == macs[m]);
                        /*if (wldevice && wldevice.length > 0) {
                            count++;
                        }*/
                        if (this.config.whitelist.includes(macs[m])) {
                            count++;
                        }
                    }
                    let hostName = items[i]['HostName'];
                    hostName = hostName.replace(this.FORBIDDEN_CHARS, '-');

                    if (count == macs.length) {
                        await this.setStateChangedAsync(`fb-devices.${hostName}.whitelist`, {
                            val: true,
                            ack: true,
                        });
                        await this.setStateChangedAsync(`fb-devices.${hostName}.blacklist`, {
                            val: false,
                            ack: true,
                        });
                    } else {
                        await this.setStateChangedAsync(`fb-devices.${hostName}.whitelist`, {
                            val: false,
                            ack: true,
                        });
                        if (host[0]['guest'] == false) {
                            await this.setStateChangedAsync(`fb-devices.${hostName}.blacklist`, {
                                val: true,
                                ack: true,
                            });
                        }
                    }
                }
            }
            //jsonWlRow += ']';
            //jsonBlRow += ']';
            htmlBlRow += this.HTML_END;
            htmlWlRow += this.HTML_END;
            await this.setStateChangedAsync('blacklist.count', { val: blCnt, ack: true });
            await this.setStateChangedAsync('blacklist.listHtml', { val: htmlBlRow, ack: true });
            await this.setStateChangedAsync('blacklist.listJson', { val: JSON.stringify(jsonBlRow), ack: true });

            await this.setStateChangedAsync('whitelist.json', { val: JSON.stringify(jsonWlRow), ack: true });
            await this.setStateChangedAsync('whitelist.html', { val: htmlWlRow, ack: true });
            await this.setStateChangedAsync('whitelist.count', { val: this.config.whitelist.length, ack: true });
            if (blCnt > 0) {
                if (this.config.compatibility == true) {
                    await this.setStateChangedAsync('blacklist', { val: true, ack: true });
                }
                await this.setStateChangedAsync('blacklist.presence', { val: true, ack: true });
            } else {
                if (this.config.compatibility == true) {
                    await this.setStateChangedAsync('blacklist', { val: false, ack: true });
                }
                await this.setStateChangedAsync('blacklist.presence', { val: false, ack: true });
            }
            this.log.debug(`getWlBlInfo blCnt: ${blCnt}`);
            //jsonWlRow = null;
            //jsonBlRow = null;
            return true;
        } catch (error) {
            this.errorHandler(error, 'getWlBlInfo');
            return false;
        }
    }

    /**
     * Devices with the same hostname are merged to one host, so the guests are taken from the entries of the FRITZ!Box.
     *
     * @param {{ data: Record<string, string>, devices?: Record<string, string>[] }} host - Host of getAllFbObjects
     * @returns {Record<string, string>[]} active guest devices of the host, one entry per MAC address
     */
    getActiveGuestDevices(host) {
        const macs = new Set();
        return (host.devices || [host.data]).filter(device => {
            if (device['X_AVM-DE_Guest'] !== '1' || device['Active'] != '1') {
                return false;
            }
            const mac = String(device['MACAddress'] || '').toUpperCase();
            if (mac !== '' && macs.has(mac)) {
                return false;
            }
            macs.add(mac);
            return true;
        });
    }

    async getDeviceInfo() {
        try {
            const hosts = this.hosts;
            //analyse guests
            let guestCnt = 0;
            let guests = '';
            let activeCnt = 0;
            //let activeVpnCnt = 0;
            //let inactiveCnt = 0;
            let htmlRow = this.HTML_GUEST;
            let htmlFbDevices = this.HTML_FB;
            const jsonRow = [];
            const jsonFbDevices = [];
            const jsonFbDevActive = [];
            const jsonFbDevInactive = [];
            const jsonFbDevActiveVPN = [];
            /** @type {boolean | null} */
            let disabled = false;
            /** @type {boolean | null} */
            let vpn = false;

            if (!hosts) {
                return false;
            }

            //const items = hosts.filter(host => host.status == 'unchanged' || host.status == 'new');
            for (let i = 0; i < hosts.length; i++) {
                if (this.enabled == false) {
                    break;
                }
                const selectedForFbDevices = this.isFbDeviceSelected(hosts[i].mac);
                const includeFbDevice = this.config.fbdevices === true && this.enabled === true && selectedForFbDevices;
                let deviceType = '-';
                if (hosts[i]['data'] != null) {
                    for (const guest of this.getActiveGuestDevices(hosts[i])) {
                        //active guests
                        const guestIp = guest['IPAddress'];
                        const guestMac = guest['MACAddress'];
                        htmlRow += this.createHTMLTableRow([hosts[i]['hn'], guestIp, guestMac]); //guests table
                        jsonRow.push({
                            Hostname: hosts[i]['hn'],
                            'IP-Address': guestIp,
                            'MAC-Address': guestMac,
                            disabled: guest['X_AVM-DE_Disallow'] === '1',
                        });
                        guests += guests == '' ? hosts[i]['hn'] : `, ${hosts[i]['hn']}`;
                        this.log.debug(
                            `getDeviceInfo active guest: IP ${this.getMaskedIpAddress(
                                guestIp,
                                hosts.map(host => host.ip),
                            )}, MAC ${this.getMaskedMacAddress(
                                guestMac,
                                hosts.map(host => host.mac),
                            )}`,
                        );
                        guestCnt += 1;
                    }
                    vpn = hosts[i]['data']['X_AVM-DE_VPN'] === '1' ? true : false;
                    disabled = hosts[i]['data']['X_AVM-DE_Disallow'] === '1' ? true : false;
                    if (hosts[i]['data']['X_AVM-DE_Guest'] === '1') {
                        deviceType = 'guest';
                    }
                } else {
                    disabled = null;
                    vpn = null;
                }
                if (hosts[i]['active'] === true) {
                    // active devices
                    jsonFbDevActive.push({
                        Hostname: hosts[i]['hn'],
                        'IP-Address': hosts[i]['ip'],
                        'MAC-Address': hosts[i]['mac'],
                        Active: hosts[i]['active'],
                        Type: deviceType,
                        Disabled: disabled,
                    });
                    activeCnt += 1;
                } else {
                    jsonFbDevInactive.push({
                        Hostname: hosts[i]['hn'],
                        'IP-Address': hosts[i]['ip'],
                        'MAC-Address': hosts[i]['mac'],
                        Active: hosts[i]['active'],
                        Type: deviceType,
                        Disabled: disabled,
                    });
                }

                if (vpn === true) {
                    // active vpn devices
                    jsonFbDevActiveVPN.push({
                        Hostname: hosts[i]['hn'],
                        'IP-Address': hosts[i]['ip'],
                        'MAC-Address': hosts[i]['mac'],
                        VPN: vpn,
                        Type: deviceType,
                    });
                }
                htmlFbDevices += this.createHTMLTableRow([
                    hosts[i]['hn'],
                    hosts[i]['ip'],
                    hosts[i]['mac'],
                    hosts[i]['active'],
                    deviceType,
                ]);
                jsonFbDevices.push({
                    Hostname: hosts[i]['hn'],
                    'IP-Address': hosts[i]['ip'],
                    'MAC-Address': hosts[i]['mac'],
                    Active: hosts[i]['active'],
                    Type: deviceType,
                    Disabled: disabled,
                });

                const hostName = hosts[i]['hn'];
                //if (hostName.includes('MyFRITZ!App')) this.log.info('hostname: ' + hostName + ' ' + hosts[i].active);
                //hostName = hostName.replace(this.FORBIDDEN_CHARS, '-');
                const mac = hosts[i]['mac'] != undefined ? hosts[i]['mac'] : '';
                const ip = hosts[i]['ip'] != undefined ? hosts[i]['ip'] : '';

                if (this.config.fbdevices === true && this.enabled == true) {
                    if (includeFbDevice === false) {
                        continue;
                    }
                    if (hostName != '') {
                        await this.setStateChangedAsync(`fb-devices.${hostName}.devicename`, {
                            val: hostName,
                            ack: true,
                        });
                        await this.setStateChangedAsync(`fb-devices.${hostName}.macaddress`, {
                            val: mac,
                            ack: true,
                        });
                        await this.setStateChangedAsync(`fb-devices.${hostName}.ipaddress`, {
                            val: ip,
                            ack: true,
                        });
                        await this.setStateChangedAsync(`fb-devices.${hostName}.active`, {
                            val: hosts[i]['active'],
                            ack: true,
                        });
                        await this.setStateChangedAsync(`fb-devices.${hostName}.unreachable`, {
                            val: !hosts[i]['active'],
                            ack: true,
                        });
                        await this.setStateChangedAsync(`fb-devices.${hostName}.interfacetype`, {
                            val: hosts[i]['interfaceType'],
                            ack: true,
                        });
                        await this.setStateChangedAsync(`fb-devices.${hostName}.speed`, {
                            val: Number.parseInt(String(hosts[i]['speed']), 10),
                            ack: true,
                        });
                        await this.setStateChangedAsync(`fb-devices.${hostName}.guest`, {
                            val: hosts[i]['guest'],
                            ack: true,
                        });
                        await this.setStateChangedAsync(`fb-devices.${hostName}.vpn`, { val: vpn, ack: true });
                        if (hosts[i]['data'] != null) {
                            await this.setStateChangedAsync(`fb-devices.${hostName}.disabled`, {
                                val: hosts[i]['data']['X_AVM-DE_Disallow'] == 0 ? false : true,
                                ack: true,
                            });
                        }
                    } else {
                        this.log.debug(
                            `getDeviceInfo: hostname is empty -> MAC ${this.getMaskedMacAddress(
                                mac,
                                hosts.map(host => host.mac),
                            )}`,
                        );
                    }
                }
            }
            htmlRow += this.HTML_END;
            htmlFbDevices += this.HTML_END;

            if (this.config.fbdevices === true && this.enabled == true) {
                await this.setStateChangedAsync('fb-devices.json', { val: JSON.stringify(jsonFbDevices), ack: true });
                await this.setStateChangedAsync('fb-devices.jsonActive', {
                    val: JSON.stringify(jsonFbDevActive),
                    ack: true,
                });
                await this.setStateChangedAsync('fb-devices.jsonInactive', {
                    val: JSON.stringify(jsonFbDevInactive),
                    ack: true,
                });
                await this.setStateChangedAsync('fb-devices.html', { val: htmlFbDevices, ack: true });
                await this.setStateChangedAsync('fb-devices.jsonActiveVPN', {
                    val: JSON.stringify(jsonFbDevActiveVPN),
                    ack: true,
                });
            }
            if (this.config.guestinfo === true && this.enabled == true) {
                await this.setStateChangedAsync('guest.listHtml', { val: htmlRow, ack: true });
                await this.setStateChangedAsync('guest.listJson', { val: JSON.stringify(jsonRow), ack: true });
                await this.setStateChangedAsync('guest.presentGuests', { val: guests, ack: true });
                await this.setStateChangedAsync('guest.count', { val: guestCnt, ack: true });
                const val = guestCnt > 0 ? true : false;
                await this.setStateChangedAsync('guest.presence', { val: val, ack: true });
                if (this.config.compatibility == true) {
                    await this.setStateChangedAsync('guest', { val: val, ack: true });
                }
            }
            this.log.debug(`getDeviceInfo activeCnt: ${activeCnt}`);
            return true;
        } catch (error) {
            this.errorHandler(error, 'getDeviceInfo');
            return false;
        }
    }

    async getActive(memberRow) {
        const member = memberRow.familymember;
        const memberLabel = this.getFamilyMemberLabel(memberRow);
        try {
            const fb = this.Fb;
            if (!fb) {
                throw new Error(`Cannot determine presence for ${memberLabel}: Fritzbox connection is unavailable`);
            }
            const hosts = this.hosts;
            //const memberPath = memberRow.group == '' ? member : 'familyMembers.' + memberRow.group + '.' + member;
            const mac = memberRow.macaddress;
            const ip = memberRow.ipaddress;
            const deviceName = memberRow.devicename;
            let active = false;
            let host = null;
            let mesg = this.suppressArr.filter(function (x) {
                if (
                    x.name === memberRow.familymember &&
                    x.mac === memberRow.macaddress &&
                    x.ip === memberRow.ipaddress &&
                    x.hostname === memberRow.devicename
                ) {
                    return x;
                }
            });
            if (fb.GETPATH === true) {
                if (hosts === null) {
                    return null;
                }
                switch (memberRow.usage) {
                    case 'MAC':
                        if (mac != '') {
                            const rawDevice = Array.isArray(fb.deviceList)
                                ? fb.deviceList.find(x => matchesMacAddress(x.MACAddress, mac))
                                : null;
                            if (rawDevice) {
                                active =
                                    rawDevice.Active === '1' || rawDevice.Active === 1 || rawDevice.Active === true;
                            } else {
                                host = hosts.filter(x => matchesMacAddress(x.mac, mac));
                                if (host && host.length > 0) {
                                    active = host[0].active;
                                }
                            }
                            if (!rawDevice && (!host || host.length === 0)) {
                                if (mesg[0].suppress === false) {
                                    mesg = this.suppressArr.filter(function (x) {
                                        if (
                                            x.name === memberRow.familymember &&
                                            x.mac === memberRow.macaddress &&
                                            x.ip === memberRow.ipaddress &&
                                            x.hostname === memberRow.devicename
                                        ) {
                                            x.suppress = true;
                                            return x;
                                        }
                                    });
                                    throw new Warn(
                                        `The configured mac-address for member ${
                                            member
                                        } was not found in the fritzbox. Please insert a valid mac-address!`,
                                    );
                                }
                            }
                        } else {
                            if (mesg[0].suppress === false) {
                                mesg = this.suppressArr.filter(function (x) {
                                    if (
                                        x.name === memberRow.familymember &&
                                        x.mac === memberRow.macaddress &&
                                        x.ip === memberRow.ipaddress &&
                                        x.hostname === memberRow.devicename
                                    ) {
                                        x.suppress = true;
                                        return x;
                                    }
                                });
                                throw new Warn(
                                    `The configured mac-address for member ${
                                        member
                                    } is empty. Please insert a valid mac-address!`,
                                );
                            }
                        }
                        break;
                    case 'IP':
                        if (ip != '') {
                            host = hosts.filter(x => matchesIpAddress(x.ip, ip));
                            if (host && host.length > 0) {
                                active = host[0].active;
                                //this.log.info('getActive ' + host[0].hn + ' ' + host[0].ip + ' ' + host[0].active);
                            } else {
                                if (mesg[0].suppress === false) {
                                    mesg = this.suppressArr.filter(function (x) {
                                        if (
                                            x.name === memberRow.familymember &&
                                            x.mac === memberRow.macaddress &&
                                            x.ip === memberRow.ipaddress &&
                                            x.hostname === memberRow.devicename
                                        ) {
                                            x.suppress = true;
                                            return x;
                                        }
                                    });
                                    throw new Warn(
                                        `The configured IP address for ${memberLabel} was not found in the Fritzbox. Please enter a valid IP address!`,
                                    );
                                }
                            }
                        } else {
                            if (mesg[0].suppress === false) {
                                mesg = this.suppressArr.filter(function (x) {
                                    if (
                                        x.name === memberRow.familymember &&
                                        x.mac === memberRow.macaddress &&
                                        x.ip === memberRow.ipaddress &&
                                        x.hostname === memberRow.devicename
                                    ) {
                                        x.suppress = true;
                                        return x;
                                    }
                                });
                                throw new Warn(
                                    `The configured IP address for ${memberLabel} is empty. Please enter a valid IP address!`,
                                );
                            }
                        }
                        break;
                    case 'Hostname':
                        if (deviceName != '') {
                            host = hosts.filter(x => x.hn == deviceName);
                            if (host && host.length > 0) {
                                active = host[0].active;
                                //this.log.info('getActive ' + host[0].hn + ' ' + host[0].mac + ' ' + host[0].active);
                            } else {
                                if (mesg[0].suppress === false) {
                                    mesg = this.suppressArr.filter(function (x) {
                                        if (
                                            x.name === memberRow.familymember &&
                                            x.mac === memberRow.macaddress &&
                                            x.ip === memberRow.ipaddress &&
                                            x.hostname === memberRow.devicename
                                        ) {
                                            x.suppress = true;
                                            return x;
                                        }
                                    });
                                    throw Error(
                                        `The configured hostname for ${memberLabel} was not found in the fritzbox. Please enter a valid hostname!`,
                                    );
                                }
                            }
                        } else {
                            if (mesg[0].suppress === false) {
                                mesg = this.suppressArr.filter(function (x) {
                                    if (
                                        x.name === memberRow.familymember &&
                                        x.mac === memberRow.macaddress &&
                                        x.ip === memberRow.ipaddress &&
                                        x.hostname === memberRow.devicename
                                    ) {
                                        x.suppress = true;
                                        return x;
                                    }
                                });
                                throw Error(
                                    `The configured hostname for ${memberLabel} is empty. Please enter a valid hostname!`,
                                );
                            }
                        }
                        break;
                    default:
                        break;
                }
            } else {
                switch (memberRow.usage) {
                    case 'MAC':
                        if (mac != '') {
                            const soapResult = await fb.soapAction(
                                '/upnp/control/hosts',
                                'urn:dslforum-org:service:' + 'Hosts:1',
                                'GetSpecificHostEntry',
                                [[1, 'NewMACAddress', memberRow.macaddress]],
                            );
                            if (soapResult) {
                                active = soapResult['NewActive'] == 1 ? true : false;
                            }
                        } else {
                            if (mesg[0].suppress === false) {
                                mesg = this.suppressArr.filter(function (x) {
                                    if (
                                        x.name === memberRow.familymember &&
                                        x.mac === memberRow.macaddress &&
                                        x.ip === memberRow.ipaddress &&
                                        x.hostname === memberRow.devicename
                                    ) {
                                        x.suppress = true;
                                        return x;
                                    }
                                });
                                throw new Warn(
                                    `The configured MAC address for ${memberLabel} is empty. Please enter a valid MAC address!`,
                                );
                            }
                        }
                        break;
                    case 'IP':
                        if (fb.GETBYIP == true && ip != '') {
                            const soapResult = await fb.soapAction(
                                '/upnp/control/hosts',
                                'urn:dslforum-org:service:' + 'Hosts:1',
                                'X_AVM-DE_GetSpecificHostEntryByIP',
                                [[1, 'NewIPAddress', memberRow.ipaddress]],
                            );
                            if (soapResult) {
                                active = soapResult['NewActive'] == 1 ? true : false;
                            }
                        } else {
                            if (memberRow.ipaddress == '') {
                                if (mesg[0].suppress === false) {
                                    mesg = this.suppressArr.filter(function (x) {
                                        if (
                                            x.name === memberRow.familymember &&
                                            x.mac === memberRow.macaddress &&
                                            x.ip === memberRow.ipaddress &&
                                            x.hostname === memberRow.devicename
                                        ) {
                                            x.suppress = true;
                                            return x;
                                        }
                                    });
                                    throw Error(
                                        `The configured IP address for ${memberLabel} is empty. Please enter a valid IP address!`,
                                    );
                                }
                            }
                        }
                        break;
                    case 'Hostname':
                        if (mesg[0].suppress === false) {
                            mesg = this.suppressArr.filter(function (x) {
                                if (
                                    x.name === memberRow.familymember &&
                                    x.mac === memberRow.macaddress &&
                                    x.ip === memberRow.ipaddress &&
                                    x.hostname === memberRow.devicename
                                ) {
                                    x.suppress = true;
                                    return x;
                                }
                            });
                            throw Error(`The feature hostname is not supported for ${memberLabel}!`);
                        }
                        break;
                    default:
                        break;
                }
            }
            return active;
        } catch (error) {
            if (error.name.includes('NoSuchEntryInArray')) {
                this.errorHandler('Cannot find device in fritzbox', `getActive ${memberLabel}: `);
            } else {
                this.errorHandler(error, `getActive ${memberLabel}: `);
            }
            return false;
        }
    }

    async getHistoryTable(gthis, memb, memberPath, start, end) {
        const cfg = this.config.history;
        const id = `${gthis.namespace}` + `.${memberPath}`;
        const result1 = await gthis.sendToHistory(cfg, 'getHistory', {
            id: id,
            options: {
                end: end,
                start: start,
                ignoreNull: true,
                aggregate: 'onchange',
            },
        });
        if (!Array.isArray(result1.result)) {
            throw new Error(`can not read history from ${memb}: unexpected response from ${cfg}`);
        }
        const cntActualDay = result1.result.length;
        gthis.log.debug(`history cntActualDay: ${cntActualDay}`);
        const result = await gthis.sendToHistory(cfg, 'getHistory', {
            id: id,
            options: {
                end: end,
                count: cntActualDay + 1,
                ignoreNull: true,
                aggregate: 'onchange',
            },
        });
        if (!Array.isArray(result.result)) {
            throw new Error(`can not read history from ${memb}: unexpected response from ${cfg}`);
        }
        return result;
    }

    async getHistoryData(adapter, member, start, end, limit) {
        return await this.sendToHistory(adapter, 'getHistory', {
            id: member,
            options: {
                end: end,
                start: start,
                returnNewestEntries: true,
                limit: limit,
                ignoreNull: true,
                aggregate: 'none',
            },
        });
    }

    /**
     * Sends a message to the history instance and resolves with its reply.
     * Must not be named sendToAsync: that would override the adapter method, and
     * js-controller 8 implements sendTo() with a callback via this.sendToAsync(),
     * which would recurse endlessly (Maximum call stack size exceeded).
     *
     * @param adapterNamespace history instance, e.g. history.0
     * @param cmd command, e.g. getHistory
     * @param options message for the command
     */
    sendToHistory(adapterNamespace, cmd, options) {
        return new Promise((resolve, reject) => {
            this.sendTo(adapterNamespace, cmd, options, result => {
                if (!result) {
                    reject(new Error(`No response received from ${adapterNamespace}`));
                    return;
                }
                if (result instanceof Error) {
                    reject(result);
                    return;
                }
                if ('error' in result && result.error) {
                    reject(new Error(String(result.error)));
                    return;
                }
                resolve(result);
            });
        });
    }

    async calcMemberAttributesNew(memberRow, index, newActive, dnow, presence) {
        let filteredActive = memberRow.usefilter === true && newActive !== true ? null : newActive;
        const member = memberRow.familymember; //name of member
        const memberLabel = this.getFamilyMemberLabel(memberRow);
        let memberPath = '';
        let historyPath = '';
        let dPoint = null;

        //In Abhängigkeit der Kompatibilitätseinstellung, wird der Pfad zu den Datenpunkten ausgewählt
        if (this.config.compatibility === true) {
            memberPath = memberRow.group == '' ? member : `familyMembers.${memberRow.group}.${member}`;
            historyPath = memberRow.group == '' ? member : `familyMembers.${memberRow.group}.${member}.presence`;
            if (memberRow.group == '') {
                dPoint = await this.getObjectAsync(`${this.namespace}` + `.${memberPath}`);
            } else {
                dPoint = await this.getObjectAsync(`${this.namespace}` + `.${memberPath}.presence`);
            }
        } else {
            memberPath =
                memberRow.group == '' ? `familyMembers.${member}` : `familyMembers.${memberRow.group}.${member}`;
            dPoint = await this.getObjectAsync(`${this.namespace}` + `.${memberPath}.presence`);
            historyPath =
                memberRow.group == ''
                    ? `familyMembers.${member}.presence`
                    : `familyMembers.${memberRow.group}.${member}.presence`;
        }

        await this.setStateChangedAsync(`${memberPath}.presence`, { val: newActive, ack: true });
        if (memberRow.group == '' && this.config.compatibility === true) {
            await this.setStateChangedAsync(memberPath, { val: newActive, ack: true });
        }

        if (newActive == true) {
            //member = true
            //memberActive = true;
            presence.one = true;
            presence.allAbsence = false;
            presence.presentCount += 1;
            if (presence.presentMembers == '') {
                presence.presentMembers += member;
            } else {
                presence.presentMembers += `, ${member}`;
            }
        } else {
            presence.all = false;
            presence.oneAbsence = true;
            presence.absentCount += 1;
            if (presence.absentMembers == '') {
                presence.absentMembers += member;
            } else {
                presence.absentMembers += `, ${member}`;
            }
        }
        presence.val = newActive;

        //History is alive and enabled
        if (this.config.history != '' && this.historyAlive?.val === true) {
            if (
                dPoint &&
                dPoint.common.custom != undefined &&
                dPoint.common.custom[this.config.history]?.enabled == true
            ) {
                const memberID = `${this.namespace}` + `.${historyPath}`;
                let filterTime = 0;
                if (memberRow.usefilter === true) {
                    filterTime = 1000 * this.config.delay; //in seconds
                }
                const days = 21;
                //this.log.info('ID ' + memberID);
                //Startzeit für den aktuellen Tag festlegen
                const midnight = new Date();
                midnight.setHours(0, 0, 0, 0);
                const midnightTime = midnight.getTime(); //current date midnight

                //Startdate 21 Tage in die Vergangenheit legen -> Parameter days
                //Randbedingung: 21 Tage kein Statuswechsel
                const startDate = new Date(midnight);
                startDate.setDate(startDate.getDate() - days);

                const currentTime = dnow.getTime(); //current date current time
                //const dtDay = Math.round((currentTime - midnightTime)); //in ms

                let pr = 0;
                let ab = 0;
                let htmlHistory = this.HTML_HISTORY;
                const jsonHistory = [];

                //history data of the current day
                //let histData = await getHistoryData(member, midnightTime, currentTime, 5000);

                /*if (!histData) {
                    log('history of family member is null', 'info');
                }*/

                //const limit = histData.result.length*24*60*60*1000/(currentTime-midnightTime)*days+500;
                //log('Limit: ' + limit, 'info');
                const currentVal = await this.getStateAsync(memberID);
                const currentStateVal = currentVal?.val ?? newActive ?? false;
                const currentStateTs = currentVal?.lc ?? currentTime;
                const histData = await this.getHistoryData(
                    this.config.history,
                    memberID,
                    startDate.getTime(),
                    currentTime,
                    5000,
                );
                if (!histData || !Array.isArray(histData.result)) {
                    this.log.warn(`History of ${memberLabel} is empty`);
                    //await this.setStateChangedAsync(memberPath + '.presence', { val: !valPresence, ack: true });
                    //await this._sleep(1000);
                    //await this.setStateChangedAsync(memberPath + '.presence', { val: valPresence, ack: true });
                } else {
                    const cntHistData = histData.result.length;
                    //this.log.warn(memberID + ' cnt History:' + cntHistData);
                    let lastWert = null;

                    //calculation of presence and absence since
                    let t1 = currentTime;
                    let v1 = currentVal;
                    const historyArr = [];
                    const historyArrFiltered = [];

                    //Filtering short spikes
                    for (let ih = cntHistData - 1; ih > -1; ih--) {
                        const t2 = new Date(histData.result[ih].ts).getTime();
                        const v2 = histData.result[ih].val;
                        const dt2 = Math.round(t1 - t2);
                        if (dt2 > filterTime || v2 === true) {
                            if (lastWert === null) {
                                lastWert = v2;
                            }
                            historyArr.unshift(histData.result[ih]);
                        }
                        t1 = t2;
                    }

                    //Filtering double values
                    v1 = null;
                    for (let ih = 0; ih < historyArr.length; ih++) {
                        const v2 = historyArr[ih].val;
                        if (v1 !== v2) {
                            historyArrFiltered.unshift(historyArr[ih]);
                            v1 = v2;
                        }
                    }

                    if (historyArrFiltered.length === 0) {
                        const dayMinutes = Math.round((currentTime - midnightTime) / 60 / 1000);
                        const sinceMinutes = Math.round((currentTime - currentStateTs) / 60 / 1000);
                        const stateDate = dateFormat(new Date(currentStateTs), this.config.dateformat);
                        let comming = null;
                        let going = null;

                        this.log.debug(`No history entries in range for ${memberLabel}; using current state fallback`);

                        await this.setStateChangedAsync(`${memberPath}.presenceFiltered`, {
                            val: currentStateVal,
                            ack: true,
                            q: 0,
                        });
                        await this.setStateChangedAsync(`${memberPath}.present.since`, {
                            val: currentStateVal ? sinceMinutes : 0,
                            ack: true,
                        });
                        await this.setStateChangedAsync(`${memberPath}.absent.since`, {
                            val: currentStateVal ? 0 : sinceMinutes,
                            ack: true,
                        });
                        await this.setStateChangedAsync(`${memberPath}.present.sum_day`, {
                            val: currentStateVal ? dayMinutes : 0,
                            ack: true,
                        });
                        await this.setStateChangedAsync(`${memberPath}.absent.sum_day`, {
                            val: currentStateVal ? 0 : dayMinutes,
                            ack: true,
                        });

                        if (currentStateVal) {
                            comming = currentStateTs;
                            await this.setStateChangedAsync(`${memberPath}.comming`, {
                                val: new Date(comming).toString(),
                                ack: true,
                            });
                        } else {
                            going = currentStateTs;
                            await this.setStateChangedAsync(`${memberPath}.going`, {
                                val: new Date(going).toString(),
                                ack: true,
                            });
                        }

                        htmlHistory += this.createHTMLTableRow([
                            currentStateVal
                                ? '<div class="mdui-green-bg mdui-state mdui-card">anwesend</div>'
                                : '<div class="mdui-red-bg mdui-state mdui-card">abwesend</div>',
                            stateDate,
                        ]);
                        jsonHistory.push({
                            Active: currentStateVal,
                            Date: stateDate,
                        });
                        htmlHistory += this.HTML_END;

                        await this.setStateChangedAsync(`${memberPath}.history`, {
                            val: JSON.stringify(jsonHistory),
                            ack: true,
                        });
                        await this.setStateChangedAsync(`${memberPath}.historyHtml`, {
                            val: htmlHistory,
                            ack: true,
                        });

                        this.jsonTab.push({
                            Name: member,
                            Active: newActive,
                            Kommt: comming ? dateFormat(comming, this.config.dateformat) : '',
                            Geht: going ? dateFormat(going, this.config.dateformat) : '',
                        });
                        this.htmlTab += this.createHTMLTableRow([
                            member,
                            newActive
                                ? '<div class="mdui-green-bg mdui-state mdui-card">anwesend</div>'
                                : '<div class="mdui-red-bg mdui-state mdui-card">abwesend</div>',
                            comming ? dateFormat(comming, this.config.dateformat) : '',
                            going ? dateFormat(going, this.config.dateformat) : '',
                        ]);
                        return currentStateVal;
                    }

                    lastWert = historyArrFiltered[0].val;
                    //this.log.warn('last Wert ' + new Date( historyArrFiltered[0].ts) + ' ' +  lastWert);
                    if (memberRow.usefilter === true) {
                        if (newActive === true) {
                            lastWert = newActive;
                        }
                        await this.setStateChangedAsync(`${memberPath}.presenceFiltered`, { val: lastWert, ack: true });
                    } else {
                        await this.setStateChangedAsync(`${memberPath}.presenceFiltered`, {
                            val: newActive,
                            ack: true,
                        });
                    }
                    filteredActive = memberRow.usefilter === true ? lastWert : newActive;
                    //calculation of absence and presence this day
                    t1 = currentTime;
                    for (let ih = 0; ih < historyArrFiltered.length; ih++) {
                        const t2 = new Date(historyArrFiltered[ih].ts).getTime();
                        //this.log.warn('Date: ' + new Date(t2));
                        htmlHistory += this.createHTMLTableRow([
                            historyArrFiltered[ih].val
                                ? '<div class="mdui-green-bg mdui-state mdui-card">anwesend</div>'
                                : '<div class="mdui-red-bg mdui-state mdui-card">abwesend</div>',
                            dateFormat(t2, this.config.dateformat),
                        ]);
                        jsonHistory.push({
                            Active: historyArrFiltered[ih].val,
                            Date: dateFormat(new Date(historyArrFiltered[ih].ts), this.config.dateformat),
                        });

                        const wert = historyArrFiltered[ih].val;
                        const dt = Math.round(t1 - t2);
                        lastWert = wert;
                        if (t2 < midnightTime) {
                            break;
                        }
                        if (wert === true) {
                            pr = pr + dt;
                            //this.log.warn(ih + ' pr: ' + Math.round(pr/60/1000));
                        }
                        if (wert === false) {
                            ab = ab + dt;
                            //this.log.warn(ih + 'ab: ' + Math.round(ab/60/1000));
                        }
                        t1 = t2;
                    }
                    const dt = Math.round(t1 - midnightTime);
                    //const dtSum =  Math.round(currentTime - midnightTime);
                    lastWert === true ? (pr = pr + dt) : (ab = ab + dt);
                    //this.log.warn('pr: ' + Math.round(pr/60/1000));
                    //this.log.warn('ab: ' + Math.round(ab/60/1000));
                    //this.log.warn('day sum: ' + Math.round(dtSum/60/1000));

                    //calculation of comming and going and since
                    t1 = currentTime;
                    let flagBreak = false;
                    lastWert = currentStateVal;
                    let comming = null;
                    let going = null;

                    //const jsonHistory = [];
                    const valChanged = false;
                    for (let ih = 0; ih < historyArrFiltered.length; ih++) {
                        //this.log.warn('val: ' + historyArr[ih].val + ' ' + new Date(historyArr[ih].ts));
                        //jsonHistory.push ({'Active': historyArr[ih].val, 'Date': dateFormat(hTimhistoryArr[ih].ts, this.config.dateformat)});
                        const t2 = new Date(historyArrFiltered[ih].ts).getTime();
                        const wert = historyArrFiltered[ih].val;
                        //this.log.warn('Filtered: ' + new Date(t2) + ' ' + wert);
                        const dt = Math.round(currentTime - t2);
                        if (wert === true && comming === null) {
                            comming = t2;
                            await this.setStateChangedAsync(`${memberPath}.comming`, {
                                val: new Date(comming).toString(),
                                ack: true,
                            });
                            if (flagBreak === false) {
                                await this.setStateChangedAsync(`${memberPath}.present.since`, {
                                    val: Math.round(dt / 60 / 1000),
                                    ack: true,
                                });
                                await this.setStateChangedAsync(`${memberPath}.absent.since`, {
                                    val: Math.round(0 / 60 / 1000),
                                    ack: true,
                                });
                                flagBreak = true;
                            }
                            //this.log.warn('comming: ' + new Date(comming), 'info');
                        }
                        if (wert === false && going === null) {
                            going = t2;
                            await this.setStateChangedAsync(`${memberPath}.going`, {
                                val: new Date(going).toString(),
                                ack: true,
                            });
                            if (flagBreak === false) {
                                await this.setStateChangedAsync(`${memberPath}.absent.since`, {
                                    val: Math.round(dt / 60 / 1000),
                                    ack: true,
                                });
                                await this.setStateChangedAsync(`${memberPath}.present.since`, {
                                    val: Math.round(0 / 60 / 1000),
                                    ack: true,
                                });
                                flagBreak = true;
                            }
                            //this.log.warn('going: ' + new Date(going), 'info');
                        }
                        t1 = t2;
                    }
                    if (!valChanged) {
                        if (lastWert) {
                            comming = new Date(historyArrFiltered[0].ts).getTime();
                            going = new Date(historyArrFiltered[0].ts).getTime();
                        } else {
                            comming = new Date(historyArrFiltered[0].ts).getTime();
                            going = new Date(historyArrFiltered[0].ts).getTime();
                        }
                    }
                    await this.setStateChangedAsync(`${memberPath}.present.sum_day`, {
                        val: Math.round(pr / 60 / 1000),
                        ack: true,
                    });
                    await this.setStateChangedAsync(`${memberPath}.absent.sum_day`, {
                        val: Math.round(ab / 60 / 1000),
                        ack: true,
                    });
                    htmlHistory += this.HTML_END;
                    await this.setStateChangedAsync(`${memberPath}.history`, {
                        val: JSON.stringify(jsonHistory),
                        ack: true,
                    });
                    await this.setStateChangedAsync(`${memberPath}.historyHtml`, { val: htmlHistory, ack: true });

                    this.jsonTab.push({
                        Name: member,
                        Active: newActive,
                        Kommt: dateFormat(comming, this.config.dateformat),
                        Geht: dateFormat(going, this.config.dateformat),
                    });
                    this.htmlTab += this.createHTMLTableRow([
                        member,
                        newActive
                            ? '<div class="mdui-green-bg mdui-state mdui-card">anwesend</div>'
                            : '<div class="mdui-red-bg mdui-state mdui-card">abwesend</div>',
                        dateFormat(comming, this.config.dateformat),
                        dateFormat(going, this.config.dateformat),
                    ]);
                }
            }
        } else {
            this.log.warn(
                'New filter function: History is not enabled! Function was not used! Some datapoints were not calculated!',
            );
        }
        await this.setStateChangedAsync(`${memberPath}.presenceFiltered`, {
            val: filteredActive,
            ack: true,
            q: typeof filteredActive === 'boolean' ? 0 : 0x40,
        });
        return filteredActive;
    }

    async calcMemberAttributes(memberRow, index, newActive, dnow, presence) {
        try {
            const member = memberRow.familymember;
            const memberLabel = this.getFamilyMemberLabel(memberRow);
            let memberPath = '';
            let historyPath = '';
            let dPoint = null;
            if (this.config.compatibility === true) {
                memberPath = memberRow.group == '' ? member : `familyMembers.${memberRow.group}.${member}`;
                historyPath = memberRow.group == '' ? member : `familyMembers.${memberRow.group}.${member}.presence`;
                if (memberRow.group == '') {
                    dPoint = await this.getObjectAsync(`${this.namespace}` + `.${memberPath}`);
                } else {
                    dPoint = await this.getObjectAsync(`${this.namespace}` + `.${memberPath}.presence`);
                }
            } else {
                memberPath =
                    memberRow.group == '' ? `familyMembers.${member}` : `familyMembers.${memberRow.group}.${member}`;
                dPoint = await this.getObjectAsync(`${this.namespace}` + `.${memberPath}.presence`);
                historyPath =
                    memberRow.group == ''
                        ? `familyMembers.${member}.presence`
                        : `familyMembers.${memberRow.group}.${member}.presence`;
            }

            const midnight = new Date(); //Date of day change
            midnight.setHours(0, 0, 0);

            //let memberActive = false;
            let comming = null;
            let going = null;
            const curVal = await this.getStateAsync(`${memberPath}.presence`);
            if (curVal && curVal.val == null) {
                curVal.val = false;
            }
            if (curVal && curVal.val != null) {
                //calculation of '.since'
                const diff = Math.round((dnow.getTime() - new Date(curVal.lc).getTime()) / 1000 / 60);
                if (curVal.val == true) {
                    await this.setStateChangedAsync(`${memberPath}.present.since`, { val: diff, ack: true });
                    await this.setStateChangedAsync(`${memberPath}.absent.since`, { val: 0, ack: true });
                }
                if (curVal.val == false) {
                    await this.setStateChangedAsync(`${memberPath}.absent.since`, { val: diff, ack: true });
                    await this.setStateChangedAsync(`${memberPath}.present.since`, { val: 0, ack: true });
                }
                //analyse member presence

                await this.setStateChangedAsync(`${memberPath}.presence`, { val: newActive, ack: true });
                await this.setStateChangedAsync(`${memberPath}.presenceFiltered`, {
                    val: typeof newActive === 'boolean' ? newActive : null,
                    ack: true,
                    q: typeof newActive === 'boolean' ? 0 : 0x40,
                });
                //this.setStateIfNotEqual(memberPath + '.presence', { val: newActive, ack: true });
                if (memberRow.group == '' && this.config.compatibility === true) {
                    await this.setStateChangedAsync(memberPath, { val: newActive, ack: true });
                }
                //if ( memberRow.group== '' && this.config.compatibility === true) this.setStateIfNotEqual(memberPath, { val: newActive, ack: true });

                if (newActive == true) {
                    //member = true
                    //memberActive = true;
                    presence.one = true;
                    presence.allAbsence = false;
                    presence.presentCount += 1;
                    if (presence.presentMembers == '') {
                        presence.presentMembers += member;
                    } else {
                        presence.presentMembers += `, ${member}`;
                    }
                    if (curVal.val == false) {
                        //signal changing to true
                        this.log.info(`${memberLabel} presence changed: ${newActive ? 'present' : 'absent'}`);
                        await this.setStateChangedAsync(`${memberPath}.comming`, { val: dnow.toString(), ack: true });
                        comming = dnow;
                    }
                    if (curVal.val == null) {
                        this.log.warn('Member value is null! Value set to true');
                        if (memberRow.group == '' && this.config.compatibility === true) {
                            await this.setStateChangedAsync(memberPath, { val: true, ack: true });
                        }
                        await this.setStateChangedAsync(`${memberPath}.presence`, { val: true, ack: true });
                    }
                } else {
                    //member = false
                    presence.all = false;
                    presence.oneAbsence = true;
                    presence.absentCount += 1;
                    if (presence.absentMembers == '') {
                        presence.absentMembers += member;
                    } else {
                        presence.absentMembers += `, ${member}`;
                    }
                    if (curVal.val == true) {
                        //signal changing to false
                        this.log.info(`${memberLabel} presence changed: ${newActive ? 'present' : 'absent'}`);
                        await this.setStateChangedAsync(`${memberPath}.going`, { val: dnow.toString(), ack: true });
                        going = dnow;
                    }
                    if (curVal.val == null) {
                        this.log.warn('Member value is null! Value set to false');
                        if (memberRow.group == '' && this.config.compatibility === true) {
                            await this.setStateChangedAsync(memberPath, { val: false, ack: true });
                        }
                        await this.setStateChangedAsync(`${memberPath}.presence`, { val: false, ack: true });
                    }
                }
                presence.val = newActive;
                const comming1 = await this.getStateAsync(`${memberPath}.comming`);
                comming = comming !== null ? comming.toString() : comming1?.val;
                const going1 = await this.getStateAsync(`${memberPath}.going`);
                going = going !== null ? going.toString() : going1?.val;
                if (comming1?.val == null) {
                    comming = new Date(curVal.lc);
                    await this.setStateChangedAsync(`${memberPath}.comming`, { val: comming.toString(), ack: true });
                }
                if (going1?.val == null) {
                    going = new Date(curVal.lc);
                    await this.setStateChangedAsync(`${memberPath}.going`, { val: going.toString(), ack: true });
                }
                this.jsonTab.push({
                    Name: member,
                    Active: newActive,
                    Kommt: dateFormat(comming, this.config.dateformat),
                    Geht: dateFormat(going, this.config.dateformat),
                });
                //this.jsonTab += this.createJSONTableRow(index, ['Name', member, 'Active', newActive, 'Kommt', dateFormat(comming, this.config.dateformat), 'Geht', dateFormat(going, this.config.dateformat)]);
                this.htmlTab += this.createHTMLTableRow([
                    member,
                    newActive
                        ? '<div class="mdui-green-bg mdui-state mdui-card">anwesend</div>'
                        : '<div class="mdui-red-bg mdui-state mdui-card">abwesend</div>',
                    dateFormat(comming, this.config.dateformat),
                    dateFormat(going, this.config.dateformat),
                ]);
            } else {
                throw Error(`Object for ${memberLabel} does not exist!`);
            }

            if (presence != null) {
                //get history data
                let present = Math.round((dnow.getTime() - midnight.getTime()) / 1000 / 60); //time from midnight to now = max. present time
                let absent = 0;

                const end = new Date().getTime();
                const start = midnight.getTime();
                let lastVal = null;
                let lastValCheck = false;
                if (this.config.history != '' && this.historyAlive?.val === true) {
                    if (
                        dPoint &&
                        dPoint.common.custom != undefined &&
                        dPoint.common.custom[this.config.history]?.enabled == true
                    ) {
                        try {
                            const result = await this.getHistoryTable(this, memberLabel, historyPath, start, end);
                            if (!result) {
                                throw Error(`Cannot get history items for ${memberLabel}`);
                            }
                            let htmlHistory = this.HTML_HISTORY;
                            const jsonHistory = [];
                            let bfirstFalse = false;
                            let firstFalse = midnight;
                            this.log.debug(`History entries for ${memberLabel}: ${result.result.length}`);
                            //let cnt = 0;

                            let i = 0;
                            for (let iv = 0; iv < result.result.length; iv++) {
                                if (this.enabled == false) {
                                    break;
                                }
                                if (result.result[0].ts < result.result[result.result.length - 1].ts) {
                                    //Workaround for history sorting behaviour
                                    i = iv;
                                } else {
                                    i = result.result.length - iv - 1;
                                }
                                if (result.result[i].val != null) {
                                    //const hdate = dateFormat(new Date(result.result[i].ts), this.config.dateformat);
                                    const hTime = new Date(result.result[i].ts);
                                    htmlHistory += this.createHTMLTableRow([
                                        result.result[i].val
                                            ? '<div class="mdui-green-bg mdui-state mdui-card">anwesend</div>'
                                            : '<div class="mdui-red-bg mdui-state mdui-card">abwesend</div>',
                                        dateFormat(hTime, this.config.dateformat),
                                    ]);
                                    //jsonHistory += this.createJSONTableRow(cnt, ['Active', result.result[i].val, 'Date', dateFormat(hTime, this.config.dateformat)]);
                                    jsonHistory.push({
                                        Active: result.result[i].val,
                                        Date: dateFormat(hTime, this.config.dateformat),
                                    });
                                    //cnt += 1;
                                    if (hTime.getTime() >= midnight.getTime()) {
                                        if (lastVal == null) {
                                            //if no lastVal exists
                                            lastVal = presence.val;
                                            lastValCheck = true;
                                            this.log.debug(
                                                `No history item before this day is available for ${memberLabel}`,
                                            );
                                        } else {
                                            if (lastVal == false && lastValCheck == true) {
                                                absent = Math.round((hTime.getTime() - midnight.getTime()) / 1000 / 60);
                                                lastValCheck = false;
                                            }
                                            if (result.result[i].val == false) {
                                                if (bfirstFalse == false) {
                                                    firstFalse = new Date(result.result[i].ts);
                                                    bfirstFalse = true;
                                                }
                                            }
                                            if (result.result[i].val == true) {
                                                if (bfirstFalse == true) {
                                                    bfirstFalse = false;
                                                    absent += Math.round(
                                                        (hTime.getTime() - firstFalse.getTime()) / 1000 / 60,
                                                    );
                                                }
                                            }
                                        }
                                    } else {
                                        //this.log.debug('history lastVal ' + memb + ' ' + result.result[i].val + ' time: ' + hTime);
                                        lastVal = result.result[i].val;
                                        lastValCheck = true;
                                    }
                                }
                            }
                            if (bfirstFalse == true) {
                                bfirstFalse = false;
                                absent += Math.round((dnow - firstFalse.getTime()) / 1000 / 60);
                            }
                            present -= absent;

                            await this.setStateChangedAsync(`${memberPath}.present.sum_day`, {
                                val: present,
                                ack: true,
                            });
                            await this.setStateChangedAsync(`${memberPath}.absent.sum_day`, { val: absent, ack: true });

                            htmlHistory += this.HTML_END;
                            await this.setStateChangedAsync(`${memberPath}.history`, {
                                val: JSON.stringify(jsonHistory),
                                ack: true,
                            });
                            await this.setStateChangedAsync(`${memberPath}.historyHtml`, {
                                val: htmlHistory,
                                ack: true,
                            });
                        } catch (err) {
                            throw Error(err);
                        }
                    } else {
                        this.log.info(`History for ${memberLabel} is not enabled`);
                    }
                } else {
                    //history enabled
                    await this.setStateChangedAsync(`${memberPath}.history`, { val: 'disabled', ack: true });
                    await this.setStateChangedAsync(`${memberPath}.historyHtml`, { val: 'disabled', ack: true });
                    await this.setStateChangedAsync(`${memberPath}.present.sum_day`, { val: -1, ack: true });
                    await this.setStateChangedAsync(`${memberPath}.absent.sum_day`, { val: -1, ack: true });
                }
            } else {
                this.log.warn(`Cannot get active state for ${memberLabel}`);
            }
            return presence;
        } catch (error) {
            this.errorHandler(error, 'calcMemberAttributes: ');
        }
    }

    async getMemberPropertiesFromFBDevices(memberRow) {
        try {
            const hosts = this.hosts;
            if (!hosts) {
                return null;
            }

            const { familymember, group, usage, devicename, ipaddress, macaddress } = memberRow;
            const memberPath = this.config.compatibility
                ? group === ''
                    ? familymember
                    : `familyMembers.${group}.${familymember}`
                : group === ''
                  ? `familyMembers.${familymember}`
                  : `familyMembers.${group}.${familymember}`;

            const items = hosts.filter(item => {
                switch (usage) {
                    case 'Hostname':
                        return item.hn === devicename;
                    case 'IP':
                        return item.ip === ipaddress;
                    default:
                        return item.mac === macaddress;
                }
            });

            //speed property
            const speed = items.length > 0 ? (items.find(item => item.active === true) || items[0]).speed : 0;

            await this.setStateChangedAsync(`${memberPath}.speed`, {
                val: Number.parseInt(String(speed), 10),
                ack: true,
            });

            //link property
            const link = await this.findStateInStructure(`${this.namespace}.fb-devices.${devicename}`, 'link');
            await this.setStateChangedAsync(`${memberPath}.link`, { val: link, ack: true });
        } catch (error) {
            this.errorHandler(error, 'getMemberPropertiesFromFBDevices: ');
        }
    }

    // Funktion zum Suchen des Zustands in der Objektstruktur
    async findStateInStructure(startObjekt, gesuchterZustandsname) {
        try {
            const device = startObjekt.replace('.familyMembers', '');
            const pattern = `${device}.*`;
            // Durchlaufe alle States im System, die zum Adapter gehören
            const states = await this.getStatesAsync(pattern);
            for (const id in states) {
                if (Object.prototype.hasOwnProperty.call(states, id)) {
                    const stateObj = states[id];
                    if (id.includes(gesuchterZustandsname) && stateObj.val) {
                        return stateObj.val;
                    }
                }
            }
            return '';
        } catch (error) {
            this.errorHandler(error, 'findStateInStructure: ');
            return '';
        }
    }

    async checkPresence(trigger) {
        try {
            const dnow = new Date(); //Actual date and time for comparison
            if (this.Fb && this.Fb.GETPATH === true) {
                //use of device list for presence if supported
                await this.Fb.getDeviceList();
                await this.getAllFbObjects();
            }

            const membersFiltered = this.config.familymembers.filter(x => x.enabled == true); //only enabled members
            const memberValues = []; //array for temporary values -> for filtering
            const filteringNeeded = [];
            //get presence from all members
            for (let m = 0; m < membersFiltered.length; m++) {
                const group = membersFiltered[m].group;
                const memberRow = membersFiltered[m]; //Row from family members table
                const member = memberRow.familymember;
                let memberPath = '';
                if (this.config.compatibility === true) {
                    memberPath = group == '' ? '' : `familyMembers.${group}.`;
                } else {
                    memberPath = group == '' ? 'familyMembers.' : `familyMembers.${group}.`;
                }
                const activeOld = this.getAdapterState(`${memberPath + member}.presence`);
                const activeNew = await this.getActive(memberRow);
                if (
                    activeNew === false &&
                    activeOld != activeNew &&
                    memberRow.usefilter === true &&
                    !this.config.newfilter
                ) {
                    filteringNeeded.push({
                        oldVal: activeOld,
                        newVal: activeNew,
                        member: member,
                        memberPath: memberPath,
                        memberRow: memberRow,
                        group: group,
                    });
                }
                memberValues.push({
                    oldVal: activeOld,
                    newVal: activeNew,
                    member: member,
                    memberPath: memberPath,
                    memberRow: memberRow,
                    group: group,
                });
            }
            if (filteringNeeded.length > 0) {
                await this._sleep(this.config.delay * 1000);
                if (this.Fb && this.Fb.GETPATH === true) {
                    await this.Fb.getDeviceList();
                    await this.getAllFbObjects();
                }
                for (let f = 0; f < filteringNeeded.length; f++) {
                    //loop over family members which are false
                    if (this.enabled == false) {
                        break;
                    } //cancel if disabled over unload
                    const memberRow = filteringNeeded[f].memberRow; //Row from family members table
                    const activeNew = await this.getActive(memberRow);
                    const ind = memberValues.findIndex(
                        x =>
                            x.member == memberRow.familymember &&
                            JSON.stringify(x.memberRow) == JSON.stringify(memberRow),
                    );
                    if (ind !== -1) {
                        memberValues[ind].newVal = activeNew;
                    }
                }
            }

            const familyGroups = this.removeDuplicates(membersFiltered); //family groups without duplicates
            const allFilteredMembers = [];
            for (let g = 0; g < familyGroups.length; g++) {
                if (!this.enabled) {
                    break;
                } //cancel if disabled over unload
                const group = familyGroups[g];
                const groupMembers = memberValues.filter(x => x.group == group);
                let memberPath = '';
                if (this.config.compatibility === true) {
                    memberPath = group == '' ? '' : `familyMembers.${group}.`;
                } else {
                    memberPath = group == '' ? 'familyMembers.' : `familyMembers.${group}.`;
                }

                this.jsonTab = [];
                this.htmlTab = this.HTML;
                const presence = {
                    val: null,
                    all: true,
                    one: false,
                    presentMembers: '',
                    absentMembers: '',
                    allAbsence: true,
                    oneAbsence: false,
                    presentCount: 0,
                    absentCount: 0,
                };
                const filteredMembers = [];
                for (let k = 0; k < groupMembers.length; k++) {
                    //loop over enabled family members
                    if (!this.enabled) {
                        break;
                    } //cancel if disabled over unload
                    const memberRow = groupMembers[k].memberRow; //Row from family members table
                    let filteredActive = null;
                    if (this.Fb && this.Fb.GETBYMAC == true) {
                        //member enabled in configuration settings and service is supported
                        const newActive = groupMembers[k].newVal;
                        if (trigger === true) {
                            this.log.info(
                                `triggerPresence: ${this.getFamilyMemberLabel(memberRow)} state ${newActive}`,
                            );
                        }
                        if (newActive != null && !this.config.newfilter) {
                            await this.calcMemberAttributes(memberRow, k, newActive, dnow, presence);
                            filteredActive = newActive;
                        }
                        if (newActive != null && this.config.newfilter) {
                            filteredActive = await this.calcMemberAttributesNew(
                                memberRow,
                                k,
                                newActive,
                                dnow,
                                presence,
                            );
                        }
                        if (newActive != null) {
                            this.getMemberPropertiesFromFBDevices(memberRow);
                        }
                    }
                    const filteredMember = { name: memberRow.familymember, present: filteredActive };
                    filteredMembers.push(filteredMember);
                    allFilteredMembers.push(filteredMember);
                }
                if (!this.enabled) {
                    break;
                } //cancel if disabled over unload

                //group states
                this.htmlTab += this.HTML_END;
                await this.setStateChangedAsync(`${memberPath}json`, { val: JSON.stringify(this.jsonTab), ack: true });
                await this.setStateChangedAsync(`${memberPath}html`, { val: this.htmlTab, ack: true });
                await this.setStateChangedAsync(`${memberPath}presenceAll`, { val: presence.all, ack: true });
                await this.setStateChangedAsync(`${memberPath}absenceAll`, { val: presence.allAbsence, ack: true });
                await this.setStateChangedAsync(`${memberPath}presence`, { val: presence.one, ack: true });
                await this.setStateChangedAsync(`${memberPath}absence`, { val: presence.oneAbsence, ack: true });
                await this.setStateChangedAsync(`${memberPath}absentMembers`, {
                    val: presence.absentMembers,
                    ack: true,
                });
                await this.setStateChangedAsync(`${memberPath}presentMembers`, {
                    val: presence.presentMembers,
                    ack: true,
                });
                await this.setStateChangedAsync(`${memberPath}presentCount`, { val: presence.presentCount, ack: true });
                await this.setStateChangedAsync(`${memberPath}absentCount`, { val: presence.absentCount, ack: true });
                if (group !== '') {
                    await filteredPresence.publish(this, memberPath, filteredMembers);
                }
            }

            if (this.enabled) {
                const globalPrefix = this.config.compatibility === true ? '' : 'familyMembers.';
                await filteredPresence.publish(this, globalPrefix, allFilteredMembers);
            }

            //membersFiltered = null;
            //familyGroups = null;
            return true;
        } catch (error) {
            this.errorHandler(error, 'checkPresence: ');
        }
    }

    removeDuplicates(array) {
        const a = [];
        array.map(x => {
            if (!a.includes(x.group)) {
                a.push(x.group);
            }
        });
        return a;
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    /**
     * @param [options] - adapter options
     */
    module.exports = options => new FbCheckpresence(options);
} else {
    // otherwise start the instance directly
    new FbCheckpresence();
}
