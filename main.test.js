'use strict';

/**
 * Unit tests for the ESC/VP21 protocol helpers and for the adapter running against a
 * simulated projector (real TCP socket on localhost, stubbed ioBroker adapter core).
 */

const { expect } = require('chai');
const EventEmitter = require('node:events');
const net = require('node:net');
const proxyquire = require('proxyquire');

const {
    decodePower,
    isQuery,
    commandTag,
    enqueueCommand,
    extractReplies,
    codesFor,
    codeStates,
    toCode,
} = require('./lib/protocol');

const HANDSHAKE_OK = Buffer.from([
    0x45, 0x53, 0x43, 0x2f, 0x56, 0x50, 0x2e, 0x6e, 0x65, 0x74, 0x10, 0x03, 0x00, 0x00, 0x20, 0x00,
]);

describe('protocol helpers', () => {
    describe('code tables', () => {
        const codes = { default: { '00': 'Off', A0: 'Auto' }, EHTW5650: { 30: 'HDMI1' } };

        it('selects the table of the device type or the default', () => {
            expect(codesFor(codes, 'EHTW5650')).to.deep.equal({ 30: 'HDMI1' });
            expect(codesFor(codes, 'generic')).to.deep.equal({ '00': 'Off', A0: 'Auto' });
            expect(codesFor({ EHTW5650: { 30: 'HDMI1' } }, 'generic')).to.equal(undefined);
            expect(codesFor(undefined, 'generic')).to.equal(undefined);
        });

        it('builds common.states', () => {
            expect(codeStates({ '00': 'Off', a0: 'Auto' }, 'number')).to.deep.equal({ 0: 'Off', 160: 'Auto' });
            expect(codeStates({ '06': 'Dynamic', a0: 'X' }, 'string')).to.deep.equal({ '06': 'Dynamic', A0: 'X' });
        });

        it('converts written values into codes', () => {
            const table = { '00': 'Off', '04': '8%', A0: 'Auto' };
            expect(toCode(table, 'number', 160)).to.equal('A0');
            expect(toCode(table, 'number', '4')).to.equal('04');
            expect(toCode(table, 'number', 3)).to.equal(null);
            expect(toCode(table, 'string', 'a0')).to.equal('A0');
            expect(toCode(table, 'string', 'A1')).to.equal(null);
            expect(toCode(undefined, 'string', '5f')).to.equal('5F');
            for (const val of ['5', 'ABC', 'ZZ', 42, null, true]) {
                expect(toCode(undefined, 'string', val)).to.equal(null);
            }
            for (const val of [256, -1, 1.5, '', null, true]) {
                expect(toCode(undefined, 'number', val)).to.equal(null);
            }
        });
    });

    describe('decodePower', () => {
        it('decodes known power states', () => {
            expect(decodePower('01')).to.deep.equal({ power_state: 'Lamp on', power: true });
            expect(decodePower('02').power).to.equal(true);
            expect(decodePower('03').power).to.equal(true);
            expect(decodePower('04')).to.deep.equal({ power_state: 'Standby, network on', power: false });
        });

        it('returns unknown for unexpected values', () => {
            expect(decodePower('99')).to.deep.equal({ power_state: 'unknown', power: false });
            expect(decodePower(/** @type {any} */ (undefined))).to.deep.equal({ power_state: 'unknown', power: false });
        });
    });

    describe('isQuery / commandTag', () => {
        it('distinguishes queries from set commands', () => {
            expect(isQuery('PWR?\r')).to.equal(true);
            expect(isQuery('PWR ON\r')).to.equal(false);
        });

        it('extracts the tag', () => {
            expect(commandTag('BRIGHT?\r')).to.equal('BRIGHT');
            expect(commandTag('BRIGHT 120\r')).to.equal('BRIGHT');
            expect(commandTag('PWR ON\r')).to.equal('PWR');
        });
    });

    describe('enqueueCommand', () => {
        it('does not add a query twice', () => {
            expect(enqueueCommand(['PWR?\r', 'LAMP?\r'], 'PWR?\r')).to.deep.equal(['PWR?\r', 'LAMP?\r']);
        });

        it('appends new queries', () => {
            expect(enqueueCommand(['PWR?\r'], 'LAMP?\r')).to.deep.equal(['PWR?\r', 'LAMP?\r']);
        });

        it('puts set commands before pending queries', () => {
            expect(enqueueCommand(['PWR?\r', 'LAMP?\r'], 'BRIGHT 10\r')).to.deep.equal([
                'BRIGHT 10\r',
                'PWR?\r',
                'LAMP?\r',
            ]);
        });

        it('keeps the order of set commands for different tags', () => {
            expect(enqueueCommand(['BRIGHT 10\r', 'PWR?\r'], 'CONTRAST 5\r')).to.deep.equal([
                'BRIGHT 10\r',
                'CONTRAST 5\r',
                'PWR?\r',
            ]);
        });

        it('replaces a pending set command for the same tag', () => {
            expect(enqueueCommand(['BRIGHT 10\r', 'CONTRAST 5\r', 'BRIGHT?\r'], 'BRIGHT 20\r')).to.deep.equal([
                'CONTRAST 5\r',
                'BRIGHT 20\r',
                'BRIGHT?\r',
            ]);
        });

        it('does not modify the given queue', () => {
            const q = ['PWR?\r'];
            enqueueCommand(q, 'BRIGHT 1\r');
            expect(q).to.deep.equal(['PWR?\r']);
        });
    });

    describe('extractReplies', () => {
        it('parses a value and the prompt', () => {
            expect(extractReplies('PWR=01\r:')).to.deep.equal({
                items: [{ line: 'PWR=01' }, { prompt: true }],
                rest: '',
            });
        });

        it('keeps incomplete data', () => {
            expect(extractReplies('PWR=0')).to.deep.equal({ items: [], rest: 'PWR=0' });
            expect(extractReplies('PWR=01\r:LAMP=1')).to.deep.equal({
                items: [{ line: 'PWR=01' }, { prompt: true }],
                rest: 'LAMP=1',
            });
        });

        it('handles merged replies, errors and empty lines', () => {
            expect(extractReplies('ERR\r:\r\nIMEVENT=0001 01 0 0 T1 F1\r')).to.deep.equal({
                items: [{ line: 'ERR' }, { prompt: true }, { line: 'IMEVENT=0001 01 0 0 T1 F1' }],
                rest: '',
            });
        });
    });
});

