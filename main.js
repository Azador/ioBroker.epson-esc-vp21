'use strict';

/*
 * Created with @iobroker/create-adapter v2.1.1
 */

const utils = require('@iobroker/adapter-core');
const Net = require('node:net');
const { isDeepStrictEqual } = require('node:util');
const {
    decodePower,
    decodeImevent,
    isQuery,
    enqueueCommand,
    extractReplies,
    codesFor,
    codeStates,
    toCode,
} = require('./lib/protocol');

const projector_name = 'projector';

// States whose ID was changed: old ID -> new ID (below projector_name)
const RENAMED_STATES = { ht_soft_focus_detail: 'hr_soft_focus_detail' };

// Wrong translations of the instance object names shipped up to version 0.3.3
const WRONG_NAME_TRANSLATIONS = ['项目', 'Vertaling:', '奇怪州'];

// ESC/VP.net handshake: request sent by us and the expected "OK" (status 0x20) reply
const HANDSHAKE_REQUEST = Buffer.from([
    0x45, 0x53, 0x43, 0x2f, 0x56, 0x50, 0x2e, 0x6e, 0x65, 0x74, 0x10, 0x03, 0x00, 0x00, 0x00, 0x00,
]);
const HANDSHAKE_PREFIX = 'ESC/VP.net\x10\x03';
const HANDSHAKE_LENGTH = 16;
const HANDSHAKE_STATUS_OK = 0x20;

const HANDSHAKE_TIMEOUT_MS = 10000; // connect + handshake
// The projector sometimes does not reply for 40 s or more (e.g. during warmup, after switching the
// input or the lamp mode), but it does not lose commands: it replies to them later in the order they
// were sent. So a command stays pending until its prompt arrives. After COMMAND_SLOW_MS the queued
// queries are dropped (they are polled again after the reply), after COMMAND_TIMEOUT_MS the
// connection is considered broken.
const COMMAND_SLOW_MS = 10000;
const COMMAND_TIMEOUT_MS = 60000;
const RECONNECT_MIN_DELAY_MS = 5000;
const RECONNECT_MAX_DELAY_MS = 300000;
const MAX_RX_BUFFER = 65536;
const DEFAULT_POLL_INTERVAL_S = 60;
const MAX_POLL_INTERVAL_S = 3600; // same limit as in the admin UI, far below the maximum timer delay

// Return codes of ERR? from the ESC/VP21 command guide; not every projector supports every code
const ERROR_CODES = {
    '00': 'No error',
    '01': 'Fan error',
    '03': 'Lamp failure at power on',
    '04': 'High internal temperature error',
    '06': 'Lamp error',
    '07': 'Open lamp cover door error',
    '08': 'Cinema filter error',
    '09': 'Electric dual-layered capacitor is disconnected',
    '0A': 'Auto iris error',
    '0B': 'Subsystem error',
    '0C': 'Low air flow error',
    '0D': 'Air filter air flow sensor error',
    '0E': 'Power supply unit error (ballast)',
    '0F': 'Shutter error',
    10: 'Cooling system error (Peltier element)',
    11: 'Cooling system error (pump)',
    12: 'Static iris error',
    13: 'Power supply unit error (disagreement of ballast)',
    14: 'Exhaust shutter error',
    15: 'Obstacle detection error',
    16: 'IF board discernment error',
    17: 'Communication error of stack projection function',
    18: 'I2C error',
    '1A': 'Lens shift error',
    '1B': 'Quartz polarizer error',
    '1C': 'No lens error',
    '1D': 'Subsystem error 2',
    '1E': 'Power supply voltage error',
    '1F': 'Other error',
};
const ERROR_CODES_LS12000 = {
    '00': 'No error',
    '01': 'Fan error',
    '04': 'Internal overheat',
    '06': 'Lamp error',
    '07': 'Upper case open',
    '0B': 'Subsystem error',
    FF: 'Other error',
};

