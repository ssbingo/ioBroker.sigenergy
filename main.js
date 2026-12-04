'use strict';

/*
 * ioBroker Sigenergy Adapter
 * Modbus TCP/RTU adapter for Sigenergy solar energy systems
 * Protocol: Sigenergy Modbus V2.9
 */

const utils = require('@iobroker/adapter-core');
const ModbusConnection = require('./lib/modbus');
const StatisticsCalculator = require('./lib/statistics');
const { SigenCloudClient, settingsFingerprint } = require('./lib/sigenCloud');
const {
    PLANT_READ_REGISTERS,
    INVERTER_READ_REGISTERS,
    DC_CHARGER_READ_REGISTERS,
    AC_CHARGER_READ_REGISTERS,
    PSS_READ_REGISTERS,
    PID_READ_REGISTERS,
    ESS_PREHEATING_WRITE_REGISTERS,
    PLANT_WRITE_REGISTERS,
    INVERTER_WRITE_REGISTERS,
    DC_CHARGER_WRITE_REGISTERS,
    AC_CHARGER_WRITE_REGISTERS,
    PSS_WRITE_REGISTERS,
    PID_WRITE_REGISTERS,
    RUNNING_STATES,
    EMS_WORK_MODES,
    REMOTE_EMS_MODES,
    DC_CHARGER_RUNNING_STATES,
} = require('./lib/registers');
const { buildReadGroups, readRegisterGroups, filterByProtocolVersion } = require('./lib/readGroups');
const { registerUsedResource } = require('./lib/usedResources');
const adapterVersion = require('./package.json').version;

/**
 * Device capability map — single source of truth, derived from the footnotes
 * of the official Sigenergy Modbus Protocol V2.9:
 * - ESS:            SigenStor, Sigen Hybrid, Sigen PV M1-HYB (note 1, ch. 5.2)
 * - DC Charger:     SigenStor, Sigen Hybrid (note, ch. 5.3)
 * - Grid Code:      SigenStor, Sigen Hybrid (note 2, ch. 5.2.4)
 * - ESS Preheating: Sigen PV M1-HYA/HYB (note 1, ch. 5.2.3)
 * - PCC PF:         Sigen PV M1-HYB (note 2, ch. 5.2.1)
 * 'plant' = device speaks the plant-level register set on slave 247.
 * essForced = battery is an integral part of the device (all-in-one stack).
 */
const DEVICE_CAPABILITIES = {
    sigenstor: {
        label: 'SigenStor (all-in-one ESS)',
        plant: true,
        ess: true,
        essForced: true,
        dcCharger: true,
        gridCode: true,
        essPreheating: false,
        pccPowerFactor: false,
    },
    sigenhybrid: {
        label: 'Sigen Hybrid (hybrid inverter, optional battery)',
        plant: true,
        ess: true,
        essForced: false,
        dcCharger: true,
        gridCode: true,
        essPreheating: false,
        pccPowerFactor: false,
    },
    m1hyb: {
        label: 'Sigen PV M1-HYB (commercial hybrid series)',
        plant: true,
        ess: true,
        essForced: false,
        dcCharger: false,
        gridCode: false,
        essPreheating: true,
        pccPowerFactor: true,
    },
    pvinverter: {
        label: 'Sigen PV / PV Max (PV-only inverter)',
        plant: true,
        ess: false,
        essForced: false,
        dcCharger: false,
        gridCode: false,
        essPreheating: false,
        pccPowerFactor: false,
    },
};

/** Model-string (register 30500) → deviceType mapping, most specific first */
const MODEL_TYPE_PATTERNS = [
    { re: /M1[\s-]?HY[AB]/i, type: 'm1hyb' },
    { re: /SigenStor/i, type: 'sigenstor' },
    { re: /Hybrid/i, type: 'sigenhybrid' },
    { re: /PG\s*Controller/i, type: 'sigenhybrid' },
    { re: /PV\s*Max|Sigen\s*PV/i, type: 'pvinverter' },
];

const ENUM_STATES_MAP = {
    'plant.emsWorkMode': EMS_WORK_MODES,
    'plant.runningState': RUNNING_STATES,
    'dcCharger.runningState': DC_CHARGER_RUNNING_STATES,
    'plant.control.remoteEmsMode': REMOTE_EMS_MODES,
};