// -------------------------------------------------------------------------------- adapter

/**
 * Minimal stand-in for utils.Adapter from `@iobroker/adapter-core`
 */
class FakeAdapter extends EventEmitter {
    constructor(options) {
        super();
        this.name = options.name;
        this.namespace = `${options.name}.12`; // two-digit instance on purpose
        this.config = { net_address: '127.0.0.1', port_number: 0, poll_interval: 60, device_type: 'generic' };
        /** @type {Record<string, any>} */
        this.states = {};
        /** @type {Record<string, any>} */
        this.objects = {};
        /** @type {string[]} */
        this.logs = [];
        const log = level => msg => this.logs.push(`${level}: ${msg}`);
        this.log = {
            silly: log('silly'),
            debug: log('debug'),
            info: log('info'),
            warn: log('warn'),
            error: log('error'),
        };
    }
    setState(id, val) {
        this.states[id] = val;
    }
    async setStateAsync(id, val) {
        this.states[id] = val;
    }
    async extendObjectAsync(id, obj) {
        // like js-controller: common.states is merged with the existing states
        const old = this.objects[id] || {};
        const common = { ...old.common, ...obj.common };
        if (old.common?.states && obj.common?.states) {
            common.states = { ...old.common.states, ...obj.common.states };
        }
        this.objects[id] = { ...old, ...obj, common };
    }
    async setObjectAsync(id, obj) {
        this.objects[id] = obj;
    }
    async getObjectAsync(id) {
        return this.objects[id] || null;
    }
    async delObjectAsync(id) {
        delete this.objects[id];
    }
    subscribeStates() {
        /* not needed */
    }
    setTimeout(cb, ms, ...args) {
        return setTimeout(cb, ms, ...args);
    }
    clearTimeout(timer) {
        clearTimeout(timer);
    }
}

const createAdapter = proxyquire('./main', {
    '@iobroker/adapter-core': { Adapter: FakeAdapter, '@noCallThru': true },
});

/**
 * Simulated projector. Replies are split into two TCP chunks to exercise the receive buffer.
 */