const device_states = [
    {
        tag: 'PWR',
        id: 'power_state',
        name: 'Active state',
        poll_off: true,
        dev_type: null,
        common: { type: 'string', write: false, role: 'text' },
    },
    {
        tag: 'VKEYSTONE',
        id: 'vertical_keystone',
        name: 'Vertical Keystone',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'HKEYSTONE',
        id: 'horizontal_keystone',
        name: 'Horizontal Keystone',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'AUTOKEYSTONE',
        id: 'auto_keystone',
        name: 'Auto Keystone',
        poll_off: false,
        dev_type: null,
        common: { type: 'boolean', write: true, role: 'switch', on: 'ON', off: 'OFF' },
    },
    {
        tag: 'ASPECT',
        id: 'aspect',
        name: 'Aspect ratio',
        poll_off: false,
        dev_type: null,
        codes: {
            EHTW5650: { '00': 'Normal', 30: 'Auto', 40: 'Full', 50: 'Zoom' },
            EHLS12000: { 30: 'Auto', 40: 'Full', 50: 'H Zoom', 80: 'Anamorphic', 90: 'Horiz Squeeze' },
        },
        common: { type: 'string', write: true, role: 'state' },
    },
    {
        tag: 'LUMINANCE',
        id: 'luminance',
        name: 'Luminance',
        poll_off: false,
        dev_type: null,
        codes: { EHTW5650: { '00': 'High', '01': 'Low' } },
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'OVSCAN',
        id: 'ovscan',
        name: 'OVScan',
        poll_off: false,
        dev_type: null,
        codes: { default: { '00': 'Off', '02': '4%', '04': '8%', A0: 'Auto' } },
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'SOURCE',
        id: 'source',
        name: 'Source',
        poll_off: false,
        dev_type: null,
        codes: {
            EHTW5650: {
                // 10 (PC, signal detected automatically) also selects the PC input, the projector reports 11
                11: 'PC',
                30: 'HDMI1',
                A0: 'HDMI2',
                52: 'USB',
                53: 'LAN',
                56: 'Screen Mirroring',
            },
            EHLS12000: { 30: 'HDMI1', A0: 'HDMI2' },
        },
        common: { type: 'string', write: true, role: 'media.input' },
    },
    {
        tag: 'AUTOSEARCH',
        id: 'auto_source_search',
        name: 'Auto source search',
        poll_off: false,
        dev_type: null,
        common: { type: 'boolean', write: true, role: 'switch', on: '01', off: '00' },
    },
    {
        tag: 'BRIGHT',
        id: 'brightness',
        name: 'Brightness',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'CONTRAST',
        id: 'contrast',
        name: 'Contrast',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'DENSITY',
        id: 'density',
        name: 'Density',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'TINT',
        id: 'tint',
        name: 'Tint',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'SHARP',
        id: 'sharpness',
        name: 'Sharpness',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'CTEMP',
        id: 'color_temperature',
        name: 'Color temperature',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'CMODE',
        id: 'color_mode',
        name: 'Color mode',
        poll_off: false,
        dev_type: null,
        codes: {
            EHTW5650: {
                '06': 'Dynamic',
                '07': 'Natural',
                '0C': 'Living',
                15: 'Cinema',
                17: '3D Cinema',
                18: '3D Dynamic',
            },
            EHLS12000: {
                '06': 'Dynamic',
                '07': 'Natural',
                '0C': 'Bright Cinema',
                15: 'Cinema',
                20: 'B&W Cinema',
                23: 'Vivid',
            },
        },
        common: { type: 'string', write: true, role: 'state' },
    },
    {
        tag: 'NRS',
        id: 'noise_reduction_adj',
        name: 'Noise reduction adj',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'MPEGNRS',
        id: 'mpeg_noise_reduction',
        name: 'MPEG noise reduction',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'OFFSETR',
        id: 'offset_value_red',
        name: 'Offset value red',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'OFFSETG',
        id: 'offset_value_green',
        name: 'Offset value green',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'OFFSETB',
        id: 'offset_value_blue',
        name: 'Offset value blue',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'GAINR',
        id: 'gain_value_red',
        name: 'Gain value red',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'GAING',
        id: 'gain_value_green',
        name: 'Gain value green',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'GAINB',
        id: 'gain_value_blue',
        name: 'Gain value blue',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'GAMMA',
        id: 'gamma',
        name: 'Gamma',
        poll_off: false,
        dev_type: null,
        codes: {
            default: { 20: '2', 21: '1', 22: '0', 23: '-1', 24: '-2', F0: 'Custom' },
            EHLS12000: { 20: '2', 21: '1', 22: '0', 23: '-1', 24: '-2', F0: 'Dark Gamma Uplift' },
        },
        common: { type: 'string', write: true, role: 'state' },
    },
    {
        tag: 'DESTRENGTH',
        id: 'detail_enhancement',
        name: 'Detail enhancement',
        poll_off: false,
        dev_type: null,
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'MCFI',
        id: 'frame_interpolation',
        name: 'Frame interpolation',
        poll_off: false,
        dev_type: null,
        codes: { default: { '00': 'Off', '01': 'Low', '02': 'Normal', '03': 'High' } },
        common: { type: 'string', write: true, role: 'state' },
    },
    {
        tag: 'HREVERSE',
        id: 'horizontal_reverse',
        name: 'Horizontal reverse',
        poll_off: false,
        dev_type: null,
        common: { type: 'boolean', write: true, role: 'switch', on: 'ON', off: 'OFF' },
    },
    {
        tag: 'VREVERSE',
        id: 'vertical_reverse',
        name: 'Vertical reverse',
        poll_off: false,
        dev_type: null,
        common: { type: 'boolean', write: true, role: 'switch', on: 'ON', off: 'OFF' },
    },
    {
        tag: 'ILLUM',
        id: 'illumination',
        name: 'Illumination',
        poll_off: false,
        dev_type: null,
        common: { type: 'boolean', write: true, role: 'switch', on: '01', off: '00' },
    },
    {
        tag: 'LAMP',
        id: 'lamp_hours',
        name: 'Lamp hours',
        poll_off: true,
        dev_type: null,
        common: { type: 'number', write: false, role: 'value', unit: 'h' },
    },
    {
        tag: 'SNO',
        id: 'serial_number',
        name: 'Serial number',
        poll_off: true,
        dev_type: null,
        common: { type: 'string', write: false, role: 'text' },
    },
    {
        tag: 'SIGNAL',
        id: 'signal',
        name: 'Signal status',
        poll_off: false,
        dev_type: null,
        codes: {
            default: { '00': 'No signal', '01': '2D signal', '02': '3D signal', FF: 'Not supported signal' },
            EHLS12000: { '00': 'No signal', '01': 'Signal detected', FF: 'Not supported signal' },
        },
        common: { type: 'number', write: false, role: 'value' },
    },
    {
        // Home models answer ERR? also in standby, other models reply "ERR" there (state null).
        // The EH-TW5650 does not support ERR? at all.
        tag: 'ERR',
        id: 'error_code',
        name: 'Error code',
        poll_off: true,
        dev_type: ['generic', 'EHLS12000'],
        codes: { default: ERROR_CODES, EHLS12000: ERROR_CODES_LS12000 },
        // second state with the description of the code
        text: { id: 'error', name: 'Error' },
        common: { type: 'number', write: false, role: 'value' },
    },

    {
        tag: 'HPOS',
        id: 'horizontal_position',
        name: 'Horizontal position',
        poll_off: false,
        dev_type: ['EHTW5650'],
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'VPOS',
        id: 'vertical_position',
        name: 'Vertical position',
        poll_off: false,
        dev_type: ['EHTW5650'],
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'TRACKING',
        id: 'tracking',
        name: 'Tracking',
        poll_off: false,
        dev_type: ['EHTW5650'],
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'SYNC',
        id: 'sync_value',
        name: 'Sync value',
        poll_off: false,
        dev_type: ['EHTW5650'],
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'VOL',
        id: 'volume',
        name: 'Volume',
        poll_off: false,
        dev_type: ['EHTW5650'],
        common: { type: 'number', write: true, role: 'level.volume', min: 0, max: 255 },
    },
    {
        tag: 'WDNAME',
        id: 'wfd_display_name',
        name: 'WFD display name',
        poll_off: false,
        dev_type: ['EHTW5650'],
        common: { type: 'string', write: false, role: 'text' },
    },

    {
        tag: 'ZOOM',
        id: 'zoom',
        name: 'Zoom',
        poll_off: false,
        dev_type: ['EHLS12000'],
        common: { type: 'number', write: true, role: 'level', min: 0, max: 1023 },
    },
    {
        tag: 'FOCUS',
        id: 'focus',
        name: 'Focus',
        poll_off: false,
        dev_type: ['EHLS12000'],
        common: { type: 'number', write: true, role: 'level', min: 0, max: 1023 },
    },
    {
        tag: 'LENS',
        id: 'vertical_lens_shift',
        name: 'Vertical lens shift',
        poll_off: false,
        dev_type: ['EHLS12000'],
        common: { type: 'number', write: true, role: 'level', min: 0, max: 1023 },
    },
    {
        tag: 'HLENS',
        id: 'horizontal_lens_shift',
        name: 'Horizontal lens shift',
        poll_off: false,
        dev_type: ['EHLS12000'],
        common: { type: 'number', write: true, role: 'level', min: 0, max: 1023 },
    },
    {
        tag: 'SHRF',
        id: 'hr_fine_line_adjust',
        name: 'High resolution: Fine line adjust',
        poll_off: false,
        dev_type: ['EHLS12000'],
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'SHRS',
        id: 'hr_soft_focus_detail',
        name: 'High resolution: Soft focus detail',
        poll_off: false,
        dev_type: ['EHLS12000'],
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'CONTENHANCE',
        id: 'contrast_enhancement',
        name: 'Auto contrast enhancement',
        poll_off: false,
        dev_type: ['EHLS12000'],
        common: { type: 'number', write: true, role: 'level', min: 0, max: 255 },
    },
    {
        tag: 'ONTIME',
        id: 'operation_time',
        name: 'Operation time',
        poll_off: true,
        dev_type: ['EHLS12000'],
        common: { type: 'number', write: false, role: 'value', unit: 'h' },
    },
];