class Sigenergy extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
     */
    constructor(options) {
        super({
            ...options,
            name: 'sigenergy',
        });

        this.modbus = null;
        this.stats = new StatisticsCalculator();
        this._pollTimer = null;
        this._currentData = {};
        this._objectsCreated = false;
        // Shutdown guard — set to true in onUnload so pending async operations
        // (modbus reads, scans, setTimeout-chains) can abort gracefully instead of
        // calling setStateAsync on a stopped adapter.
        this._stopped = false;
        this._controlRegistersRead = false;
        this._protocolDetected = false;
        this._protocolVersion = 0;
        this._emergencyWasOffGrid = false;
        this._emergencyStabilityTimer = null;
        this._emergencySwitchCount = 0;
        this._protoDetectWarnLogged = false;
        this._modelVerified = false;
        this._pvStringCount = 0;
        this._essPreheatingUnsupported = false;
        // Per section: register addresses the device rejected (excluded from
        // polling) and group start addresses whose read error was already logged.
        this._unsupportedRegisters = {};
        this._readErrorLogged = {};
        this._sinceSkipLogged = {};
        // SigenMicro via the Sigenergy cloud (optional)
        this.cloud = null;
        this._cloudTimer = null;
        /** @type {import('./lib/sigenCloud').MicroDevice[]|null} */
        this._cloudDevices = null;
        this._cloudDiscoveredAt = 0;
        this._cloudBackoff = 0;
        this._cloudLastError = '';
        this._cloudIntervalSec = 300;
        this._cloudObjectsCreated = new Set();
        /** timestamp (ms) of the last login test from the admin page */
        this._cloudLastTest = 0;

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * Adapter started
     */
    async onReady() {
        this.log.info(`Sigenergy adapter v${adapterVersion} starting...`);

        // ── Device type resolution (strict either/or per instance) ──────────
        // Migration: instances configured before v2.4.0 have no deviceType.
        // Derive it from the legacy component flags and ask the user to review.
        let deviceType = this.config.deviceType;
        if (String(deviceType) === 'sigenmicroOnly') {
            // Removed in v3.4.0: SigenMicro micro-inverters are not part of the Sigenergy
            // Modbus protocol (V2.9) and cannot be read via Modbus at all.
            this.log.error(
                "Device type 'SigenMicro only' is no longer supported: SigenMicro micro-inverters " +
                    'communicate via WLAN/cloud only and are not part of the Sigenergy Modbus protocol. ' +
                    'Please delete this instance or point it to a SigenStor / Sigen Hybrid / Sigen PV system.',
            );
            await this.setStateAsync('info.connection', { val: false, ack: true });
            return;
        }
        if (!deviceType || !DEVICE_CAPABILITIES[deviceType]) {
            deviceType = 'sigenstor';
            this.log.info(
                `No device type configured — derived '${deviceType}' from legacy component settings. ` +
                    'Please review and save the adapter configuration (Components tab).',
            );
        }
        this._deviceType = deviceType;
        this._caps = DEVICE_CAPABILITIES[deviceType];
        this.log.info(`Device type: ${deviceType} (${this._caps.label})`);

        // ── Sanitize component flags against device capabilities ────────────
        // The admin UI already enforces these rules; this is the belt-and-braces
        // layer for hand-edited configs and migrated instances. Runtime only —
        // the stored configuration is never modified by the adapter.
        if (this._caps.essForced && !this.config.hasBattery) {
            this.log.info(`'${deviceType}' has an integral battery — enabling ESS registers`);
            this.config.hasBattery = true;
        }
        if (!this._caps.ess && this.config.hasBattery) {
            this.log.warn(`'${deviceType}' does not support ESS — ignoring 'Battery / ESS' setting`);
            this.config.hasBattery = false;
        }
        if (!this._caps.dcCharger && this.config.hasDcCharger) {
            this.log.warn(`'${deviceType}' does not support a DC charger — ignoring 'DC Charger' setting`);
            this.config.hasDcCharger = false;
        }
        if (!this._caps.gridCode && this.config.enableGridCode) {
            this.log.warn(`'${deviceType}' does not support grid code registers — ignoring 'Grid Code' setting`);
            this.config.enableGridCode = false;
        }
        if (!this._caps.essPreheating && this.config.enableEssPreheating) {
            this.log.warn(`'${deviceType}' does not support ESS preheating — ignoring 'ESS Preheating' setting`);
            this.config.enableEssPreheating = false;
        }
        this.log.debug(
            `[onReady] Config: connectionType=${this.config.connectionType}, ` +
                `host=${this.config.tcpHost}:${this.config.tcpPort}, ` +
                `plantId=${this.config.plantId || 247}, inverterId=${this.config.inverterId || 1}, ` +
                `pollInterval=${this.config.pollInterval}ms, timeout=${this.config.timeout}ms`,
        );
        this.log.debug(
            `Components: battery=${this.config.hasBattery}, pv=${this.config.hasPv}, ` +
                `acCharger=${this.config.hasAcCharger}, dcCharger=${this.config.hasDcCharger}`,
        );
        this.log.debug(
            `V2.x features: smartLoads=${this.config.enableSmartLoads}, ` +
                `cumulativeEnergy=${this.config.enableCumulativeEnergy}, ` +
                `gridCode=${this.config.enableGridCode}, ` +
                `pss=${this.config.enablePss}, pid=${this.config.enablePid}, ` +
                `essPreheating=${this.config.enableEssPreheating}`,
        );
        await this.setStateAsync('info.connection', { val: false, ack: true });

        // Migration: remove visWidgets from adapter object if present from older versions.
        // Uses extendForeignObjectAsync (merge) instead of setForeignObjectAsync (overwrite)
        // to avoid racing with concurrent config changes from the admin UI.
        try {
            const adapterObj = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
            if (adapterObj && adapterObj.common && adapterObj.common.visWidgets) {
                this.log.info('Migration: removing legacy visWidgets from adapter object');
                await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, {
                    common: {
                        visWidgets: null,
                        restartAdapters: null,
                    },
                });
                this.log.info('Migration complete: visWidgets removed');
            }
        } catch (e) {
            this.log.warn(`Migration warning (visWidgets cleanup): ${e.message}`);
        }

        // Create Modbus connection
        this.modbus = new ModbusConnection(this.config, {
            debug: msg => this.log.debug(msg),
            info: msg => this.log.info(msg),
            warn: msg => this.log.warn(msg),
            error: msg => this.log.error(msg),
            setTimeout: (fn, ms) => this.setTimeout(fn, ms),
            clearTimeout: t => this.clearTimeout(t),
        });

        // Create all objects first
        await this._createObjects();
        if (this._stopped) {
            return;
        }

        // Restore today's accumulated statistics from the last persisted state
        // values, so a restart mid-day does not reset them to zero / current.
        await this._restoreDayStats();

        // Connect and start polling
        await this._connectAndPoll();

        // Emergency switching — initial state check (like the JS script behaviour)
        if (this.config.hasEmergencyGateway && this._caps && this._caps.plant) {
            await this._emergencyInit();
        }

        // SigenMicro micro-inverters via the Sigenergy cloud (independent of Modbus)
        if (this.config.cloudEnabled) {
            await this._cloudStart();
        }
    }

    /**
     * Connect and start the polling loop
     */
    async _connectAndPoll() {
        if (this._stopped) {
            return;
        }
        const target =
            this.config.connectionType === 'serial'
                ? this.config.serialPort
                : `${this.config.tcpHost}:${this.config.tcpPort}`;
        this.log.info(`Connecting to ${this.config.connectionType === 'serial' ? 'serial' : 'TCP'} ${target}...`);
        const connected = await this.modbus.connect();
        if (this._stopped) {
            return;
        }
        if (connected) {
            this.log.info(`Successfully connected to ${target}`);
            if (this.config.connectionType !== 'tcp') {
                // Modbus RTU: the serial port is open now. Modbus TCP is a client connection and occupies no local port.
                registerUsedResource(this, 'serialPort', {
                    port: this.config.serialPort,
                    baudRate: this.config.serialBaudRate || 9600,
                }).catch(() => {});
            }
            await this.setStateAsync('info.connection', { val: true, ack: true });
            this._startPolling();
        } else {
            // Note: individual failure messages are deduplicated inside modbus.connect().
            // We still log the retry intent once per attempt, but at DEBUG level after the
            // first failure so we do not flood the log during a long outage.
            this.log.debug(`Connection to ${target} failed — retrying in 30 seconds`);
            await this.setStateAsync('info.connection', { val: false, ack: true });
            this._pollTimer = this.setTimeout(() => {
                this._connectAndPoll();
            }, 30000);
        }
    }

    /**
     * Start the polling loop using setTimeout (not setInterval) to prevent
     * overlapping poll cycles when Modbus requests take longer than the interval.
     * Poll interval is clamped to [5 000 ms … 300 000 ms] (5 s – 5 min).
     */
    _startPolling() {
        if (this._stopped) {
            return;
        }
        const MIN_INTERVAL = 5_000;
        const MAX_INTERVAL = 300_000;
        const raw = this.config.pollInterval || 10_000;
        this._pollInterval = Math.max(MIN_INTERVAL, Math.min(MAX_INTERVAL, raw));
        if (this._pollInterval !== raw) {
            this.log.warn(`[poll] configured interval ${raw} ms out of range — clamped to ${this._pollInterval} ms`);
        }
        this.log.info(`Starting polling every ${this._pollInterval} ms`);
        // Run first cycle immediately, subsequent cycles are scheduled by _scheduleNextPoll()
        this._poll();
    }

    /**
     * Schedule the next poll cycle via setTimeout.
     * Called at the end of each _poll() cycle so only one cycle runs at a time.
     */
    _scheduleNextPoll() {
        if (this._stopped) {
            return;
        }
        if (this._pollTimer) {
            this.clearTimeout(this._pollTimer);
        }
        this._pollTimer = this.setTimeout(() => {
            this._poll();
        }, this._pollInterval);
    }

    /**
     * Main polling function - reads all registers
     */
    async _poll() {
        if (this._stopped) {
            return;
        }
        if (!this.modbus || !this.modbus.connected) {
            // Deduplicate: only log the "skipping poll" message once per outage.
            if (!this._pollWarnLogged) {
                this.log.warn('Not connected, skipping poll — attempting reconnect in 5 seconds');
                this._pollWarnLogged = true;
            } else {
                this.log.debug('Still not connected — waiting for reconnect cycle');
            }
            await this.setStateAsync('info.connection', { val: false, ack: true });
            if (this._pollTimer) {
                this.clearTimeout(this._pollTimer);
                this._pollTimer = null;
            }
            this._pollTimer = this.setTimeout(() => this._connectAndPoll(), 5000);
            return;
        }

        const _pollStart = Date.now();
        this.log.debug('[poll] cycle started');

        try {
            if (this._caps.plant) {
                if (!this._protocolDetected) {
                    // Only latch the flag if detection was conclusive (no transport
                    // errors). Otherwise retry on the next poll cycle.
                    this._protocolDetected = await this._detectProtocolLevel();
                }
                // Read the control registers after the protocol detection, so
                // registers newer than the detected protocol level are skipped.
                if (!this._controlRegistersRead) {
                    await this._readControlRegisters();
                    this._controlRegistersRead = true;
                }
                if (!this._modelVerified) {
                    await this._verifyModelType();
                }

                const _t0 = Date.now();
                await this._readPlant();
                if (this._stopped) {
                    return;
                }
                this.log.debug(`[poll] plant read in ${Date.now() - _t0} ms`);
                await this._readInverter();
                if (this._stopped) {
                    return;
                }
                this._applyPvStringCount();
            }

            if (this.config.hasAcCharger) {
                await this._readAcCharger();
                if (this._stopped) {
                    return;
                }
            }
            if (this.config.hasDcCharger) {
                await this._readDcCharger();
                if (this._stopped) {
                    return;
                }
            }
            if (this.config.enablePss) {
                await this._readPss();
                if (this._stopped) {
                    return;
                }
            }
            if (this.config.enablePid) {
                await this._readPid();
                if (this._stopped) {
                    return;
                }
            }
            if (this.config.enableEssPreheating) {
                await this._readEssPreheating();
                if (this._stopped) {
                    return;
                }
            }

            if (this._caps.plant) {
                await this._updateStatistics();
                await this._updatePvStringPowers();
            }

            await this.setStateAsync('info.connection', { val: true, ack: true });
            // Successful cycle — reset dedup flags so next outage logs at ERROR level again.
            this._pollErrorKey = null;
            this._pollWarnLogged = false;
            this.log.debug(`[poll] cycle completed in ${Date.now() - _pollStart} ms`);
        } catch (err) {
            // Deduplicate: first occurrence — ERROR (visible + Sentry-worthy).
            // Identical subsequent errors — DEBUG, so a broken network does not flood the log.
            const key = `poll:${err.code || err.message}`;
            if (this._pollErrorKey !== key) {
                this.log.error(`Poll error: ${err.message}`);
                this._pollErrorKey = key;
            } else {
                this.log.debug(`Poll error (repeated): ${err.message}`);
            }
            await this.setStateAsync('info.connection', { val: false, ack: true });
            // Actively close the half-broken socket instead of only flipping the flag —
            // modbus-serial can leave the TCP connection in a partially open state after
            // a timeout, which would cause all subsequent reads to fail until we reconnect.
            try {
                await this.modbus.disconnect();
            } catch {
                // ignore disconnect errors during error cleanup
            }
        } finally {
            this._scheduleNextPoll();
        }
    }

    /**
     * Read plant-level registers
     */
    /**
     * Check whether a register definition is active for the configured
     * device type (models gating) and component flags (feature gating).
     * Registers carrying pvIndex > 4 additionally require the detected
     * PV string count (register 31025) to cover them.
     *
     * @param {object} reg - Register definition
     * @returns {boolean} true if the register should be created/read
     */
    _regActive(reg) {
        if (reg.models && !reg.models.includes(this._deviceType)) {
            return false;
        }
        if (reg.feature && !this.config[reg.feature]) {
            return false;
        }
        if (reg.pvIndex && reg.pvIndex > 4 && reg.pvIndex > (this._pvStringCount || 4)) {
            return false;
        }
        return true;
    }

    /**
     * Read the input registers of one section (plant, inverter, acCharger,
     * dcCharger, pss, pid) in grouped FC04 requests. If the device rejects a
     * whole group, its registers are read one by one and only the rejected
     * ones are excluded from further polls (see lib/readGroups.js).
     *
     * @param {string} section - Section name (log tag, key for the unsupported-register bookkeeping)
     * @param {number} slaveId - Modbus slave id
     * @param {object[]} registers - Register definitions
     * @param {number} batchSize - Maximum registers per request
     * @param {boolean} [holding] - Read holding registers (FC03) instead of input registers (FC04)
     * @returns {Promise<void>} resolves when the section was read
     */
    async _readRegisterGroups(section, slaveId, registers, batchSize, holding = false) {
        if (!this._unsupportedRegisters[section]) {
            this._unsupportedRegisters[section] = new Set();
            this._readErrorLogged[section] = new Set();
        }
        // Skip registers introduced in a newer protocol version than the one
        // detected on the device (reg.since, only once detection succeeded).
        const { active, skipped } = filterByProtocolVersion(registers, this._protocolVersion);
        registers = active;
        if (skipped.length > 0 && !this._sinceSkipLogged[section]) {
            this._sinceSkipLogged[section] = true;
            const list = skipped.map(r => `${r.addr} (${r.name}, V${r.since})`).join(', ');
            this.log.info(
                `[${section}] ${skipped.length} register(s) require a newer protocol version than detected ` +
                    `(V${this._protocolVersion}) and are not polled: ${list}`,
            );
        }
        this.log.debug(`Reading ${section} (slaveId=${slaveId})`);
        await readRegisterGroups({
            section,
            registers,
            batchSize,
            unsupported: this._unsupportedRegisters[section],
            errorLogged: this._readErrorLogged[section],
            read: (addr, qty) =>
                holding
                    ? this.modbus.readHoldingRegisters(slaveId, addr, qty)
                    : this.modbus.readInputRegisters(slaveId, addr, qty),
            process: (group, raw) => this._processReadGroup(group, raw, section),
            sleep: ms => this._sleep(ms),
            isStopped: () => this._stopped,
            log: this.log,
        });
    }

    async _readPlant() {
        const plantId = this.config.plantId || 247;
        const activeRegs = PLANT_READ_REGISTERS.filter(r => this._regActive(r));
        await this._readRegisterGroups('plant', plantId, activeRegs, 120);
    }

    /**
     * Read inverter registers
     */
    async _readInverter() {
        const inverterId = this.config.inverterId || 1;
        const activeRegs = INVERTER_READ_REGISTERS.filter(r => this._regActive(r));
        await this._readRegisterGroups('inverter', inverterId, activeRegs, 60);
    }

    /**
     * Read AC Charger registers
     */
    async _readAcCharger() {
        const acChargerId = this.config.acChargerId || 2;
        await this._readRegisterGroups('acCharger', acChargerId, AC_CHARGER_READ_REGISTERS, 30);
    }

    /**
     * Read DC Charger registers (via inverter slave)
     */
    async _readDcCharger() {
        const inverterId = this.config.inverterId || 1;
        await this._readRegisterGroups('dcCharger', inverterId, DC_CHARGER_READ_REGISTERS, 10);
    }

    async _readPss() {
        const pssId = this.config.pssSlaveId || 5;
        await this._readRegisterGroups('pss', pssId, PSS_READ_REGISTERS, 50);
    }

    async _readPid() {
        const pidId = this.config.pidSlaveId || 6;
        await this._readRegisterGroups('pid', pidId, PID_READ_REGISTERS, 50);
    }

    async _readEssPreheating() {
        if (this._essPreheatingUnsupported) {
            this.log.debug(
                '[essPreheating] Skipping — registers not supported by device (disable in adapter settings)',
            );
            return;
        }
        const plantId = this.config.plantId || 247;
        const batchSize = 50;
        const { active, skipped } = filterByProtocolVersion(ESS_PREHEATING_WRITE_REGISTERS, this._protocolVersion);
        if (active.length === 0 && skipped.length > 0) {
            this.log.debug(
                `[essPreheating] Skipping — registers require protocol V2.9, detected V${this._protocolVersion}`,
            );
            return;
        }
        const groups = this._buildReadGroups(active, batchSize);
        this.log.debug(`Reading ESS Preheating (slaveId=${plantId}): ${groups.length} group(s)`);

        let failCount = 0;
        for (const group of groups) {
            if (this._stopped) {
                return;
            }
            try {
                this.log.debug(`[essPreheating] FC03 addr=${group.startAddr} qty=${group.totalQty}`);
                const raw = await this.modbus.readHoldingRegisters(plantId, group.startAddr, group.totalQty);
                await this._processReadGroup(group, raw, 'essPreheating');
                await this._sleep(100);
            } catch (err) {
                failCount++;
                this.log.debug(`[essPreheating] read error at ${group.startAddr}: ${err.message}`);
            }
        }
        if (failCount === groups.length && groups.length > 0) {
            this._essPreheatingUnsupported = true;
            this.log.warn(
                'ESS Preheating: all register groups failed (Modbus exception 2 — device does not support these registers). ' +
                    'Polling disabled for this session. Disable "ESS Preheating" in adapter settings to suppress this message.',
            );
        }
    }

    /**
     * Verify the configured device type against the real hardware by
     * reading the model-type string (register 30500). One-time per
     * adapter run, non-fatal — a mismatch only produces a warning so the
     * user can correct the configuration.
     */
    async _verifyModelType() {
        const inverterId = this.config.inverterId || 1;
        let model = null;
        try {
            const raw = await this.modbus.readInputRegisters(inverterId, 30500, 15);
            const parsed = ModbusConnection.parseValue(raw, 'STRING', null);
            model = typeof parsed === 'string' ? parsed.trim() : null;
        } catch (err) {
            this.log.debug(`[modelVerify] could not read model type (30500): ${err.message} — retry next cycle`);
            return;
        }
        this._modelVerified = true;
        if (!model) {
            this.log.debug('[modelVerify] empty model string — verification skipped');
            return;
        }
        await this.setStateAsync('info.modelType', { val: model, ack: true });

        const match = MODEL_TYPE_PATTERNS.find(p => p.re.test(model));
        if (!match) {
            this.log.info(`[modelVerify] unknown model '${model}' — cannot verify configured device type`);
            return;
        }
        if (match.type === this._deviceType) {
            this.log.info(
                `[modelVerify] detected model '${model}' matches configured device type '${this._deviceType}'`,
            );
        } else {
            this.log.warn(
                `[modelVerify] detected model '${model}' suggests device type '${match.type}', ` +
                    `but '${this._deviceType}' is configured. Some registers may be unavailable or hidden — ` +
                    'please review the adapter configuration (Components tab).',
            );
        }
    }

    /**
     * Apply the PV string count reported by the device (register 31025).
     * On first detection (or increase) the missing pvN voltage/current
     * states for strings 5..16 are created lazily; from the next poll
     * cycle onward _regActive() includes their registers in the read
     * groups. Strings 1-4 are always active for backward compatibility.
     */
    _applyPvStringCount() {
        const count = this._currentData['pvStringCount'];
        if (typeof count !== 'number' || count <= 0 || count === this._pvStringCount) {
            return;
        }
        const capped = Math.min(count, 16);
        this.log.info(`PV string count reported by device: ${count} — enabling PV1..PV${capped} registers`);
        this._pvStringCount = capped;
        // Lazy object creation for strings 5..16 (1..4 exist from startup)
        this._ensurePvObjects(capped).catch(err => this.log.warn(`PV object creation failed: ${err.message}`));
    }

    /**
     * Create pvN voltage/current/power state objects up to the given
     * string count (idempotent — setObjectNotExists).
     *
     * @param {number} count - PV string count
     */
    async _ensurePvObjects(count) {
        for (const reg of INVERTER_READ_REGISTERS) {
            if (this._stopped) {
                return;
            }
            if (reg.pvIndex && reg.pvIndex > 4 && reg.pvIndex <= count) {
                await this._createStateFromRegister(reg);
            }
        }
        for (let n = 4; n <= Math.min(count, 16); n++) {
            if (this._stopped) {
                return;
            }
            await this.setObjectNotExistsAsync(`plant.pv${n}Power`, {
                type: 'state',
                common: {
                    name: `PV string ${n} power`,
                    type: 'number',
                    role: 'value.power',
                    unit: 'kW',
                    read: true,
                    write: false,
                },
                native: {},
            });
        }
    }

    /**
     * Detect the Modbus protocol level supported by the device.
     *
     * Design notes (root cause of the former "pre-V2.6" misdetection):
     * 1. Sigenergy firmware rejects reads that do not cover a complete data
     *    point. Probing addr 30088 (U64, qty 4) with qty=1 returns Modbus
     *    exception 0x02 (ILLEGAL DATA ADDRESS, "combination of reference
     *    number and transfer length is invalid"). Every probe therefore
     *    reads the FULL quantity of its data point.
     * 2. Probes run in DESCENDING order and stop at the first success, so a
     *    single optional/legacy register can no longer cap the result.
     * 3. Probe registers are valid for both "Hybrid Inv." and "PV Inv."
     *    (per protocol doc V2.9, table 5-1) and match the official version
     *    history: 30272 added in V2.9, 30276 in V2.8, 30194 in V2.7,
     *    30088 in V2.6.
     * 4. A Modbus exception (1/2) means "register not implemented" — that is
     *    a conclusive "no". A transport error/timeout is INCONCLUSIVE: it is
     *    retried once, and if detection stays inconclusive the whole run is
     *    repeated on the next poll cycle instead of reporting pre-V2.6.
     *
     * @returns {Promise<boolean>} true if detection was conclusive
     */
    async _detectProtocolLevel() {
        const plantId = this.config.plantId || 247;
        const inverterId = this.config.inverterId || 1;

        const probes = [
            { addr: 30272, qty: 2, level: 'V2.9' }, // PV total daily generation (U32)
            { addr: 30276, qty: 1, level: 'V2.8' }, // [Grid code] Rated frequency (U16)
            { addr: 30194, qty: 2, level: 'V2.7' }, // Third party inverter active power (S32)
            { addr: 30088, qty: 4, level: 'V2.6' }, // Plant PV total generation (U64)
        ];

        let detectedLevel = null;
        let inconclusive = false;
        for (let i = 0; i < probes.length; i++) {
            if (this._stopped) {
                return false;
            }
            const result = await this._probeRegister(plantId, probes[i]);
            if (result === 'supported') {
                detectedLevel = probes[i].level;
                break;
            }
            if (result === 'error') {
                inconclusive = true;
            }
            if (i < probes.length - 1) {
                await this._sleep(100);
            }
        }

        if (!detectedLevel && inconclusive) {
            // Deduplicate: WARN once per outage, DEBUG on repeats — detection is
            // retried on every poll cycle until it completes conclusively.
            if (!this._protoDetectWarnLogged) {
                this.log.warn(
                    'Protocol level detection inconclusive (communication errors during probing) — will retry on next poll cycle',
                );
                this._protoDetectWarnLogged = true;
            } else {
                this.log.debug('Protocol level detection still inconclusive — retrying next poll cycle');
            }
            return false;
        }
        this._protoDetectWarnLogged = false;

        let firmwareVersion = 'unknown';
        try {
            const raw = await this.modbus.readInputRegisters(inverterId, 30525, 15);
            firmwareVersion = String(ModbusConnection.parseValue(raw, 'STRING', null) || 'unknown');
        } catch {
            // not critical
        }

        const levelStr = detectedLevel ? `>=${detectedLevel}` : 'pre-V2.6';
        // Numeric twin of info.protocolLevel for consumers (widgets, scripts):
        // highest confirmed protocol version, 0 = below V2.6.
        this._protocolVersion = detectedLevel ? parseFloat(detectedLevel.replace(/^V/, '')) : 0;
        this.log.info(`Detected protocol level: ${levelStr} (firmware: ${firmwareVersion})`);
        await this.setStateAsync('info.protocolLevel', { val: levelStr, ack: true });
        await this.setStateAsync('info.protocolVersion', { val: this._protocolVersion, ack: true });
        return true;
    }

    /**
     * Probe a single register (full data point) on the device.
     *
     * @param {number} slaveId - Modbus slave id
     * @param {{addr: number, qty: number, level: string}} probe - probe definition
     * @returns {Promise<'supported'|'unsupported'|'error'>} probe result
     */
    async _probeRegister(slaveId, probe) {
        for (let attempt = 1; attempt <= 2; attempt++) {
            if (this._stopped) {
                return 'error';
            }
            try {
                await this.modbus.readInputRegisters(slaveId, probe.addr, probe.qty);
                this.log.debug(`[protocolProbe] addr=${probe.addr} qty=${probe.qty} (${probe.level}): supported`);
                return 'supported';
            } catch (err) {
                // modbus-serial sets err.modbusCode on Modbus exception responses.
                // Only ILLEGAL FUNCTION (1) and ILLEGAL DATA ADDRESS (2) are an
                // answer FROM the device proving the register is not implemented.
                // ILLEGAL DATA VALUE (3) / SLAVE DEVICE FAILURE (4) and transport
                // errors (timeout, socket) prove nothing => retry / inconclusive.
                if (err && (err.modbusCode === 1 || err.modbusCode === 2)) {
                    this.log.debug(
                        `[protocolProbe] addr=${probe.addr} qty=${probe.qty} (${probe.level}): ` +
                            `not supported (Modbus exception ${err.modbusCode})`,
                    );
                    return 'unsupported';
                }
                const reason = err && err.modbusCode !== undefined ? `Modbus exception ${err.modbusCode}` : err.message;
                this.log.debug(
                    `[protocolProbe] addr=${probe.addr} qty=${probe.qty} (${probe.level}): ` +
                        `inconclusive on attempt ${attempt}/2: ${reason}`,
                );
                if (attempt < 2) {
                    await this._sleep(300);
                }
            }
        }
        return 'error';
    }

    async _readControlRegisters() {
        const plantId = this.config.plantId || 247;
        const inverterId = this.config.inverterId || 1;
        this.log.debug('[controlRegs] Reading RW holding registers (one-time on startup)');

        const plantRw = PLANT_WRITE_REGISTERS.filter(r => r.perm === 'RW' && this._regActive(r));
        if (plantRw.length > 0) {
            await this._readRegisterGroups('control.plant', plantId, plantRw, 50, true);
        }

        const invRw = INVERTER_WRITE_REGISTERS.filter(r => r.perm === 'RW' && this._regActive(r));
        if (invRw.length > 0) {
            await this._readRegisterGroups('control.inverter', inverterId, invRw, 50, true);
        }

        if (this.config.hasDcCharger) {
            const dcRw = DC_CHARGER_WRITE_REGISTERS.filter(r => r.perm === 'RW');
            if (dcRw.length > 0) {
                await this._readRegisterGroups('control.dcCharger', inverterId, dcRw, 50, true);
            }
        }
    }

    /**
     * Build optimized sequential read groups (see lib/readGroups.js)
     *
     * @param {object[]} registers - Register definitions
     * @param {number} maxQty - Maximum registers per group
     * @returns {object[]} Grouped register batches
     */
    _buildReadGroups(registers, maxQty) {
        return buildReadGroups(registers, maxQty);
    }

    /**
     * Process a read group and set states
     *
     * @param {object} group - Read group with registers and offsets
     * @param {number[]} rawData - Raw register data from Modbus
     * @param {string} _section - Section name (plant/inverter/etc.)
     */
    async _processReadGroup(group, rawData, _section) {
        for (const reg of group.registers) {
            if (this._stopped) {
                return;
            }
            try {
                const slice = rawData.slice(reg.offset, reg.offset + reg.qty);
                if (slice.length < reg.qty) {
                    continue;
                }

                const value = ModbusConnection.parseValue(slice, reg.type, reg.gain);
                const stateId = reg.name;
                this.log.debug(`[state] ${stateId} = ${value}${reg.unit ? ` ${reg.unit}` : ''}`);

                await this.setStateAsync(stateId, { val: value, ack: true });
                this._storeCurrentData(reg.name, value);
            } catch (e) {
                this.log.debug(`Error processing register ${reg.name}: ${e.message}`);
            }
        }
    }

    /**
     * Store key values for statistics calculation
     *
     * @param {string} name - State name
     * @param {number|string} value - State value
     */
    _storeCurrentData(name, value) {
        const map = {
            'plant.essPower': 'essPower',
            'plant.pvPower': 'pvPower',
            'plant.gridActivePower': 'gridPower',
            'plant.essSoc': 'soc',
            'plant.essRatedEnergyCapacity': 'ratedCapacity',
            'plant.essDischargeSOC': 'cutoffSoc',
            'plant.emsWorkMode': 'emsWorkMode',
            'inverter.pv1Voltage': 'pv1Voltage',
            'inverter.pv1Current': 'pv1Current',
            'inverter.pv2Voltage': 'pv2Voltage',
            'inverter.pv2Current': 'pv2Current',
            'inverter.pv3Voltage': 'pv3Voltage',
            'inverter.pv3Current': 'pv3Current',
        };
        if (map[name] === undefined) {
            return;
        }
        // A null value means the device marked the register as not valid
        // (see ModbusConnection.INVALID_RAW). Keep the last known good value
        // instead, so the statistics are not poisoned by a single bad poll.
        if (value === null) {
            return;
        }
        this._currentData[map[name]] = value;
    }

    /**
     * Format a minute value as an "H:MM" string (e.g. 83 -> "1:23").
     * Hours are not capped at 24.
     * Distinguishes three cases so the caller's null-vs-undefined write
     * semantics (see _updateStatistics) are preserved:
     *  - undefined  (statistic disabled via config)          -> undefined (skip write)
     *  - null / NaN (statistic enabled but currently N/A)     -> null (clears stale value)
     *  - number                                                -> formatted "H:MM" string
     *
     * @param {number|null|undefined} totalMinutes - Duration in minutes, or null/undefined per the cases above
     * @returns {string|null|undefined} Formatted "H:MM" string, or null/undefined mirroring the input case
     */
    _formatMinutesAsHM(totalMinutes) {
        if (totalMinutes === undefined) {
            return undefined;
        }
        if (typeof totalMinutes !== 'number' || Number.isNaN(totalMinutes)) {
            return null;
        }
        const sign = totalMinutes < 0 ? '-' : '';
        const abs = Math.round(Math.abs(totalMinutes));
        const hours = Math.floor(abs / 60);
        const minutes = abs % 60;
        return `${sign}${hours}:${String(minutes).padStart(2, '0')}`;
    }

    /**
     * Look up the plain-text label for the numeric EMS work mode (register
     * 30003 / plant.emsWorkMode), using the same EMS_WORK_MODES map already
     * used for the `common.states` metadata on plant.emsWorkMode. Unlike that
     * metadata (only understood by UIs/tools that render `common.states`),
     * this writes the human-readable text directly as the state value, so any
     * consumer (VIS, Node-RED, external scripts) can use it without needing
     * the lookup table.
     *
     * @param {number|undefined} mode - Raw value of plant.emsWorkMode
     * @returns {string|undefined} Plain-text label, or undefined if mode hasn't been read yet
     */
    _formatEmsWorkMode(mode) {
        if (mode === undefined) {
            return undefined;
        }
        return EMS_WORK_MODES[mode] || `Unknown (${mode})`;
    }

    /**
     * Update and write statistics states
     */
    async _updateStatistics() {
        if (this._stopped) {
            return;
        }
        this.stats.update(this._currentData);
        const statsValues = this.stats.getStats(this._currentData, this.config);

        const mapping = {
            'statistics.batteryTimeToFull': statsValues.batteryTimeToFull,
            'statistics.batteryTimeToFullHM': this._formatMinutesAsHM(statsValues.batteryTimeToFull),
            'statistics.batteryTimeRemaining': statsValues.batteryTimeRemaining,
            'statistics.batteryTimeRemainingHM': this._formatMinutesAsHM(statsValues.batteryTimeRemaining),
            'statistics.batteryDailyChargeTime': statsValues.batteryDailyChargeTime,
            'statistics.batteryDailyChargeTimeHM': this._formatMinutesAsHM(statsValues.batteryDailyChargeTime),
            'statistics.batteryCoverageToday': statsValues.batteryCoverageToday,
            'statistics.batteryCoverageTodayHM': this._formatMinutesAsHM(statsValues.batteryCoverageToday),
            'statistics.pvToBatteryPower': statsValues.pvToBatteryPower,
            'statistics.batteryToHousePower': statsValues.batteryToHousePower,
            'statistics.gridImportToday': statsValues.gridImportToday,
            'statistics.gridExportToday': statsValues.gridExportToday,
            'statistics.selfConsumptionRate': statsValues.selfConsumptionRate,
            'statistics.autarkyRate': statsValues.autarkyRate,
            'statistics.housePower': statsValues.housePower,
            'statistics.currentSoc': statsValues.currentSoc,
            'statistics.currentPvPower': statsValues.currentPvPower,
            'statistics.emsWorkMode': this._formatEmsWorkMode(this._currentData.emsWorkMode),
            'statistics.dayMaxSoc': statsValues.dayMaxSoc,
            'statistics.dayMinSoc': statsValues.dayMinSoc,
        };

        for (const [id, val] of Object.entries(mapping)) {
            if (this._stopped) {
                return;
            }
            // Only skip when the value is `undefined` (the corresponding statistic is
            // disabled via config, so the key never appears in statsValues at all).
            // `null` is an intentional result (e.g. battery fully charged -> no time-to-full,
            // not discharging -> no time-remaining) and must be written to clear any stale
            // numeric value left over from a previous poll — otherwise e.g. batteryTimeToFull
            // would keep showing the last computed minutes forever after the battery reaches 100%.
            if (val !== undefined) {
                await this.setStateAsync(id, { val, ack: true });
            }
        }
    }

    /**
     * Calculate and write PV string powers (voltage × current / 1000)
     */
    async _updatePvStringPowers() {
        if (this._stopped) {
            return;
        }
        // PV1-3 always (legacy behaviour); beyond that follow the string
        // count reported by the device (register 31025), capped at 16.
        const max = Math.max(3, Math.min(this._pvStringCount || 0, 16));
        const strings = [];
        for (let n = 1; n <= max; n++) {
            strings.push({ id: `plant.pv${n}Power`, v: `pv${n}Voltage`, i: `pv${n}Current` });
        }

        for (const s of strings) {
            if (this._stopped) {
                return;
            }
            const voltage = this._currentData[s.v];
            const current = this._currentData[s.i];
            if (voltage !== undefined && current !== undefined) {
                const power = Math.round(((voltage * current) / 1000) * 1000) / 1000;
                await this.setStateAsync(s.id, { val: power, ack: true });
            }
        }
    }

    /**
     * Remove channels/states that are invalid for the current device type
     * or were left behind after a component was disabled. Runs once on
     * startup, before object creation. Deletion is recursive — history
     * settings of removed states are lost, which is intentional: the
     * states cannot ever carry data again for this device type.
     */
    async _cleanupObsoleteChannels() {
        const roots = [
            { id: 'plant', keep: this._caps.plant },
            { id: 'inverter', keep: this._caps.plant },
            { id: 'statistics', keep: this._caps.plant },
            { id: 'acCharger', keep: this._caps.plant && !!this.config.hasAcCharger },
            { id: 'dcCharger', keep: this._caps.dcCharger && !!this.config.hasDcCharger },
            { id: 'pss', keep: this._caps.plant && !!this.config.enablePss },
            { id: 'pid', keep: this._caps.plant && !!this.config.enablePid },
            // SigenMicro via Modbus was removed in v3.4.0 (not part of the Modbus protocol);
            // since v3.5.0 the folder holds the optional cloud data.
            { id: 'sigenmicro', keep: !!this.config.cloudEnabled },
            { id: 'info.cloudConnection', keep: !!this.config.cloudEnabled },
            { id: 'info.scanProgress', keep: false },
            { id: 'info.scanStatus', keep: false },
            { id: 'plant.essPreheating', keep: this._caps.essPreheating && !!this.config.enableEssPreheating },
            { id: 'plant.gridCode', keep: this._caps.gridCode && !!this.config.enableGridCode },
        ];
        for (const root of roots) {
            if (this._stopped) {
                return;
            }
            if (root.keep) {
                continue;
            }
            try {
                const obj = await this.getObjectAsync(root.id);
                if (obj) {
                    this.log.info(
                        `Removing obsolete channel '${root.id}' (not valid for device type '${this._deviceType}')`,
                    );
                    await this.delObjectAsync(root.id, { recursive: true });
                }
            } catch (err) {
                this.log.warn(`Cleanup of '${root.id}' failed: ${err.message}`);
            }
        }

        // Fine-grained: individual states excluded by models gating
        // (e.g. ESS states on a PV-only inverter after a type switch).
        if (this._caps.plant) {
            const lists = [
                PLANT_READ_REGISTERS,
                PLANT_WRITE_REGISTERS,
                INVERTER_READ_REGISTERS,
                INVERTER_WRITE_REGISTERS,
            ];
            for (const list of lists) {
                for (const reg of list) {
                    if (this._stopped) {
                        return;
                    }
                    if (!reg.models || reg.models.includes(this._deviceType)) {
                        continue;
                    }
                    try {
                        const obj = await this.getObjectAsync(reg.name);
                        if (obj) {
                            this.log.debug(`Removing state '${reg.name}' (models gating: ${reg.models.join(',')})`);
                            await this.delObjectAsync(reg.name);
                        }
                    } catch {
                        /* non-critical */
                    }
                }
            }
        }
    }

    /**
     * Create all ioBroker objects/states
     */
    async _createObjects() {
        if (this._objectsCreated) {
            return;
        }
        this.log.debug('Creating ioBroker objects...');
        await this._cleanupObsoleteChannels();

        try {
            if (this._caps.plant) {
                await this._createChannel('plant', 'Power Plant Data');
                await this._createChannel('plant.statistics', 'Plant Statistics');
                await this._createChannel('inverter', 'Hybrid Inverter');
                await this._createChannel('statistics', 'Calculated Statistics');
            }

            if (this.config.enableSmartLoads) {
                await this._createChannel('plant.smartLoad', 'Smart Loads');
                for (let i = 1; i <= 24; i++) {
                    await this._createChannel(`plant.smartLoad.${i}`, `Smart Load ${i}`);
                }
            }

            if (this._caps.plant) {
                for (const reg of PLANT_READ_REGISTERS) {
                    if (this._stopped) {
                        return;
                    }
                    if (!this._regActive(reg)) {
                        continue;
                    }
                    await this._createStateFromRegister(reg);
                }
            }

            // Plant control write states
            if (this._caps.plant) {
                await this._createChannel('plant.control', 'Plant Control');
                if (this.config.enableGridCode && this._caps.gridCode) {
                    await this._createChannel('plant.gridCode', 'Grid Code Parameters');
                }
                for (const reg of PLANT_WRITE_REGISTERS) {
                    if (this._stopped) {
                        return;
                    }
                    if (!this._regActive(reg)) {
                        continue;
                    }
                    await this._createWriteStateFromRegister(reg);
                }
                this.subscribeStates('plant.control.*');
                if (this.config.hasEmergencyGateway) {
                    this.subscribeStates('plant.onOffGridStatus');
                }
                if (this.config.enableGridCode && this._caps.gridCode) {
                    this.subscribeStates('plant.gridCode.*');
                }
            }

            // Virtual PV string power states (calculated from voltage × current).
            // PV1-3 from startup; PV4..16 are created lazily once the device
            // reports its string count (register 31025), see _applyPvStringCount().
            if (this._caps.plant) {
                for (const pvState of [
                    { id: 'plant.pv1Power', desc: 'PV string 1 power' },
                    { id: 'plant.pv2Power', desc: 'PV string 2 power' },
                    { id: 'plant.pv3Power', desc: 'PV string 3 power' },
                ]) {
                    if (this._stopped) {
                        return;
                    }
                    await this.setObjectNotExistsAsync(pvState.id, {
                        type: 'state',
                        common: {
                            name: pvState.desc,
                            type: 'number',
                            role: 'value.power',
                            unit: 'kW',
                            read: true,
                            write: false,
                        },
                        native: {},
                    });
                }

                for (const reg of INVERTER_READ_REGISTERS) {
                    if (this._stopped) {
                        return;
                    }
                    if (!this._regActive(reg)) {
                        continue;
                    }
                    await this._createStateFromRegister(reg);
                }

                // Inverter control write states
                await this._createChannel('inverter.control', 'Inverter Control');
                for (const reg of INVERTER_WRITE_REGISTERS) {
                    if (this._stopped) {
                        return;
                    }
                    if (!this._regActive(reg)) {
                        continue;
                    }
                    await this._createWriteStateFromRegister(reg);
                }
                this.subscribeStates('inverter.control.*');
            }

            if (this.config.hasAcCharger) {
                this.log.debug('Creating AC charger objects');
                await this._createChannel('acCharger', 'AC Charger');
                for (const reg of AC_CHARGER_READ_REGISTERS) {
                    if (this._stopped) {
                        return;
                    }
                    await this._createStateFromRegister(reg);
                }
                await this._createChannel('acCharger.control', 'AC Charger Control');
                for (const reg of AC_CHARGER_WRITE_REGISTERS) {
                    if (this._stopped) {
                        return;
                    }
                    await this._createWriteStateFromRegister(reg);
                }
                this.subscribeStates('acCharger.control.*');
            }

            if (this.config.hasDcCharger) {
                this.log.debug('Creating DC charger objects');
                await this._createChannel('dcCharger', 'DC Charger');
                for (const reg of DC_CHARGER_READ_REGISTERS) {
                    if (this._stopped) {
                        return;
                    }
                    await this._createStateFromRegister(reg);
                }
                await this._createChannel('dcCharger.control', 'DC Charger Control');
                for (const reg of DC_CHARGER_WRITE_REGISTERS) {
                    if (this._stopped) {
                        return;
                    }
                    await this._createWriteStateFromRegister(reg);
                }
                this.subscribeStates('dcCharger.control.*');
            }

            if (this.config.enablePss) {
                this.log.debug('Creating PSS objects');
                await this._createChannel('pss', 'Power Station Switch');
                await this._createChannel('pss.mv', 'MV Cabinet');
                await this._createChannel('pss.la', 'LA LV Switchgear');
                await this._createChannel('pss.lb', 'LB LV Switchgear');
                await this._createChannel('pss.transformer', 'Transformer');
                await this._createChannel('pss.dist', 'Distribution Cabinet');
                await this._createChannel('pss.control', 'PSS Control');
                for (const reg of PSS_READ_REGISTERS) {
                    if (this._stopped) {
                        return;
                    }
                    await this._createStateFromRegister(reg);
                }
                for (const reg of PSS_WRITE_REGISTERS) {
                    if (this._stopped) {
                        return;
                    }
                    await this._createWriteStateFromRegister(reg);
                }
                this.subscribeStates('pss.control.*');
            }

            if (this.config.enablePid) {
                this.log.debug('Creating PID objects');
                await this._createChannel('pid', 'PV Insulation Detection');
                await this._createChannel('pid.control', 'PID Control');
                for (const reg of PID_READ_REGISTERS) {
                    if (this._stopped) {
                        return;
                    }
                    await this._createStateFromRegister(reg);
                }
                for (const reg of PID_WRITE_REGISTERS) {
                    if (this._stopped) {
                        return;
                    }
                    await this._createWriteStateFromRegister(reg);
                }
                this.subscribeStates('pid.control.*');
            }

            if (this.config.enableEssPreheating) {
                this.log.debug('Creating ESS Preheating objects');
                await this._createChannel('plant.essPreheating', 'ESS Preheating');
                for (let n = 1; n <= 30; n++) {
                    await this._createChannel(`plant.essPreheating.tou${n}`, `TOU Window ${n}`);
                }
                for (const reg of ESS_PREHEATING_WRITE_REGISTERS) {
                    if (!this._regActive(reg)) {
                        continue;
                    }
                    await this.setObjectNotExistsAsync(reg.name, {
                        type: 'state',
                        common: {
                            name: reg.desc,
                            type: 'number',
                            role: 'value',
                            unit: reg.unit || '',
                            read: true,
                            write: true,
                        },
                        native: { addr: reg.addr, qty: reg.qty, dataType: reg.type, gain: reg.gain },
                    });
                }
                this.subscribeStates('plant.essPreheating.*');
            }

            if (this._caps.plant) {
                await this._createStatisticsStates();
            }
            // Set the flag ONLY after every object has been created successfully.
            // If creation failed partway, the flag stays false so the next call retries.
            this._objectsCreated = true;
            this.log.debug('All ioBroker objects created successfully');
        } catch (err) {
            this._objectsCreated = false;
            this.log.error(`Error creating objects: ${err.message}`);
            throw err;
        }
    }

    /**
     * Create a channel object
     *
     * @param {string} id - Channel ID
     * @param {string} name - Channel display name
     */
    async _createChannel(id, name) {
        await this.setObjectNotExistsAsync(id, {
            type: 'channel',
            common: { name },
            native: {},
        });
    }

    /**
     * Create a state from a register definition
     *
     * @param {object} reg - Register definition
     */
    async _createStateFromRegister(reg) {
        /** @type {ioBroker.CommonType} */
        let type = 'number';
        let role = reg.role || 'value';

        if (reg.type === 'STRING') {
            type = 'string';
            role = reg.role || 'text';
        } else {
            type = 'number';
        }

        const common = {
            name: reg.desc,
            type,
            role,
            unit: reg.unit || '',
            read: true,
            write: false,
        };
        const states = ENUM_STATES_MAP[reg.name];
        if (states) {
            common.states = states;
        }

        /** @type {ioBroker.SettableObject} */
        const stateObj = {
            type: 'state',
            common,
            native: {
                addr: reg.addr,
                qty: reg.qty,
                dataType: reg.type,
                gain: reg.gain,
            },
        };
        await this.setObjectNotExistsAsync(reg.name, stateObj);
    }

    async _createWriteStateFromRegister(reg) {
        /** @type {ioBroker.CommonType} */
        const type = reg.type === 'STRING' ? 'string' : 'number';
        const common = {
            name: reg.desc,
            type,
            role: 'value',
            unit: reg.unit || '',
            read: reg.perm === 'RW',
            write: true,
        };
        const states = ENUM_STATES_MAP[reg.name];
        if (states) {
            common.states = states;
        }
        /** @type {ioBroker.SettableObject} */
        const stateObj = {
            type: 'state',
            common,
            native: {
                addr: reg.addr,
                qty: reg.qty,
                dataType: reg.type,
                gain: reg.gain,
            },
        };
        await this.setObjectNotExistsAsync(reg.name, stateObj);
    }

    /**
     * Create statistics state objects
     */
    async _createStatisticsStates() {
        /** @type {Array<{id: string, name: string, type: ioBroker.CommonType, unit: string, role: string}>} */
        const statsStates = [
            {
                id: 'statistics.batteryTimeToFull',
                name: 'Time until battery is fully charged',
                type: 'number',
                unit: 'min',
                role: 'value',
            },
            {
                id: 'statistics.batteryTimeToFullHM',
                name: 'Time until battery is fully charged (h:mm)',
                type: 'string',
                unit: 'h',
                role: 'text',
            },
            {
                id: 'statistics.batteryTimeRemaining',
                name: 'Battery time remaining at current load',
                type: 'number',
                unit: 'min',
                role: 'value',
            },
            {
                id: 'statistics.batteryTimeRemainingHM',
                name: 'Battery time remaining at current load (h:mm)',
                type: 'string',
                unit: 'h',
                role: 'text',
            },
            {
                id: 'statistics.batteryDailyChargeTime',
                name: 'Today: cumulative minutes spent charging',
                type: 'number',
                unit: 'min',
                role: 'value',
            },
            {
                id: 'statistics.batteryDailyChargeTimeHM',
                name: 'Today: cumulative time spent charging (h:mm)',
                type: 'string',
                unit: 'h',
                role: 'text',
            },
            {
                id: 'statistics.batteryCoverageToday',
                name: 'Today: minutes battery covered consumption',
                type: 'number',
                unit: 'min',
                role: 'value',
            },
            {
                id: 'statistics.batteryCoverageTodayHM',
                name: 'Today: time battery covered consumption (h:mm)',
                type: 'string',
                unit: 'h',
                role: 'text',
            },
            {
                id: 'statistics.pvToBatteryPower',
                name: 'PV power currently charging the battery',
                type: 'number',
                unit: 'kW',
                role: 'value.power',
            },
            {
                id: 'statistics.batteryToHousePower',
                name: 'Battery power currently covering house consumption',
                type: 'number',
                unit: 'kW',
                role: 'value.power',
            },
            {
                id: 'statistics.gridImportToday',
                name: 'Today: energy imported from grid',
                type: 'number',
                unit: 'kWh',
                role: 'value.energy',
            },
            {
                id: 'statistics.gridExportToday',
                name: 'Today: energy exported to grid',
                type: 'number',
                unit: 'kWh',
                role: 'value.energy',
            },
            {
                id: 'statistics.selfConsumptionRate',
                name: 'Self-consumption rate',
                type: 'number',
                unit: '%',
                role: 'value.efficiency',
            },
            {
                id: 'statistics.autarkyRate',
                name: 'Autarky rate',
                type: 'number',
                unit: '%',
                role: 'value.efficiency',
            },
            {
                id: 'statistics.housePower',
                name: 'Calculated house consumption',
                type: 'number',
                unit: 'kW',
                role: 'value.power',
            },
            {
                id: 'statistics.currentSoc',
                name: 'Current battery SOC (copy for convenience)',
                type: 'number',
                unit: '%',
                role: 'value.battery',
            },
            {
                id: 'statistics.currentPvPower',
                name: 'Current PV power (copy for convenience)',
                type: 'number',
                unit: 'kW',
                role: 'value.power',
            },
            {
                id: 'statistics.emsWorkMode',
                name: 'EMS work mode (plain text)',
                type: 'string',
                unit: '',
                role: 'text',
            },
            {
                id: 'statistics.dayMaxSoc',
                name: 'Today maximum SOC',
                type: 'number',
                unit: '%',
                role: 'value.battery',
            },
            {
                id: 'statistics.dayMinSoc',
                name: 'Today minimum SOC',
                type: 'number',
                unit: '%',
                role: 'value.battery',
            },
        ];

        for (const s of statsStates) {
            /** @type {ioBroker.SettableObject} */
            const statObj = {
                type: 'state',
                common: {
                    name: s.name,
                    type: s.type,
                    role: s.role,
                    unit: s.unit,
                    read: true,
                    write: false,
                },
                native: {},
            };
            // extendObjectAsync (not setObjectNotExistsAsync) so that changes to
            // an existing definition (e.g. a corrected unit or role) are applied
            // on every adapter start, instead of being silently ignored forever
            // once the object has been created once. The state's current value
            // is untouched by this — only the object's common metadata is merged.
            await this.extendObjectAsync(s.id, statObj);
        }
    }

    /**
     * Restore "today" statistics from the last persisted ioBroker state
     * values after an adapter restart. Several statistics.* values are
     * accumulated in memory across the day (SOC min/max, battery coverage
     * time, grid import/export energy, daily charge completion time) and
     * would otherwise incorrectly reset whenever the adapter restarts
     * mid-day, instead of retaining the actual values recorded so far today.
     */
    async _restoreDayStats() {
        if (!this._caps || !this._caps.plant) {
            return;
        }
        try {
            const ids = [
                'statistics.dayMinSoc',
                'statistics.dayMaxSoc',
                'statistics.batteryCoverageToday',
                'statistics.gridImportToday',
                'statistics.gridExportToday',
                'statistics.batteryDailyChargeTime',
            ];
            const states = await Promise.all(ids.map(id => this.getStateAsync(id)));

            const persisted = {};
            const keys = [
                'dayMinSoc',
                'dayMaxSoc',
                'batteryCoverageToday',
                'gridImportToday',
                'gridExportToday',
                'batteryDailyChargeTime',
            ];
            keys.forEach((key, i) => {
                const s = states[i];
                if (s && typeof s.val === 'number') {
                    persisted[key] = { val: s.val, ts: s.ts || 0 };
                }
            });

            this.stats.restoreDayStats(persisted);
            this.log.debug(`Restored today's statistics from persisted states: ${JSON.stringify(persisted)}`);
        } catch (err) {
            this.log.debug(`Could not restore today's statistics from states: ${err.message}`);
        }
    }

    /**
     * Handle state changes — process commands (ack=false) on RW registers
     *
     * @param {string} id - Full state id
     * @param {ioBroker.State | null | undefined} state - New state value
     */
    async onStateChange(id, state) {
        // Emergency switching — react to plant.onOffGridStatus updates (ack=true, written by adapter)
        if (state && state.ack && this.config.hasEmergencyGateway) {
            const localId0 = id.replace(/^[^.]+\.\d+\./, '');
            if (localId0 === 'plant.onOffGridStatus') {
                await this._emergencyHandleStateChange(/** @type {number|null} */ (state.val));
                return;
            }
        }
        if (!state || state.ack) {
            return;
        }
        if (!this.modbus || !this.modbus.connected) {
            this.log.warn(`Cannot write state ${id}: Modbus not connected`);
            return;
        }
        const localId = id.replace(/^[^.]+\.\d+\./, '');

        // ESS Preheating writes (FC03/FC10)
        if (localId.startsWith('plant.essPreheating.')) {
            const reg = ESS_PREHEATING_WRITE_REGISTERS.find(r => r.name === localId);
            if (!reg) {
                return;
            }
            if (!this._regActive(reg)) {
                this.log.warn(
                    `Rejecting write to ${localId}: ESS preheating is not supported by device type '${this._deviceType}'`,
                );
                return;
            }
            const plantId = this.config.plantId || 247;
            const raw = ModbusConnection.encodeValue(Number(state.val), reg.type, reg.gain);
            try {
                if (raw.length === 1) {
                    await this.modbus.writeSingleRegister(plantId, reg.addr, raw[0]);
                } else {
                    await this.modbus.writeMultipleRegisters(plantId, reg.addr, raw);
                }
                await this.setStateAsync(id, { val: state.val, ack: true });
                this.log.debug(`[essPreheating] wrote ${localId} = ${state.val} → addr ${reg.addr}`);
            } catch (err) {
                this.log.error(`ESS Preheating write error for ${localId}: ${err.message}`);
            }
            return;
        }

        // Plant / Inverter / DC Charger control register writes
        let reg = null;
        let slaveId = null;
        let category = '';

        if (localId.startsWith('plant.control.') || localId.startsWith('plant.gridCode.')) {
            reg = PLANT_WRITE_REGISTERS.find(r => r.name === localId);
            slaveId = this.config.plantId || 247;
            category = 'plant';
        } else if (localId.startsWith('inverter.control.')) {
            reg = INVERTER_WRITE_REGISTERS.find(r => r.name === localId);
            slaveId = this.config.inverterId || 1;
            category = 'inverter';
        } else if (localId.startsWith('dcCharger.control.')) {
            reg = DC_CHARGER_WRITE_REGISTERS.find(r => r.name === localId);
            slaveId = this.config.inverterId || 1;
            category = 'dcCharger';
        } else if (localId.startsWith('pss.control.')) {
            reg = PSS_WRITE_REGISTERS.find(r => r.name === localId);
            slaveId = this.config.pssSlaveId || 5;
            category = 'pss';
        } else if (localId.startsWith('pid.control.')) {
            reg = PID_WRITE_REGISTERS.find(r => r.name === localId);
            slaveId = this.config.pidSlaveId || 6;
            category = 'pid';
        } else if (localId.startsWith('acCharger.control.')) {
            reg = AC_CHARGER_WRITE_REGISTERS.find(r => r.name === localId);
            slaveId = this.config.acChargerId || 2;
            category = 'acCharger';
        }

        if (!reg) {
            return;
        }
        // Architectural write safety: even if a state object still exists
        // (e.g. leftover from a previous device type before cleanup ran, or
        // written via script), never send a Modbus write that is not valid
        // for the configured device type.
        if (!this._caps.plant && (category === 'plant' || category === 'inverter' || category === 'dcCharger')) {
            this.log.warn(`Rejecting write to ${localId}: device type '${this._deviceType}' has no plant/inverter`);
            return;
        }
        if (!this._regActive(reg)) {
            this.log.warn(
                `Rejecting write to ${localId}: register ${reg.addr} is not valid for device type '${this._deviceType}'`,
            );
            return;
        }

        const raw = ModbusConnection.encodeValue(Number(state.val), reg.type, reg.gain);
        try {
            if (raw.length === 1) {
                await this.modbus.writeSingleRegister(slaveId, reg.addr, raw[0]);
            } else {
                await this.modbus.writeMultipleRegisters(slaveId, reg.addr, raw);
            }
            await this.setStateAsync(id, { val: state.val, ack: true });
            this.log.debug(`[${category}] wrote ${localId} = ${state.val} → addr ${reg.addr} slave ${slaveId}`);
        } catch (err) {
            this.log.error(`Control register write error for ${localId}: ${err.message}`);
        }
    }

    /**
     * Handle messages from admin (connection test, device-type detection, scan)
     *
     * @param {ioBroker.Message} obj - Message object
     */
    async onMessage(obj) {
        if (!obj || !obj.command) {
            return;
        }

        if (obj.command === 'detectDeviceType') {
            this.log.info(`[detectDeviceType] received from=${obj.from}`);
            if (!this.modbus || !this.modbus.connected) {
                this.sendTo(
                    obj.from,
                    obj.command,
                    { error: 'Modbus connection not established — save the connection settings first and retry.' },
                    obj.callback,
                );
                return;
            }
            const inverterId = this.config.inverterId || 1;
            try {
                const rawModel = await this.modbus.readInputRegisters(inverterId, 30500, 15);
                const parsedModel = ModbusConnection.parseValue(rawModel, 'STRING', null);
                const model = typeof parsedModel === 'string' ? parsedModel.trim() : '';
                let packCount = null;
                let stringCount = null;
                try {
                    const rawPack = await this.modbus.readInputRegisters(inverterId, 31024, 1);
                    packCount = Number(ModbusConnection.parseValue(rawPack, 'U16', null));
                } catch {
                    /* PV-only devices reject 31024 — that is itself a signal */
                }
                try {
                    const rawStr = await this.modbus.readInputRegisters(inverterId, 31025, 1);
                    stringCount = Number(ModbusConnection.parseValue(rawStr, 'U16', null));
                } catch {
                    /* non-critical */
                }
                const match = MODEL_TYPE_PATTERNS.find(pt => pt.re.test(model));
                if (!match) {
                    this.sendTo(
                        obj.from,
                        obj.command,
                        { error: `Device reports model '${model || 'unknown'}' — no device type mapping available.` },
                        obj.callback,
                    );
                    return;
                }
                const caps = DEVICE_CAPABILITIES[match.type];
                const native = { deviceType: match.type };
                if (caps.essForced) {
                    native.hasBattery = true;
                } else if (caps.ess && packCount !== null) {
                    native.hasBattery = packCount > 0;
                } else if (!caps.ess) {
                    native.hasBattery = false;
                }
                this.log.info(
                    `[detectDeviceType] model='${model}' → type='${match.type}' ` +
                        `(packCount=${packCount}, stringCount=${stringCount})`,
                );
                this.sendTo(obj.from, obj.command, { native }, obj.callback);
            } catch (err) {
                this.log.warn(`[detectDeviceType] failed: ${err.message}`);
                this.sendTo(obj.from, obj.command, { error: `Detection failed: ${err.message}` }, obj.callback);
            }
            return;
        }

        if (obj.command === 'testConnection') {
            this.log.info(`[testConnection] received from=${obj.from}, hasCallback=${obj.callback != null}`);

            // Sigenergy devices typically accept only ONE simultaneous TCP connection
            // on port 502. Opening a second connection while polling is active causes
            // the existing connection to be dropped. We therefore pause the poll timer
            // for the duration of the test.
            const wasPolling = !!this._pollTimer;
            if (wasPolling) {
                this.log.debug('[testConnection] Pausing poll timer for test duration');
                this.clearTimeout(this._pollTimer);
                this._pollTimer = null;
            }

            const testModbus = new ModbusConnection(obj.message, {
                debug: m => this.log.debug(m),
                info: m => this.log.info(m),
                warn: m => this.log.warn(m),
                error: m => this.log.error(m),
                setTimeout: (fn, ms) => this.setTimeout(fn, ms),
                clearTimeout: t => this.clearTimeout(t),
            });
            const hardTimeout = (obj.message && obj.message.timeout ? obj.message.timeout : 5000) + 3000;
            let result;
            try {
                result = await Promise.race([
                    testModbus.testConnection(),
                    new Promise((_, reject) =>
                        this.setTimeout(
                            () => reject(new Error('Test timed out — no response from device')),
                            hardTimeout,
                        ),
                    ),
                ]);
            } catch (e) {
                result = { success: false, message: e.message };
            } finally {
                // Always clean up the test connection — even if the outer Promise.race
                // rejected on timeout, the underlying connectTCP may still be pending.
                try {
                    await testModbus.disconnect();
                } catch {
                    // ignore
                }
                if (wasPolling && !this._stopped) {
                    this.log.debug('[testConnection] Resuming poll timer');
                    this._scheduleNextPoll();
                }
            }
            this.log.info(`[testConnection] result: success=${result.success}, msg='${result.message}'`);
            this.sendTo(obj.from, obj.command, result, obj.callback);
            return;
        }

        if (obj.command === 'cloudTest') {
            const result = await this._cloudTestLogin(obj.message);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }

        if (obj.command === 'getSerialPorts') {
            const ports = await this._getSerialPorts();
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, ports, obj.callback);
            }
        }
    }

    /**
     * Get available serial ports
     *
     * @returns {Promise<object[]>} List of port objects
     */
    async _getSerialPorts() {
        try {
            const { SerialPort } = require('serialport');
            const ports = await SerialPort.list();
            return ports.map(p => ({
                value: p.path,
                label: `${p.path}${p.manufacturer ? ` (${p.manufacturer})` : ''}`,
            }));
        } catch (err) {
            // The 'serialport' package relies on a native build which can fail on some
            // platforms. Surface the reason instead of silently returning an empty list,
            // so the user sees why no ports appear in the admin dropdown.
            this.log.warn(`Could not enumerate serial ports: ${err.message}`);
            return [];
        }
    }

    /**
     * Adapter shutdown
     *
     * @param {() => void} callback - Completion callback
     */
    // =========================================================================
    //  Emergency switching (off-grid / island mode)
    // =========================================================================

    /**
     * Initial state check on adapter start — mirrors the JS script behaviour:
     * if already off-grid: switch all devices to failure state;
     * if on-grid: switch all devices to recovery state (unconditionally on start).
     */
    async _emergencyInit() {
        const current = await this.getStateAsync('plant.onOffGridStatus');
        if (!current) {
            this.log.info('[emergency] plant.onOffGridStatus not yet available — will react on first poll');
            return;
        }
        const val = current.val;
        const isOff = this._emergencyIsOffGrid(val);
        this.log.info(`[emergency] Initial onOffGridStatus: ${val} (${this._emergencyModeName(val)})`);
        if (isOff) {
            this._emergencyWasOffGrid = true;
            this._emergencySwitchCount = 1;
            this.log.warn(`[emergency] System already off-grid at start — switching emergency devices`);
            await this._emergencySwitchAll(true);
            await this._emergencySendTelegram(
                `⚠️ Sigenergy — Grid failure\n\nMode: ${this._emergencyModeName(val)}\nEmergency devices switched.\n\n🕐 ${new Date().toLocaleString()}`,
            );
        } else {
            this._emergencySwitchCount = 0;
            this.log.info('[emergency] System on-grid at start — restoring emergency devices');
            await this._emergencySwitchAll(false);
        }
    }

    /**
     * React to plant.onOffGridStatus state changes (ack=true, written by poll cycle).
     *
     * @param {number|null} val - new value of plant.onOffGridStatus
     */
    async _emergencyHandleStateChange(val) {
        const isOff = this._emergencyIsOffGrid(val);

        if (isOff) {
            const wasAlreadyOff = this._emergencyWasOffGrid;
            this._emergencyWasOffGrid = true;
            this._emergencyCancelTimer();
            if (!wasAlreadyOff) {
                // First transition on→off-grid: switch immediately, send Telegram once
                this.log.warn(
                    `[emergency] Off-grid detected: ${this._emergencyModeName(val)} — switching emergency devices`,
                );
                this._emergencySwitchCount = 1;
                await this._emergencySwitchAll(true);
                await this._emergencySendTelegram(
                    `⚠️ Sigenergy — Grid failure\n\nMode: ${this._emergencyModeName(val)}\nEmergency devices switched.\n\n🕐 ${new Date().toLocaleString()}`,
                );
            } else if (this._emergencySwitchCount < 3) {
                // Still off-grid on subsequent polls: retry switch, max 2 retries (3 total)
                this._emergencySwitchCount++;
                this.log.info(
                    `[emergency] Still off-grid — retry device switch (attempt ${this._emergencySwitchCount}/3)`,
                );
                await this._emergencySwitchAll(true);
            } else {
                this.log.debug('[emergency] Still off-grid — max switch attempts reached, skipping');
            }
        } else {
            if (!this._emergencyWasOffGrid) {
                return;
            }
            if (this._emergencyStabilityTimer !== null) {
                return;
            }
            const delayMin = this.config.emergencyStableDelay || 10;
            this.log.info(`[emergency] Grid returned — stability timer started (${delayMin} min)`);
            this._emergencyStabilityTimer = this.setTimeout(
                async () => {
                    this._emergencyStabilityTimer = null;
                    if (this._stopped) {
                        return;
                    }
                    const current = await this.getStateAsync('plant.onOffGridStatus');
                    if (current && !this._emergencyIsOffGrid(current.val)) {
                        this.log.info(`[emergency] ${delayMin} min stable — restoring all emergency devices`);
                        this._emergencyWasOffGrid = false;
                        this._emergencySwitchCount = 0;
                        await this._emergencySwitchAll(false);
                        await this._emergencySendTelegram(
                            `✅ Sigenergy — Grid stable\n\nGrid has been stable for ${delayMin} minutes.\nAll emergency devices restored.\n\n🕐 ${new Date().toLocaleString()}`,
                        );
                    } else {
                        this.log.warn(
                            `[emergency] Still off-grid after ${delayMin} min (value: ${current ? current.val : '?'}) — devices remain in failure state`,
                        );
                    }
                },
                delayMin * 60 * 1000,
            );
        }
    }

    /**
     * Switch all configured emergency devices.
     *
     * @param {boolean} isFailure - true = grid failure state, false = recovery state
     */
    async _emergencySwitchAll(isFailure) {
        // Device 1: always OFF on failure, ON on recovery
        if (this.config.emergencyDevice1Id) {
            await this._emergencySetDevice(this.config.emergencyDevice1Id, !isFailure, 1);
        }
        // Devices 2–4: direction configurable
        for (const idx of [2, 3, 4]) {
            const id = this.config[`emergencyDevice${idx}Id`];
            const dir = this.config[`emergencyDevice${idx}Dir`] || 'off';
            if (!id) {
                continue;
            }
            // dir 'off': OFF on failure, ON on recovery (same as device 1)
            // dir 'on' : ON on failure, OFF on recovery (inverted)
            const value = dir === 'on' ? isFailure : !isFailure;
            await this._emergencySetDevice(id, value, idx);
        }
    }

    /**
     * Set a foreign state (ioBroker object) to a boolean value.
     *
     * @param {string} id - Full ioBroker object ID
     * @param {boolean} value - Value to set
     * @param {number} deviceNum - Device number for logging
     */
    async _emergencySetDevice(id, value, deviceNum) {
        try {
            await this.setForeignStateAsync(id, value, false);
            this.log.info(`[emergency] Device ${deviceNum} (${id}) → ${value}`);
        } catch (err) {
            this.log.error(`[emergency] Failed to set device ${deviceNum} (${id}): ${err.message}`);
        }
    }

    /**
     * Send a Telegram notification if configured.
     *
     * @param {string} text - Message text
     */
    async _emergencySendTelegram(text) {
        if (!this.config.emergencyTelegram) {
            return;
        }
        const inst = this.config.emergencyTelegramInst;
        if (!inst) {
            this.log.warn('[emergency] Telegram notification enabled but no instance configured');
            return;
        }
        const payload = this.config.emergencyTelegramChat
            ? { text, chat_id: this.config.emergencyTelegramChat }
            : { text };
        try {
            await this.sendToAsync(inst, 'send', payload);
            this.log.info(`[emergency] Telegram notification sent via ${inst}`);
        } catch (err) {
            this.log.warn(`[emergency] Telegram error (${inst}): ${err.message}`);
        }
    }

    /** Cancel the stability timer if running. */
    _emergencyCancelTimer() {
        if (this._emergencyStabilityTimer !== null) {
            this.clearTimeout(this._emergencyStabilityTimer);
            this._emergencyStabilityTimer = null;
        }
    }

    /**
     * Returns true when the onOffGridStatus value indicates off-grid operation.
     *
     * @param {ioBroker.StateValue|undefined} val - current onOffGridStatus value
     */
    _emergencyIsOffGrid(val) {
        return val !== 0 && val !== null && val !== undefined;
    }

    /**
     * Human-readable description of an onOffGridStatus value.
     *
     * @param {ioBroker.StateValue|undefined} val - current onOffGridStatus value
     */
    _emergencyModeName(val) {
        switch (val) {
            case 0:
                return 'On-Grid';
            case 1:
                return 'Off-Grid (automatic — grid failure)';
            case 2:
                return 'Off-Grid (manual — island mode)';
            default:
                return `Unknown (value: ${val})`;
        }
    }

    // =========================================================================
    // SigenMicro via the Sigenergy cloud
    // =========================================================================

    /**
     * Validate the cloud settings, create the base objects and schedule the first cycle.
     */
    async _cloudStart() {
        const mode = this.config.cloudApi === 'app' ? 'app' : 'openapi';
        const user = String(this.config.cloudUser || '').trim();
        const password = String(this.config.cloudPassword || '');
        if (!user || !password) {
            this.log.warn('SigenMicro cloud: no mySigen account or password configured — cloud polling disabled');
            return;
        }
        const region = this.config.cloudRegion || 'eu';
        if (this.config.cloudVerified !== settingsFingerprint(this.namespace, mode, region, user, password)) {
            this.log.warn(
                'SigenMicro cloud: the login has not been tested with the current settings — open the ' +
                    "'SigenMicro (Cloud)' tab, press 'Test login' and save. Cloud polling disabled",
            );
            return;
        }
        // Sigenergy limits OpenAPI device realtime data to about once per 5 minutes.
        const minInterval = mode === 'openapi' ? 300 : 30;
        const configured = Number(this.config.cloudInterval) || (mode === 'openapi' ? 300 : 60);
        this._cloudIntervalSec = Math.min(3600, Math.max(minInterval, configured));
        if (configured < minInterval) {
            this.log.info(`SigenMicro cloud: interval raised to the minimum of ${minInterval} s for '${mode}'`);
        }

        await this.setObjectNotExistsAsync('info.cloudConnection', {
            type: 'state',
            common: {
                name: 'Connected to the Sigenergy cloud',
                type: 'boolean',
                role: 'indicator.connected',
                read: true,
                write: false,
                def: false,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync('sigenmicro', {
            type: 'folder',
            common: { name: 'SigenMicro micro-inverters (cloud)' },
            native: {},
        });
        await this.setObjectNotExistsAsync('sigenmicro.totalPower', {
            type: 'state',
            common: {
                name: 'Total AC power of all SigenMicro',
                type: 'number',
                role: 'value.power.produced',
                unit: 'kW',
                read: true,
                write: false,
            },
            native: {},
        });
        await this.setStateAsync('info.cloudConnection', { val: false, ack: true });

        this.cloud = new SigenCloudClient({
            mode,
            region,
            user,
            password,
            debug: msg => this.log.debug(msg),
            sleep: ms => this._sleep(ms),
        });
        this.log.info(
            `SigenMicro cloud: using the ${mode === 'openapi' ? 'official Sigen OpenAPI' : 'mySigen app interface'} ` +
                `(region ${region}, every ${this._cloudIntervalSec} s)`,
        );
        this._cloudSchedule(2);
    }

    /**
     * Login test from the admin page ('Test login' button). Logs in once with the entered
     * settings — no device data is read. On success the fingerprint is returned as `native`,
     * so the admin page stores it in `cloudVerified`.
     *
     * @param {unknown} message - { api, region, user, password } from the admin page
     * @returns {Promise<object>} sendTo response for the admin page
     */
    async _cloudTestLogin(message) {
        const msg = message && typeof message === 'object' ? /** @type {Record<string, unknown>} */ (message) : null;
        const user = msg ? String(msg.user || '').trim() : '';
        const password = msg ? String(msg.password || '') : '';
        if (!user || !password) {
            return { error: 'cloudTestNoData' };
        }
        // Each test is one login (two attempts at most); five wrong passwords lock the account.
        if (Date.now() - this._cloudLastTest < 10000) {
            return { error: 'cloudTestBusy' };
        }
        this._cloudLastTest = Date.now();
        const mode = msg && msg.api === 'app' ? 'app' : 'openapi';
        const region = msg && typeof msg.region === 'string' && msg.region ? msg.region : 'eu';
        const client = new SigenCloudClient({
            mode,
            region,
            user,
            password,
            debug: m => this.log.debug(m),
            sleep: ms => this._sleep(ms),
        });
        try {
            await client.login();
        } catch (err) {
            this.log.warn(`SigenMicro cloud: login test failed: ${err.message}`);
            return { error: 'cloudTestFailed', args: [err.message] };
        }
        this.log.info(`SigenMicro cloud: login test successful (${mode}, region ${region})`);
        return {
            result: 'cloudTestOk',
            native: { cloudVerified: settingsFingerprint(this.namespace, mode, region, user, password) },
        };
    }

    /**
     * Schedule the next cloud cycle.
     *
     * @param {number} seconds - delay in seconds
     */
    _cloudSchedule(seconds) {
        if (this._stopped) {
            return;
        }
        if (this._cloudTimer) {
            this.clearTimeout(this._cloudTimer);
        }
        this._cloudTimer = this.setTimeout(() => {
            this._cloudTimer = null;
            this._cloudCycle().catch(err => this.log.error(`SigenMicro cloud: unexpected error: ${err.message}`));
        }, seconds * 1000);
    }

    /**
     * Log a cloud problem once as warning; repeats of the same message go to debug.
     *
     * @param {string} msg - message
     */
    _cloudWarn(msg) {
        if (msg !== this._cloudLastError) {
            this._cloudLastError = msg;
            this.log.warn(`SigenMicro cloud: ${msg}`);
        } else {
            this.log.debug(`SigenMicro cloud: ${msg}`);
        }
    }

    /**
     * One cloud cycle: (re-)discover the micro-inverters if needed, then read their live values.
     */
    async _cloudCycle() {
        if (this._stopped || !this.cloud) {
            return;
        }
        let next = this._cloudIntervalSec;
        try {
            const rediscover = !this._cloudDevices || Date.now() - this._cloudDiscoveredAt > 6 * 3600 * 1000;
            if (rediscover) {
                const devices = await this.cloud.discover();
                if (this._stopped) {
                    return;
                }
                this._cloudDevices = devices;
                this._cloudDiscoveredAt = Date.now();
                if (devices.length) {
                    this.log.info(
                        `SigenMicro cloud: found ${devices.length} micro-inverter(s): ${devices.map(d => d.sn).join(', ')}`,
                    );
                } else {
                    this._cloudWarn('no SigenMicro micro-inverter found in this mySigen account');
                }
                for (const dev of devices) {
                    await this._cloudCreateDeviceObjects(dev);
                }
            }

            let total = 0;
            let anyOnline = false;
            const devices = this._cloudDevices || [];
            for (const [i, dev] of devices.entries()) {
                if (i > 0) {
                    // spread the requests (OpenAPI: max. 10 requests per minute)
                    await this._sleep(this.cloud.mode === 'openapi' ? 7000 : 1000);
                }
                if (this._stopped) {
                    return;
                }
                try {
                    const rt = await this.cloud.readRealtime(dev);
                    await this._cloudWriteRealtime(dev, rt);
                    if (rt.online) {
                        anyOnline = true;
                        total += rt.activePower || 0;
                    }
                } catch (err) {
                    if (err.rateLimited || err.auth || err.fatal) {
                        throw err;
                    }
                    await this._cloudSetDeviceOffline(dev);
                    this._cloudWarn(`reading ${dev.sn} failed: ${err.message}`);
                }
            }
            if (devices.length) {
                await this.setStateAsync('sigenmicro.totalPower', {
                    val: anyOnline ? Math.round(total * 1000) / 1000 : 0,
                    ack: true,
                });
            }
            await this.setStateAsync('info.cloudConnection', { val: true, ack: true });
            if (this._cloudLastError) {
                this.log.info('SigenMicro cloud: connection OK again');
                this._cloudLastError = '';
            }
            this._cloudBackoff = 0;
        } catch (err) {
            if (this._stopped) {
                return;
            }
            await this.setStateAsync('info.cloudConnection', { val: false, ack: true });
            if (err.fatal) {
                this.log.error(
                    `SigenMicro cloud: ${err.message} — cloud polling stopped. ` +
                        'Please check the account in the adapter settings (tab "SigenMicro (Cloud)").',
                );
                return;
            }
            if (err.rateLimited) {
                // Sigenergy rejected the request due to its rate limit — just wait one interval.
                this._cloudWarn(`${err.message} — retrying in ${next} s`);
            } else {
                this._cloudBackoff = Math.min(3600, this._cloudBackoff ? this._cloudBackoff * 2 : next);
                next = Math.max(next, this._cloudBackoff);
                this._cloudWarn(`${err.message} — retrying in ${next} s`);
            }
        }
        this._cloudSchedule(next);
    }

    /**
     * Object id part for a serial number.
     *
     * @param {string} sn - serial number
     * @returns {string} sanitized id
     */
    _cloudDeviceId(sn) {
        return `sigenmicro.${String(sn).replace(this.FORBIDDEN_CHARS, '_').replace(/[.\s]/g, '_')}`;
    }

    /**
     * Create the device, channel and state objects of one micro-inverter.
     *
     * @param {import('./lib/sigenCloud').MicroDevice} dev - micro-inverter
     */
    async _cloudCreateDeviceObjects(dev) {
        const base = this._cloudDeviceId(dev.sn);
        if (this._cloudObjectsCreated.has(base)) {
            return;
        }
        await this.extendObjectAsync(base, {
            type: 'device',
            common: { name: dev.name ? `SigenMicro ${dev.name}` : `SigenMicro ${dev.sn}` },
            native: { sn: dev.sn },
        });
        /** @type {Array<[string, string, ioBroker.CommonType, string, string]>} */
        const states = [
            ['online', 'Online (reports live values)', 'boolean', 'indicator.reachable', ''],
            ['serialNumber', 'Serial number', 'string', 'info.serial', ''],
            ['firmware', 'Firmware version', 'string', 'info.firmware', ''],
            ['ratedPower', 'Rated active power', 'number', 'value.power', 'kW'],
            ['activePower', 'Active power (AC)', 'number', 'value.power.active', 'kW'],
            ['reactivePower', 'Reactive power', 'number', 'value.power.reactive', 'kvar'],
            ['pvPower', 'PV power (DC)', 'number', 'value.power.produced', 'kW'],
            ['gridVoltage', 'Grid voltage', 'number', 'value.voltage', 'V'],
            ['gridCurrent', 'Grid current', 'number', 'value.current', 'A'],
            ['gridFrequency', 'Grid frequency', 'number', 'value.frequency', 'Hz'],
            ['powerFactor', 'Power factor', 'number', 'value', ''],
            ['temperature', 'Internal temperature', 'number', 'value.temperature', '°C'],
            ['insulationResistance', 'Insulation resistance to ground', 'number', 'value', 'MΩ'],
            ['dailyYield', 'PV yield today', 'number', 'value.energy.produced', 'kWh'],
            ['totalYield', 'PV yield total', 'number', 'value.energy.produced', 'kWh'],
            ['lastUpdate', 'Last update from the cloud', 'number', 'value.time', ''],
        ];
        for (const [id, name, type, role, unit] of states) {
            /** @type {ioBroker.StateCommon} */
            const common = { name, type, role, read: true, write: false };
            if (unit) {
                common.unit = unit;
            }
            await this.setObjectNotExistsAsync(`${base}.${id}`, { type: 'state', common, native: {} });
        }
        await this.setStateAsync(`${base}.serialNumber`, { val: dev.sn, ack: true });
        await this.setStateAsync(`${base}.firmware`, { val: dev.firmware || null, ack: true });
        await this.setStateAsync(`${base}.ratedPower`, { val: dev.ratedPower, ack: true });
        this._cloudObjectsCreated.add(base);
    }

    /**
     * Create the channel and states of one PV input.
     *
     * @param {string} base - device object id
     * @param {number} n - PV input number (1-based)
     */
    async _cloudEnsurePvInput(base, n) {
        const ch = `${base}.pv${n}`;
        if (this._cloudObjectsCreated.has(ch)) {
            return;
        }
        await this.setObjectNotExistsAsync(ch, { type: 'channel', common: { name: `PV input ${n}` }, native: {} });
        for (const [id, name, role, unit] of [
            ['voltage', `PV${n} voltage`, 'value.voltage', 'V'],
            ['current', `PV${n} current`, 'value.current', 'A'],
            ['power', `PV${n} power`, 'value.power.produced', 'kW'],
        ]) {
            await this.setObjectNotExistsAsync(`${ch}.${id}`, {
                type: 'state',
                common: { name, type: 'number', role, unit, read: true, write: false },
                native: {},
            });
        }
        this._cloudObjectsCreated.add(ch);
    }

    /**
     * Write the live values of one micro-inverter.
     *
     * @param {import('./lib/sigenCloud').MicroDevice} dev - micro-inverter
     * @param {import('./lib/sigenCloud').MicroRealtime} rt - live values
     */
    async _cloudWriteRealtime(dev, rt) {
        const base = this._cloudDeviceId(dev.sn);
        await this._cloudCreateDeviceObjects(dev);
        /** @type {Array<[string, number|boolean|null]>} */
        const values = [
            ['online', rt.online],
            ['activePower', rt.activePower],
            ['reactivePower', rt.reactivePower],
            ['pvPower', rt.pvPower],
            ['gridVoltage', rt.gridVoltage],
            ['gridCurrent', rt.gridCurrent],
            ['gridFrequency', rt.gridFrequency],
            ['powerFactor', rt.powerFactor],
            ['temperature', rt.temperature],
            ['insulationResistance', rt.insulationResistance],
            ['dailyYield', rt.dailyYield],
            ['totalYield', rt.totalYield],
            ['lastUpdate', Date.now()],
        ];
        for (const [id, val] of values) {
            await this.setStateAsync(`${base}.${id}`, { val, ack: true });
        }
        for (const [i, pv] of rt.pv.entries()) {
            await this._cloudEnsurePvInput(base, i + 1);
            await this.setStateAsync(`${base}.pv${i + 1}.voltage`, { val: pv.voltage, ack: true });
            await this.setStateAsync(`${base}.pv${i + 1}.current`, { val: pv.current, ack: true });
            await this.setStateAsync(`${base}.pv${i + 1}.power`, { val: pv.power, ack: true });
        }
    }

    /**
     * Mark one micro-inverter as offline after a failed read.
     *
     * @param {import('./lib/sigenCloud').MicroDevice} dev - micro-inverter
     */
    async _cloudSetDeviceOffline(dev) {
        const base = this._cloudDeviceId(dev.sn);
        if (this._cloudObjectsCreated.has(base)) {
            await this.setStateAsync(`${base}.online`, { val: false, ack: true });
        }
    }

    // =========================================================================

    async onUnload(callback) {
        // Set the shutdown flag FIRST, before any async work, so any in-flight
        // async operation (modbus read, scan, setTimeout chain) can see it and abort
        // on its next loop iteration or guard check.
        this._stopped = true;
        this._emergencyCancelTimer();
        try {
            this.log.info('Sigenergy adapter shutting down...');
            if (this._pollTimer) {
                this.clearTimeout(this._pollTimer);
                this._pollTimer = null;
                this.log.debug('Poll timer cleared');
            }
            if (this._cloudTimer) {
                this.clearTimeout(this._cloudTimer);
                this._cloudTimer = null;
            }
            if (this.modbus) {
                await this.modbus.disconnect();
                this.log.debug('Modbus disconnected');
            }
            try {
                await this.setStateAsync('info.connection', { val: false, ack: true });
                if (this.config.cloudEnabled) {
                    await this.setStateAsync('info.cloudConnection', { val: false, ack: true });
                }
            } catch {
                // Adapter may already be disconnected from the DB at this point — ignore.
            }
            this.log.info('Sigenergy adapter stopped');
        } catch (e) {
            this.log.error(`Unload error: ${e.message}`);
        }
        callback();
    }

    /**
     * Sleep for given milliseconds
     *
     * @param {number} ms - Milliseconds to sleep
     * @returns {Promise<void>}
     */
    _sleep(ms) {
        return new Promise(resolve => this.setTimeout(resolve, ms));
    }
}

// Export for compact mode support
if (require.main !== module) {
    module.exports = options => new Sigenergy(options);
} else {
    new Sigenergy();
}