class FakeProjector {
    constructor() {
        this.power = '04';
        /** @type {Record<string, () => string>} */
        this.values = { PWR: () => this.power, LAMP: () => '1234', SNO: () => 'X1Y2', BRIGHT: () => '128' };
        /** @type {string[]} */
        this.received = [];
        /** @type {Set<string>} commands that are never answered */
        this.hang = new Set();
        /** @type {Map<string, number>} commands that are answered late, delay in ms */
        this.delay = new Map();
        /** @type {Map<string, string>} data sent right after the reply to a command, e.g. an IMEVENT */
        this.extra = new Map();
        /** @type {Buffer} */
        this.handshake_reply = HANDSHAKE_OK;
        this.handshake_extra = '';
        this.connections = 0;
        /** @type {net.Socket[]} */
        this.sockets = [];
        this.server = net.createServer(this.onConnection.bind(this));
    }

    listen() {
        return new Promise(resolve =>
            this.server.listen(0, '127.0.0.1', () =>
                resolve(/** @type {net.AddressInfo} */ (this.server.address()).port),
            ),
        );
    }

    close() {
        for (const s of this.sockets) {
            s.destroy();
        }
        return new Promise(resolve => this.server.close(() => resolve(undefined)));
    }

    /**
     * Sends a message the projector sends on its own, e.g. an IMEVENT
     *
     * @param {string} msg message including "\r:"
     */
    sendEvent(msg) {
        for (const s of this.sockets) {
            s.write(msg, 'latin1');
        }
    }

    dropConnections() {
        for (const s of this.sockets) {
            s.destroy();
        }
        this.sockets = [];
    }

    onConnection(sock) {
        this.connections++;
        this.sockets.push(sock);
        let buf = '';
        let handshake_done = false;

        const send = s => {
            const half = Math.ceil(s.length / 2);
            sock.write(s.slice(0, half), 'latin1');
            setImmediate(() => !sock.destroyed && sock.write(s.slice(half), 'latin1'));
        };

        sock.on('error', () => {
            /* ignore */
        });
        sock.on('data', d => {
            buf += d.toString('latin1');
            if (!handshake_done) {
                if (buf.length < 16) {
                    return;
                }
                buf = buf.slice(16);
                handshake_done = true;
                sock.write(Buffer.concat([this.handshake_reply, Buffer.from(this.handshake_extra, 'latin1')]));
            }

            let i;
            while ((i = buf.indexOf('\r')) >= 0) {
                const cmd = buf.slice(0, i);
                buf = buf.slice(i + 1);
                this.received.push(cmd);
                if (this.hang.has(cmd)) {
                    continue;
                }

                const m = cmd.match(/^(\w+)(\?| (.*))$/);
                let reply;
                if (!m) {
                    reply = 'ERR\r:';
                } else if (m[2] === '?') {
                    const v = this.values[m[1]];
                    reply = v ? `${m[1]}=${v()}\r:` : 'ERR\r:';
                } else {
                    if (m[1] === 'PWR') {
                        this.power = m[3] === 'ON' ? '01' : '04';
                    }
                    reply = ':';
                }
                reply += this.extra.get(cmd) ?? '';
                const delay = this.delay.get(cmd);
                if (delay) {
                    setTimeout(() => !sock.destroyed && send(reply), delay);
                } else {
                    send(reply);
                }
            }
        });
    }
}

/**
 * @param {() => boolean} cond condition to wait for
 * @param {number} [timeout] maximum time to wait in ms
 */
async function waitFor(cond, timeout = 3000) {
    const start = Date.now();
    while (!cond()) {
        if (Date.now() - start > timeout) {
            throw new Error(`Condition not met within ${timeout} ms`);
        }
        await new Promise(r => setTimeout(r, 5));
    }
}