/**
 * @param {number} s poll interval in seconds
 * @returns {boolean} true if the interval can be used for the poll timer
 */
function isValidPollInterval(s) {
    return Number.isFinite(s) && s >= 1 && s <= MAX_POLL_INTERVAL_S;
}

class EpsonEscVp21 extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] adapter options
     */
    constructor(options) {
        super({
            ...options,
            name: 'epson-esc-vp21',
        });

        /** @type {Net.Socket | null} */
        this._client = null;
        /** @type {string[]} */
        this._pending_commands = [];
        /** @type {string | null} command sent to the projector, waiting for the ":" prompt */
        this._process_command = null;
        this._handshake_done = false;
        this._power = false;
        /** true while cooling down: only the standby data points are available */
        this._cooldown = false;
        /** number of prompts (":") still expected after IMEVENT messages, they belong to no command */
        this._imevent_prompts = 0;
        /** true while received data is processed: commands are sent afterwards */
        this._receiving = false;
        /** true if queued queries were dropped because the projector was busy */
        this._queries_dropped = false;
        /** true while the dropped queries are polled again: nothing is dropped a second time */
        this._repolling = false;
        this._rx = '';
        this._unloading = false;
        // Timing values, instance fields so that tests can shorten them
        this._timing = {
            handshake_timeout: HANDSHAKE_TIMEOUT_MS,
            command_slow: COMMAND_SLOW_MS,
            command_timeout: COMMAND_TIMEOUT_MS,
            reconnect_min_delay: RECONNECT_MIN_DELAY_MS,
            reconnect_max_delay: RECONNECT_MAX_DELAY_MS,
        };
        this._reconnect_delay = this._timing.reconnect_min_delay;

        /** @type {ioBroker.Timeout | null} */
        this._poll_timer = null;
        /** @type {ioBroker.Timeout | null} */
        this._command_timer = null;
        /** @type {ioBroker.Timeout | null} */
        this._reconnect_timer = null;

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    get pollIntervalMs() {
        const s = Number(this.config.poll_interval);
        return (isValidPollInterval(s) ? s : DEFAULT_POLL_INTERVAL_S) * 1000;
    }

    /**
     * Checks the configuration and logs every problem.
     *
     * @returns {boolean} false if the adapter cannot connect with this configuration
     */
    checkConfig() {
        if (!isValidPollInterval(Number(this.config.poll_interval))) {
            this.log.warn(
                `Invalid poll interval ${JSON.stringify(this.config.poll_interval)} (allowed: 1 - ${MAX_POLL_INTERVAL_S} s), using ${DEFAULT_POLL_INTERVAL_S} s`,
            );
        }

        let ok = true;
        if (typeof this.config.net_address !== 'string' || this.config.net_address.trim() === '') {
            this.log.error(
                'No network address configured, please enter the address of the projector in the adapter settings',
            );
            ok = false;
        }
        const port = Number(this.config.port_number);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            this.log.error(
                `Invalid port number ${JSON.stringify(this.config.port_number)} (allowed: 1 - 65535), please check the adapter settings`,
            );
            ok = false;
        }
        return ok;
    }

    hasDevType(dev_type) {
        return dev_type === null || dev_type.includes(this.config.device_type);
    }

    /**
     * @param {typeof device_states[number]} s entry of device_states
     * @returns {Record<string, string> | undefined} parameter codes for the configured device type
     */
    codesOf(s) {
        // the entries of device_states differ in their code tables, TypeScript cannot unify them
        return codesFor(/** @type {any} */ (s).codes, this.config.device_type);
    }

    // ---------------------------------------------------------------- command queue

    /**
     * Adds a command to the queue.
     * Queries already in the queue are not added twice. A set command replaces a still pending
     * set command for the same tag and is placed before the queued queries, so user actions
     * are not delayed by a running poll.
     *
     * @param {string} cmd command including the terminating "\r"
     */
    addCommand(cmd) {
        this._pending_commands = enqueueCommand(this._pending_commands, cmd);
        this.log.debug(`Queued command ${JSON.stringify(cmd)}, queue length ${this._pending_commands.length}`);
        this.processNextCommand();
    }

    processNextCommand() {
        if (!this._client || !this._handshake_done || this._process_command !== null || this._receiving) {
            return;
        }

        const cmd = this._pending_commands.shift();
        if (cmd === undefined) {
            this._repolling = false;
            this.schedulePoll();
            return;
        }

        this.log.debug(`Sending ${JSON.stringify(cmd)}, still in queue: ${this._pending_commands.length}`);
        this._process_command = cmd;
        this.startCommandTimer(this._timing.command_slow, this.onCommandSlow.bind(this));
        this._client.write(cmd, 'latin1');
    }

    commandFinished() {
        this.clearCommandTimer();
        this._process_command = null;
        if (this._queries_dropped) {
            // the projector replies again, read what was dropped
            this._queries_dropped = false;
            this._repolling = true;
            this.pollDeviceStatus();
        }
        this.processNextCommand();
    }

    /**
     * @param {number} ms time in ms
     * @param {() => void} [handler] called after the time, default onCommandTimeout
     */
    startCommandTimer(ms, handler) {
        this.clearCommandTimer();
        this._command_timer = this.setTimeout(handler ?? this.onCommandTimeout.bind(this), ms) ?? null;
    }

    clearCommandTimer() {
        if (this._command_timer !== null) {
            this.clearTimeout(this._command_timer);
            this._command_timer = null;
        }
    }

    onCommandTimeout() {
        this._command_timer = null;

        if (!this._handshake_done) {
            this.log.warn(`No handshake reply from projector within ${this._timing.handshake_timeout / 1000} s`);
            this.dropConnection();
            return;
        }

        this.log.warn(
            `No reply for command ${JSON.stringify(this._process_command)} within ${this._timing.command_timeout / 1000} s, reconnecting`,
        );
        this.dropConnection();
    }

    // The projector is busy: keep waiting for the reply, but drop the queued queries (set commands
    // of the user are kept), they are polled again once after the reply.
    onCommandSlow() {
        this.startCommandTimer(this._timing.command_timeout - this._timing.command_slow);
        if (this._repolling) {
            this.log.info(`No reply for command ${JSON.stringify(this._process_command)} yet, projector busy`);
            return;
        }

        const dropped = this._pending_commands.filter(isQuery).length;
        this._pending_commands = this._pending_commands.filter(c => !isQuery(c));
        if (dropped > 0) {
            this._queries_dropped = true;
        }
        this.log.info(
            `No reply for command ${JSON.stringify(this._process_command)} yet, projector busy, ${dropped} queued queries dropped`,
        );
    }

    // ---------------------------------------------------------------- polling

    schedulePoll() {
        if (this._poll_timer === null && !this._unloading) {
            this._poll_timer = this.setTimeout(this.onPollTimer.bind(this), this.pollIntervalMs) ?? null;
        }
    }

    onPollTimer() {
        this._poll_timer = null;
        this.pollDeviceStatus();
    }

    // Poll all device data points
    pollDeviceStatus() {
        for (const s of device_states) {
            if (((this._power && !this._cooldown) || s.poll_off) && this.hasDevType(s.dev_type)) {
                this.addCommand(`${s.tag}?\r`);
            }
        }
    }

    // ---------------------------------------------------------------- reply handling

    gotValue(name, val) {
        this.log.debug(`Processing reply: ${name} = ${val}`);

        if (name === 'PWR' || name === 'IMEVENT') {
            // IMEVENT: "0001 03 00000002 00000000 T1 F1", sent by the projector on its own when
            // the power state or the input changes; the second field is the power state
            const p = name === 'PWR' ? decodePower(val) : decodeImevent(val.split(' ')[1]);
            if (p) {
                this.setState(`${projector_name}.power_state`, p.power_state, true);
                this.setState(`${projector_name}.state`, p.power, true);
            }

            const was_polling_all = this._power && !this._cooldown;
            if (p) {
                this._power = p.power;
                this._cooldown = p.power_state === 'Cooldown';
            }
            if (name === 'IMEVENT' || (!was_polling_all && this._power && !this._cooldown)) {
                // more data points are available now, or something changed (e.g. the input)
                this.pollDeviceStatus();
            }
            return;
        }

        let handled = false;
        for (const s of device_states) {
            if (name === s.tag && this.hasDevType(s.dev_type)) {
                let v;
                if (s.common.type === 'number') {
                    // values with a code table are two-digit hexadecimal codes, e.g. "A0"
                    v = parseInt(val, this.codesOf(s) ? 16 : 10);
                    if (Number.isNaN(v)) {
                        this.log.warn(`Invalid number for ${s.id}: ${JSON.stringify(val)}`);
                        v = null;
                    }
                } else if (s.common.type === 'boolean') {
                    v = val === '1' || val === 'ON' || val === '01';
                } else {
                    v = val;
                }

                this.setState(`${projector_name}.${s.id}`, v, true);
                if (s.text) {
                    const codes = this.codesOf(s) ?? {};
                    const code = Object.keys(codes).find(c => c.toUpperCase() === val.toUpperCase());
                    this.setState(
                        `${projector_name}.${s.text.id}`,
                        v === null ? null : code ? codes[code] : `Unknown (${val})`,
                        true,
                    );
                }
                handled = true;
            }
        }

        if (!handled) {
            this.log.info(`Unknown reply: ${name} = ${val}`);
        }
    }

    gotState(name) {
        this.log.debug(`Processing reply state: ${name}`);

        if (name !== 'ERR') {
            this.log.warn(`Error, unknown state: ${name}`);
            return;
        }

        const cmd = this._process_command;
        if (cmd === null) {
            this.log.warn('Error reply without pending command');
            return;
        }

        if (cmd.startsWith('LAMP?')) {
            return;
        } // ignored

        let handled = false;
        for (const s of device_states) {
            if (cmd.startsWith(`${s.tag}?`) && this.hasDevType(s.dev_type)) {
                const v = s.common.type === 'number' || s.common.type === 'boolean' ? null : 'n/a';
                this.setState(`${projector_name}.${s.id}`, v, true);
                if (s.text) {
                    this.setState(`${projector_name}.${s.text.id}`, 'n/a', true);
                }
                handled = true;
            }
        }

        if (!handled) {
            this.log.warn(`Error reply for command: ${cmd.slice(0, -1)}`);
        }
    }

    /**
     * Handles one line received from the projector (without the terminating "\r").
     *
     * @param {string} line received line
     */
    gotLine(line) {
        if (line.startsWith('IMEVENT')) {
            // the projector terminates an IMEVENT with its own ":", see readFromDevice
            ++this._imevent_prompts;
        } else if (this._process_command === null) {
            this.log.warn(`Got unexpected spurious reply: ${JSON.stringify(line)}`);
        }

        const eq = line.indexOf('=');
        if (eq >= 0) {
            this.gotValue(line.slice(0, eq), line.slice(eq + 1));
        } else {
            this.gotState(line);
        }
    }

    /**
     * Collects received data and processes complete replies. TCP may split or merge replies
     * arbitrarily, so nothing is processed before it is complete.
     *
     * @param {Buffer} data data received from the socket
     */
    readFromDevice(data) {
        // raw data with visible control characters, to analyse the projector's behaviour
        this.log.debug(`Received ${JSON.stringify(data.toString('latin1'))}`);
        this._rx += data.toString('latin1');

        // A command is only sent after all received data is processed: otherwise a prompt in the
        // same data (e.g. of an IMEVENT or a late reply) would be taken as its reply.
        this._receiving = true;
        try {
            this.processReceived();
        } finally {
            this._receiving = false;
        }
        this.processNextCommand();
    }

    // Processes the received data in this._rx
    processReceived() {
        if (!this._handshake_done) {
            if (this._rx.length < HANDSHAKE_LENGTH) {
                return;
            }

            const reply = this._rx.slice(0, HANDSHAKE_LENGTH);
            this._rx = this._rx.slice(HANDSHAKE_LENGTH);

            if (!reply.startsWith(HANDSHAKE_PREFIX)) {
                this.log.error(`Unexpected handshake reply from projector: ${JSON.stringify(reply)}`);
                this.dropConnection();
                return;
            }

            const status = reply.charCodeAt(14);
            if (status !== HANDSHAKE_STATUS_OK) {
                this.log.error(`Projector refused connection, status 0x${status.toString(16)}`);
                this.dropConnection();
                return;
            }

            this.log.info('Connection to projector established');
            this._handshake_done = true;
            this._reconnect_delay = this._timing.reconnect_min_delay;
            this.clearCommandTimer();
            this._process_command = null;
            this.setState('info.connection', true, true);
            this.pollDeviceStatus();
        }

        const { items, rest } = extractReplies(this._rx);
        this._rx = rest;
        for (const item of items) {
            if ('prompt' in item) {
                if (this._imevent_prompts > 0) {
                    // end of an IMEVENT message, not the reply to the pending command
                    --this._imevent_prompts;
                    this.log.debug('Prompt of IMEVENT');
                    continue;
                }
                this.log.debug(`Prompt for ${JSON.stringify(this._process_command)}`);
                if (this._process_command !== null) {
                    this.commandFinished();
                }
            } else {
                this.gotLine(item.line);
            }
        }

        if (this._rx.length > MAX_RX_BUFFER) {
            this.log.warn('Receive buffer overflow, discarding data');
            this._rx = '';
        }
    }

    // ---------------------------------------------------------------- connection handling

    connectToDevice() {
        this._reconnect_timer = null;
        if (this._unloading) {
            return;
        }

        const port = Number(this.config.port_number);
        const host = this.config.net_address.trim();
        this.log.info(`Connecting to ${host}:${port}`);

        this._rx = '';
        this._handshake_done = false;
        this._process_command = null;
        this._imevent_prompts = 0;
        this._queries_dropped = false;
        this._repolling = false;
        this._receiving = false;

        const client = new Net.Socket();
        this._client = client;

        client.on('connect', () => {
            this.log.debug('TCP connection established, sending handshake');
            client.write(HANDSHAKE_REQUEST);
        });
        client.on('data', this.readFromDevice.bind(this));
        client.on('error', err => this.log.warn(`Connection error: ${err.message}`));
        client.on('close', () => this.onConnectionClosed(client));

        // Covers both the TCP connect and the handshake reply
        this.startCommandTimer(this._timing.handshake_timeout);
        client.connect({ port: port, host: host });
    }

    // Closes the current connection; reconnecting is triggered by the "close" event.
    dropConnection() {
        if (this._client) {
            this._client.destroy();
        }
    }

    /**
     * @param {Net.Socket} client the socket that was closed
     */
    onConnectionClosed(client) {
        if (client !== this._client) {
            return;
        } // an old socket

        this._client = null;
        this._handshake_done = false;
        this._process_command = null;
        this._pending_commands = [];
        this._rx = '';
        this.clearCommandTimer();
        if (this._poll_timer !== null) {
            this.clearTimeout(this._poll_timer);
            this._poll_timer = null;
        }

        if (this._unloading) {
            return;
        }

        this.setState('info.connection', false, true);
        this.log.info(`Connection to projector closed, reconnecting in ${this._reconnect_delay / 1000} s`);

        this._reconnect_timer = this.setTimeout(this.connectToDevice.bind(this), this._reconnect_delay) ?? null;
        this._reconnect_delay = Math.min(this._reconnect_delay * 2, this._timing.reconnect_max_delay);
    }

    // ---------------------------------------------------------------- adapter lifecycle

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    /**
     * Cleans up objects created by older adapter versions
     */
    async migrateObjects() {
        // js-controller keeps the names of existing instance objects on upgrade, so wrong
        // translations have to be replaced here. Names changed by the user are left alone.
        const instance_objects = require('./io-package.json').instanceObjects;
        for (const id of [projector_name, `${projector_name}.state`]) {
            const obj = await this.getObjectAsync(id);
            const name = obj?.common?.name;
            if (
                name &&
                typeof name === 'object' &&
                Object.values(name).some(n => WRONG_NAME_TRANSLATIONS.includes(n))
            ) {
                const new_name = instance_objects.find(o => o._id === id)?.common.name;
                if (new_name) {
                    this.log.info(`Correcting the translated names of object ${id}`);
                    await this.extendObjectAsync(id, { common: { name: new_name } });
                }
            }
        }

        for (const [old_id, new_id] of Object.entries(RENAMED_STATES)) {
            const id = `${projector_name}.${old_id}`;
            const obj = await this.getObjectAsync(id);
            if (!obj) {
                continue;
            }
            if (obj.common?.custom && Object.keys(obj.common.custom).length > 0) {
                this.log.warn(
                    `State ${id} was renamed to ${projector_name}.${new_id}. The old state has custom settings (e.g. history) and is kept, please move them to the new state and delete the old one.`,
                );
            } else {
                this.log.info(`Deleting state ${id}, it was renamed to ${projector_name}.${new_id}`);
                await this.delObjectAsync(id);
            }
        }
    }

    async onReady() {
        // Reset the connection indicator during startup
        await this.setStateAsync('info.connection', false, true);

        this.log.info(`config device_type: ${this.config.device_type}`);
        this.log.debug(
            `config net_address: ${this.config.net_address}, port_number: ${this.config.port_number}, poll_interval: ${this.config.poll_interval}`,
        );

        await this.migrateObjects();

        // extendObject also updates objects created by older adapter versions
        await this.extendObjectAsync(projector_name, {
            type: 'device',
            // common.name is defined (translated) in io-package.json, do not overwrite it here
            common: {},
            native: {},
        });

        await this.extendObjectAsync(`${projector_name}.state`, {
            type: 'state',
            // common.name is defined (translated) in io-package.json, do not overwrite it here
            common: {
                type: 'boolean',
                role: 'switch.power',
                read: true,
                write: true,
            },
            native: {},
        });

        for (const s of device_states) {
            if (this.hasDevType(s.dev_type)) {
                /** @type {Record<string, any>} */
                const common = {
                    name: s.name,
                    type: s.common.type,
                    role: s.common.role,
                    read: true,
                    write: s.common.write,
                };
                for (const key of ['min', 'max', 'unit']) {
                    if (key in s.common) {
                        common[key] = s.common[key];
                    }
                }
                const codes = this.codesOf(s);
                const states = codes ? codeStates(codes, s.common.type) : undefined;
                if (states) {
                    common.states = states;
                }

                const id = `${projector_name}.${s.id}`;
                await this.extendObjectAsync(id, {
                    type: 'state',
                    common: /** @type {ioBroker.StateCommon} */ (common),
                    native: {},
                });

                // extendObject merges common.states with the existing ones, so entries of an older
                // version or of another device type would remain: replace them completely
                const obj = await this.getObjectAsync(id);
                if (obj && !isDeepStrictEqual(obj.common.states, states)) {
                    if (states) {
                        obj.common.states = states;
                    } else {
                        delete obj.common.states;
                    }
                    await this.setObjectAsync(id, obj);
                }
                if (s.text) {
                    await this.extendObjectAsync(`${projector_name}.${s.text.id}`, {
                        type: 'state',
                        common: { name: s.text.name, type: 'string', role: 'text', read: true, write: false },
                        native: {},
                    });
                }
            }
        }

        this.subscribeStates(`${projector_name}.state`);
        for (const s of device_states) {
            if (s.common.write && this.hasDevType(s.dev_type)) {
                this.subscribeStates(`${projector_name}.${s.id}`);
            }
        }

        if (this.checkConfig()) {
            this.connectToDevice();
        }
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param {() => void} callback has to be called when cleanup is done
     */
    onUnload(callback) {
        try {
            this._unloading = true;

            for (const t of [this._poll_timer, this._command_timer, this._reconnect_timer]) {
                if (t !== null) {
                    this.clearTimeout(t);
                }
            }
            this._poll_timer = this._command_timer = this._reconnect_timer = null;

            if (this._client) {
                this._client.destroy();
                this._client = null;
            }

            this.setState('info.connection', false, true);
            callback();
        } catch {
            callback();
        }
    }

    /**
     * Converts a value written by the user into the parameter for the projector command.
     *
     * @param {typeof device_states[number]} s entry of device_states
     * @param {ioBroker.StateValue} val value written by the user
     * @returns {string | null} null if the value is invalid
     */
    toProjectorValue(s, val) {
        if (s.common.type === 'boolean') {
            return val ? String(s.common.on) : String(s.common.off);
        }

        // Parameters with a code table: only the known codes. String states without a known
        // table (e.g. device type "generic") accept any two-digit hexadecimal code.
        const codes = this.codesOf(s);
        if (codes || ('codes' in s && s.common.type === 'string')) {
            return toCode(codes, s.common.type, val);
        }

        if (s.common.type === 'number') {
            if (val === null || val === '' || typeof val === 'boolean') {
                return null;
            }
            const n = Number(val);
            if (!Number.isInteger(n)) {
                return null;
            }
            const min = 'min' in s.common ? s.common.min : undefined;
            const max = 'max' in s.common ? s.common.max : undefined;
            if ((min !== undefined && n < min) || (max !== undefined && n > max)) {
                return null;
            }
            return String(n);
        }

        return val === null ? null : String(val);
    }

    /**
     * Is called if a subscribed state changes
     *
     * @param {string} id full state id including the namespace
     * @param {ioBroker.State | null | undefined} state new state, null or undefined if it was deleted
     */
    onStateChange(id, state) {
        id = id.substring(this.namespace.length + 1);

        if (!state) {
            this.log.warn(`state ${id} deleted`);
            return;
        }

        if (state.ack) {
            return;
        }

        this.log.debug(`State changed: ${id} = ${JSON.stringify(state.val)}`);

        if (!this._handshake_done) {
            this.log.warn(
                `Not connected to projector, command for ${id} will be sent after the connection is established`,
            );
        }

        if (id === `${projector_name}.state`) {
            this.addCommand(state.val ? 'PWR ON\r' : 'PWR OFF\r');
            this.addCommand('PWR?\r');
            return;
        }

        for (const s of device_states) {
            if (id !== `${projector_name}.${s.id}` || !this.hasDevType(s.dev_type)) {
                continue;
            }

            const value = this.toProjectorValue(s, state.val);
            if (value === null) {
                this.log.warn(`Invalid value for ${id}: ${JSON.stringify(state.val)}`);
            } else {
                this.addCommand(`${s.tag} ${value}\r`);
            }

            // read back the value the projector actually accepted
            this.addCommand(`${s.tag}?\r`);
            return;
        }

        this.log.warn(`Unhandled object: ${id} = ${JSON.stringify(state.val)}`);
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    /**
     * @param {Partial<utils.AdapterOptions>} [options] adapter options
     */
    module.exports = options => new EpsonEscVp21(options);
} else {
    // otherwise start the instance directly
    new EpsonEscVp21();
}