describe('adapter with simulated projector', function () {
    this.timeout(10000);

    /** @type {FakeProjector} */
    let projector;
    /** @type {any} */
    let adapter;

    async function start(device_type = 'generic') {
        const port = await projector.listen();
        adapter = createAdapter({});
        adapter.config.port_number = port;
        adapter.config.device_type = device_type;
        adapter._timing.reconnect_min_delay = 50;
        adapter._reconnect_delay = 50;
        adapter.emit('ready');
        await waitFor(() => adapter.states['info.connection'] === true);
    }

    beforeEach(() => {
        projector = new FakeProjector();
    });

    afterEach(async () => {
        if (adapter) {
            await new Promise(r => adapter.emit('unload', r));
        }
        adapter = null;
        await projector.close();
    });

    it('connects and polls the states available in standby', async () => {
        await start();
        await waitFor(() => adapter.states['projector.serial_number'] === 'X1Y2');
        expect(adapter.states['projector.power_state']).to.equal('Standby, network on');
        expect(adapter.states['projector.state']).to.equal(false);
        expect(adapter.states['projector.lamp_hours']).to.equal(1234);
        expect(projector.received).to.not.include('BRIGHT?');
        expect(adapter.logs.filter(l => l.startsWith('warn') || l.startsWith('error'))).to.deep.equal([]);
    });

    it('handles an IMEVENT in the same chunk as the handshake reply', async () => {
        projector.handshake_extra = 'IMEVENT=0001 01 00000000 00000000 T1 F1\r';
        await start();
        await waitFor(() => adapter.states['projector.power_state'] !== undefined);
        expect(adapter.logs.filter(l => l.startsWith('warn'))).to.deep.equal([]);
    });

    it('does not connect if the projector refuses the handshake', async () => {
        projector.handshake_reply = Buffer.from([
            0x45, 0x53, 0x43, 0x2f, 0x56, 0x50, 0x2e, 0x6e, 0x65, 0x74, 0x10, 0x03, 0x00, 0x00, 0x53, 0x00,
        ]);
        const port = await projector.listen();
        adapter = createAdapter({});
        adapter.config.port_number = port;
        adapter._reconnect_delay = 1000;
        adapter.emit('ready');
        await waitFor(() => adapter.logs.some(l => l.includes('refused connection, status 0x53')));
        expect(adapter.states['info.connection']).to.equal(false);
    });

    it('powers on (instance >= 10) and polls everything afterwards', async () => {
        await start();
        adapter.emit('stateChange', `${adapter.namespace}.projector.state`, { val: true, ack: false });
        await waitFor(() => adapter.states['projector.brightness'] === 128);
        expect(projector.received).to.include('PWR ON');
        expect(adapter.states['projector.state']).to.equal(true);
        expect(adapter.states['projector.power_state']).to.equal('Lamp on');
    });

    it('sets unsupported number states to null on ERR', async () => {
        projector.power = '01';
        await start();
        await waitFor(() => 'projector.contrast' in adapter.states);
        expect(adapter.states['projector.contrast']).to.equal(null);
        expect(adapter.states['projector.wfd_display_name']).to.equal(undefined); // not for device type generic
    });

    it('sends only the last of several quick changes of the same value', async () => {
        projector.power = '01';
        await start();
        projector.received = [];
        adapter.emit('stateChange', `${adapter.namespace}.projector.brightness`, { val: 100, ack: false });
        adapter.emit('stateChange', `${adapter.namespace}.projector.brightness`, { val: 120, ack: false });
        await waitFor(() => projector.received.includes('BRIGHT?'));
        const sets = projector.received.filter(c => c.startsWith('BRIGHT '));
        expect(sets[sets.length - 1]).to.equal('BRIGHT 120');
        expect(sets.length).to.be.at.most(2);
    });

    it('converts boolean states into the projector values', async () => {
        projector.power = '01';
        await start();
        adapter.emit('stateChange', `${adapter.namespace}.projector.auto_keystone`, { val: true, ack: false });
        adapter.emit('stateChange', `${adapter.namespace}.projector.illumination`, { val: false, ack: false });
        await waitFor(() => projector.received.includes('ILLUM 00'));
        expect(projector.received).to.include('AUTOKEYSTONE ON');
    });

    it('creates objects with role, min, max and unit', async () => {
        await start();
        expect(adapter.objects['projector.brightness'].common).to.include({
            type: 'number',
            role: 'level',
            min: 0,
            max: 255,
            write: true,
        });
        expect(adapter.objects['projector.lamp_hours'].common).to.include({ role: 'value', unit: 'h', write: false });
        expect(adapter.objects['projector.auto_keystone'].common).to.not.have.any.keys('on', 'off');
        expect(adapter.objects).to.not.have.property('projector.zoom'); // only for EH-LS12000
    });

    it('does not send invalid values', async () => {
        projector.power = '01';
        await start();
        for (const val of [300, -1, 1.5, 'abc', null]) {
            adapter.emit('stateChange', `${adapter.namespace}.projector.brightness`, { val, ack: false });
        }
        adapter.emit('stateChange', `${adapter.namespace}.projector.contrast`, { val: '42', ack: false });
        await waitFor(() => projector.received.includes('CONTRAST 42'));
        expect(projector.received.filter(c => c.startsWith('BRIGHT '))).to.deep.equal([]);
        expect(adapter.logs.filter(l => l.includes('Invalid value for projector.brightness'))).to.have.length(5);
    });

    it('creates selection states with the codes of the device type', async () => {
        await start('EHTW5650');
        expect(adapter.objects['projector.aspect'].common).to.include({ type: 'string', role: 'state', write: true });
        expect(adapter.objects['projector.aspect'].common.states).to.deep.equal({
            '00': 'Normal',
            30: 'Auto',
            40: 'Full',
            50: 'Zoom',
        });
        expect(adapter.objects['projector.source'].common.role).to.equal('media.input');
        expect(adapter.objects['projector.ovscan'].common.states).to.deep.equal({
            0: 'Off',
            2: '4%',
            4: '8%',
            160: 'Auto',
        });
        expect(adapter.objects['projector.luminance'].common.states).to.deep.equal({ 0: 'High', 1: 'Low' });
    });

    it('creates selection states without a code table for device type generic', async () => {
        await start();
        expect(adapter.objects['projector.aspect'].common).to.not.have.property('states');
        expect(adapter.objects['projector.luminance'].common).to.not.have.property('states');
        expect(adapter.objects['projector.frame_interpolation'].common.states).to.include({ '02': 'Normal' });
    });

    it('replaces the states of objects created by an older version or for another device type', async () => {
        const port = await projector.listen();
        adapter = createAdapter({});
        adapter.config.port_number = port;
        adapter.config.device_type = 'EHTW5650';
        adapter.objects['projector.source'] = {
            type: 'state',
            common: { name: 'Source', type: 'string', states: { 10: 'PC', 11: 'PC (RGB analog)', 30: 'HDMI1' } },
            native: {},
        };
        adapter.objects['projector.aspect'] = {
            type: 'state',
            common: { name: 'Aspect ratio', type: 'string', states: { '00': 'Normal' } },
            native: {},
        };
        adapter.emit('ready');
        await waitFor(() => adapter.states['info.connection'] === true);
        expect(adapter.objects['projector.source'].common.states).to.deep.equal({
            11: 'PC',
            30: 'HDMI1',
            A0: 'HDMI2',
            52: 'USB',
            53: 'LAN',
            56: 'Screen Mirroring',
        });
        await new Promise(r => adapter.emit('unload', r));

        // device type changed to generic: aspect has no list of codes there
        const objects = adapter.objects;
        adapter = createAdapter({});
        adapter.config.port_number = port;
        adapter.objects = objects;
        adapter.emit('ready');
        await waitFor(() => adapter.states['info.connection'] === true);
        expect(adapter.objects['projector.aspect'].common).to.not.have.property('states');
        expect(adapter.objects['projector.aspect'].common.name).to.equal('Aspect ratio');
    });

    it('reads hexadecimal codes into number states', async () => {
        projector.power = '01';
        projector.values.OVSCAN = () => 'A0';
        projector.values.LUMINANCE = () => '01';
        await start('EHTW5650');
        await waitFor(() => 'projector.ovscan' in adapter.states && 'projector.luminance' in adapter.states);
        expect(adapter.states['projector.ovscan']).to.equal(160);
        expect(adapter.states['projector.luminance']).to.equal(1);
    });

    it('sends codes for selection states', async () => {
        projector.power = '01';
        await start('EHTW5650');
        const set = (id, val) =>
            adapter.emit('stateChange', `${adapter.namespace}.projector.${id}`, { val, ack: false });
        set('aspect', '30');
        set('source', 'a0');
        set('ovscan', 160);
        set('luminance', 1);
        set('color_mode', '23'); // only on EH-LS12000
        set('gamma', 'F0');
        await waitFor(() => projector.received.includes('GAMMA?'));
        expect(projector.received).to.include.members([
            'ASPECT 30',
            'SOURCE A0',
            'OVSCAN A0',
            'LUMINANCE 01',
            'GAMMA F0',
        ]);
        expect(projector.received.filter(c => c.startsWith('CMODE '))).to.deep.equal([]);
        expect(adapter.logs).to.include('warn: Invalid value for projector.color_mode: "23"');
    });

    it('accepts any two-digit code for string selections of device type generic', async () => {
        projector.power = '01';
        await start();
        adapter.emit('stateChange', `${adapter.namespace}.projector.aspect`, { val: '5f', ack: false });
        adapter.emit('stateChange', `${adapter.namespace}.projector.luminance`, { val: 200, ack: false });
        await waitFor(() => projector.received.includes('LUMINANCE?'));
        expect(projector.received).to.include.members(['ASPECT 5F', 'LUMINANCE 200']);
    });

    it('reads the error code with its description, also in standby', async () => {
        projector.values.ERR = () => '04';
        await start();
        await waitFor(() => 'projector.error' in adapter.states);
        expect(adapter.states['projector.error_code']).to.equal(4);
        expect(adapter.states['projector.error']).to.equal('High internal temperature error');
        expect(adapter.objects['projector.error_code'].common.states).to.include({ 0: 'No error', 31: 'Other error' });
        expect(adapter.objects['projector.error'].common).to.include({ type: 'string', role: 'text', write: false });
    });

    it('names unknown error codes and sets the error states if ERR? is not supported', async () => {
        projector.values.ERR = () => '2b';
        await start('EHLS12000');
        await waitFor(() => 'projector.error' in adapter.states);
        expect(adapter.states['projector.error_code']).to.equal(0x2b);
        expect(adapter.states['projector.error']).to.equal('Unknown (2b)');

        delete projector.values.ERR;
        adapter.pollDeviceStatus();
        await waitFor(() => adapter.states['projector.error'] === 'n/a');
        expect(adapter.states['projector.error_code']).to.equal(null);
    });

    it('reads the signal status while the projector is on', async () => {
        projector.values.SIGNAL = () => '02';
        await start('EHTW5650');
        await waitFor(() => adapter.states['projector.serial_number'] === 'X1Y2');
        expect(projector.received).to.not.include('SIGNAL?');
        projector.power = '01';
        adapter.pollDeviceStatus();
        await waitFor(() => adapter.states['projector.signal'] === 2);
        expect(adapter.objects['projector.signal'].common.states).to.include({
            2: '3D signal',
            255: 'Not supported signal',
        });
    });

    it('sets number states to null for non-numeric replies', async () => {
        projector.values.LAMP = () => 'xyz';
        await start();
        await waitFor(() => 'projector.lamp_hours' in adapter.states);
        expect(adapter.states['projector.lamp_hours']).to.equal(null);
    });

    it('waits for a late reply and polls the dropped queries again', async () => {
        projector.delay.set('LAMP?', 400);
        const port = await projector.listen();
        adapter = createAdapter({});
        adapter.config.port_number = port;
        adapter._timing.command_slow = 100;
        adapter.emit('ready');
        await waitFor(() => adapter.logs.some(l => l.includes('"LAMP?\\r" yet, projector busy, 2 queued queries')));
        expect(projector.received).to.deep.equal(['PWR?', 'LAMP?']); // nothing sent while waiting
        await waitFor(() => adapter.states['projector.error'] === 'n/a');
        expect(adapter.states['projector.serial_number']).to.equal('X1Y2');
        expect(adapter.states['projector.lamp_hours']).to.equal(1234);
        // polled again once; LAMP? is slow again, but nothing is dropped a second time
        expect(projector.received).to.deep.equal(['PWR?', 'LAMP?', 'PWR?', 'LAMP?', 'SNO?', 'ERR?']);
        expect(adapter.logs.filter(l => l.startsWith('warn'))).to.deep.equal([]);
        expect(projector.connections).to.equal(1);
    });

    it('keeps set commands of the user while the projector is busy', async () => {
        projector.power = '01';
        await start();
        adapter._timing.command_slow = 100;
        projector.delay.set('BRIGHT?', 300);
        projector.received = [];
        adapter.pollDeviceStatus();
        await waitFor(() => projector.received.includes('BRIGHT?'));
        adapter.emit('stateChange', `${adapter.namespace}.projector.contrast`, { val: 42, ack: false });
        await waitFor(() => projector.received.includes('CONTRAST 42'));
        expect(adapter.logs.some(l => l.includes('projector busy'))).to.equal(true);
        // sent right after the late reply, before the queries are polled again
        expect(projector.received[projector.received.indexOf('BRIGHT?') + 1]).to.equal('CONTRAST 42');
        projector.delay.delete('BRIGHT?');
    });

    it('reconnects if the projector does not reply for a long time', async () => {
        projector.hang.add('LAMP?');
        const port = await projector.listen();
        adapter = createAdapter({});
        adapter.config.port_number = port;
        adapter._timing.command_slow = 50;
        adapter._timing.command_timeout = 150;
        adapter._timing.reconnect_min_delay = 50;
        adapter.emit('ready');
        await waitFor(() => projector.connections >= 2);
        expect(adapter.logs.some(l => l.includes('No reply for command "LAMP?\\r" within'))).to.equal(true);
        projector.hang.delete('LAMP?');
    });

    it('does not take a prompt that follows a reply in the same data as reply to the next command', async () => {
        projector.extra.set('PWR?', 'IMEVENT=0001 03 00000000 00000000 T1 F1\r:');
        projector.power = '01';
        await start('EHTW5650');
        await waitFor(() => adapter.states['projector.wfd_display_name'] !== undefined);
        projector.extra.delete('PWR?');
        expect(adapter.logs.filter(l => l.startsWith('warn'))).to.deep.equal([]);
        expect(adapter.logs.filter(l => l.includes('Prompt for null'))).to.deep.equal([]);
    });

    it('does not take the prompt of an IMEVENT as reply to the pending command', async () => {
        await start('EHTW5650');
        await waitFor(() => adapter.states['projector.serial_number'] === 'X1Y2');
        projector.power = '01';
        projector.sendEvent('IMEVENT=0001 02 00000000 00000000 T1 F1\r:');
        await waitFor(() => adapter.states['projector.brightness'] === 128);
        expect(adapter.states['projector.power_state']).to.equal('Lamp on');
        expect(adapter.logs.filter(l => l.startsWith('warn'))).to.deep.equal([]);
        expect(adapter.logs.filter(l => l.includes('Prompt for null'))).to.deep.equal([]);
    });

    it('decodes the power state of IMEVENT messages', async () => {
        const idle = () => waitFor(() => adapter._process_command === null && adapter._pending_commands.length === 0);
        projector.power = '01';
        await start('EHTW5650');
        await waitFor(() => adapter.states['projector.brightness'] === 128);
        await idle();
        projector.received = [];
        projector.sendEvent('IMEVENT=0001 03 00000000 00000000 T1 F1\r:');
        await waitFor(() => projector.received.includes('WDNAME?')); // all, the input may have changed
        expect(adapter.states['projector.power_state']).to.equal('Lamp on');
        await idle();

        projector.power = '03';
        projector.received = [];
        projector.sendEvent('IMEVENT=0001 04 00000000 00000000 T1 F1\r:');
        await waitFor(() => projector.received.includes('SNO?'));
        await idle();
        expect(adapter.states['projector.power_state']).to.equal('Cooldown');
        expect(adapter.states['projector.state']).to.equal(true);
        expect(projector.received).to.not.include('BRIGHT?'); // not available while cooling down

        projector.power = '04';
        projector.sendEvent('IMEVENT=0001 01 00000000 00000000 T1 F1\r:');
        await waitFor(() => adapter.states['projector.state'] === false);
        expect(adapter.states['projector.power_state']).to.equal('Standby, network on');
        expect(adapter.objects).to.not.have.property('projector.error_code'); // ERR? not on EH-TW5650
    });

    it('reconnects after the connection was lost', async () => {
        await start();
        projector.dropConnections();
        await waitFor(() => adapter.states['info.connection'] === false);
        await waitFor(() => adapter.states['info.connection'] === true);
        expect(projector.connections).to.equal(2);
    });

    it('does not reconnect after unload', async () => {
        await start();
        await new Promise(r => adapter.emit('unload', r));
        expect(adapter.states['info.connection']).to.equal(false);
        await new Promise(r => setTimeout(r, 200));
        expect(projector.connections).to.equal(1);
        adapter = null;
    });
    for (const [what, config, message] of [
        ['an empty network address', { net_address: ' ' }, 'No network address configured'],
        ['a port number out of range', { port_number: 70000 }, 'Invalid port number 70000'],
        ['a non-numeric port number', { port_number: 'abc' }, 'Invalid port number "abc"'],
    ]) {
        it(`does not connect with ${what}`, async () => {
            await projector.listen();
            adapter = createAdapter({});
            Object.assign(adapter.config, config);
            adapter.emit('ready');
            await waitFor(() => adapter.logs.some(l => l.startsWith('error') && l.includes(message)));
            await new Promise(r => setTimeout(r, 100));
            expect(projector.connections).to.equal(0);
            expect(adapter.states['info.connection']).to.equal(false);
        });
    }

    it('uses the default poll interval for invalid values', async () => {
        await start();
        for (const val of [0, -5, 'abc', 3601, 1e10]) {
            adapter.config.poll_interval = val;
            expect(adapter.pollIntervalMs, String(val)).to.equal(60000);
        }
        adapter.config.poll_interval = 3600;
        expect(adapter.pollIntervalMs).to.equal(3600000);
        expect(adapter.checkConfig()).to.equal(true);
        adapter.config.poll_interval = 1e10;
        expect(adapter.checkConfig()).to.equal(true); // only a warning, the adapter still works
        expect(
            adapter.logs.some(l => l.startsWith('warn') && l.includes('Invalid poll interval 10000000000')),
        ).to.equal(true);
    });

    it('does not overwrite the translated names of the instance objects', async () => {
        await start();
        expect(adapter.objects['projector'].common).to.not.have.property('name');
        expect(adapter.objects['projector.state'].common).to.not.have.property('name');
    });

    it('replaces wrong translations of the instance object names', async () => {
        const io_package = require('./io-package.json');
        const names = id => io_package.instanceObjects.find(o => o._id === id)?.common.name;
        adapter = createAdapter({});
        adapter.config.net_address = '';
        adapter.objects['projector'] = { type: 'device', common: { name: { ...names('projector'), 'zh-cn': '项目' } } };
        adapter.objects['projector.state'] = {
            type: 'state',
            common: { name: { ...names('projector.state'), nl: 'Vertaling:', 'zh-cn': '奇怪州' } },
        };
        adapter.emit('ready');
        await waitFor(() => adapter.logs.some(l => l.includes('No network address configured')));
        expect(adapter.objects['projector'].common.name).to.deep.equal(names('projector'));
        expect(adapter.objects['projector.state'].common.name).to.deep.equal(names('projector.state'));
        expect(adapter.objects['projector.state'].common.role).to.equal('switch.power');
    });

    it('keeps names changed by the user', async () => {
        adapter = createAdapter({});
        adapter.config.net_address = '';
        adapter.objects['projector'] = { type: 'device', common: { name: 'My beamer' } };
        adapter.emit('ready');
        await waitFor(() => adapter.logs.some(l => l.includes('No network address configured')));
        expect(adapter.objects['projector'].common.name).to.equal('My beamer');
    });

    it('deletes renamed states unless they have custom settings', async () => {
        adapter = createAdapter({});
        adapter.config.net_address = '';
        adapter.objects['projector.ht_soft_focus_detail'] = { type: 'state', common: { name: 'old' } };
        adapter.emit('ready');
        await waitFor(() => adapter.logs.some(l => l.includes('No network address configured')));
        expect(adapter.objects).to.not.have.property('projector.ht_soft_focus_detail');
        await new Promise(r => adapter.emit('unload', r));

        adapter = createAdapter({});
        adapter.config.net_address = '';
        adapter.objects['projector.ht_soft_focus_detail'] = {
            type: 'state',
            common: { name: 'old', custom: { 'history.0': { enabled: true } } },
        };
        adapter.emit('ready');
        await waitFor(() => adapter.logs.some(l => l.includes('No network address configured')));
        expect(adapter.objects).to.have.property('projector.ht_soft_focus_detail');
        expect(
            adapter.logs.some(l => l.startsWith('warn') && l.includes('was renamed to projector.hr_soft_focus_detail')),
        ).to.equal(true);
    });
});
