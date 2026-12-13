'use strict';

/*
 * Pure helper functions for the ESC/VP21 protocol (no adapter or socket dependencies).
 */

/**
 * Maps the power value of PWR / IMEVENT replies to a readable state.
 *
 * @param {string} val value of the PWR or IMEVENT reply, e.g. "01"
 * @returns {{power_state: string, power: boolean}} readable power state and whether the projector is on
 */
function decodePower(val) {
    switch (val) {
        case '00':
            return { power_state: 'Standby, network off', power: false };
        case '01':
            return { power_state: 'Lamp on', power: true };
        case '02':
            return { power_state: 'Warmup', power: true };
        case '03':
            return { power_state: 'Cooldown', power: true };
        case '04':
            return { power_state: 'Standby, network on', power: false };
        case '05':
            return { power_state: 'Abnormality standby', power: false };
        default:
            return { power_state: 'unknown', power: false };
    }
}

/**
 * Maps the power field of an IMEVENT message to a readable state. IMEVENT uses other codes than
 * PWR?: "IMEVENT=0001 03 00000000 00000000 T1 F1" is sent while the projector is on.
 *
 * @param {string} val second field of the IMEVENT message, e.g. "03"
 * @returns {{power_state: string, power: boolean} | null} null for unknown codes
 */
function decodeImevent(val) {
    switch (val) {
        case '01':
            return { power_state: 'Standby, network on', power: false };
        case '02':
            return { power_state: 'Warmup', power: true };
        case '03':
            return { power_state: 'Lamp on', power: true };
        case '04':
            return { power_state: 'Cooldown', power: true };
        default:
            return null;
    }
}

/**
 * @param {string} cmd command including the terminating "\r"
 * @returns {boolean} true if the command is a query ("TAG?\r")
 */
function isQuery(cmd) {
    return cmd.endsWith('?\r');
}

/**
 * @param {string} cmd command including the terminating "\r"
 * @returns {string} the tag of a command, e.g. "BRIGHT" for "BRIGHT 120\r"
 */
function commandTag(cmd) {
    return cmd.replace(/[?\r].*$/s, '').split(' ')[0];
}

/**
 * Returns a new queue with the command added.
 * Queries already in the queue are not added twice. A set command replaces a still pending
 * set command for the same tag and is placed before the queued queries, so user actions
 * are not delayed by a running poll.
 *
 * @param {string[]} queue current command queue (not modified)
 * @param {string} cmd command to add, including the terminating "\r"
 * @returns {string[]} the new queue
 */
function enqueueCommand(queue, cmd) {
    if (isQuery(cmd)) {
        return queue.includes(cmd) ? queue : [...queue, cmd];
    }

    const tag = commandTag(cmd);
    const result = queue.filter(c => isQuery(c) || commandTag(c) !== tag);
    const first_query = result.findIndex(isQuery);
    if (first_query < 0) {
        result.push(cmd);
    } else {
        result.splice(first_query, 0, cmd);
    }
    return result;
}

/**
 * Splits received data into complete replies. Replies are lines terminated by "\r";
 * a ":" at the start of a line is the prompt that marks the end of a command.
 * Incomplete data is returned in `rest` and has to be prepended to the next data.
 *
 * @param {string} rx received data, possibly starting with the rest of the previous call
 * @returns {{items: Array<{prompt: true} | {line: string}>, rest: string}} complete replies and the incomplete rest
 */
function extractReplies(rx) {
    /** @type {Array<{prompt: true} | {line: string}>} */
    const items = [];

    while (rx.length > 0) {
        if (rx[0] === ':') {
            items.push({ prompt: true });
            rx = rx.slice(1);
            continue;
        }

        const end = rx.indexOf('\r');
        if (end < 0) {
            break;
        }

        const line = rx.slice(0, end).replace(/^\n+|\n+$/g, '');
        rx = rx.slice(end + 1);
        if (line !== '') {
            items.push({ line });
        }
    }

    return { items, rest: rx };
}

/**
 * Returns the parameter codes of a command for a device type.
 *
 * @param {Record<string, Record<string, string>> | undefined} codes code tables by device type, "default" for all others
 * @param {string} device_type configured device type
 * @returns {Record<string, string> | undefined} code -> label, undefined if the codes are unknown
 */
function codesFor(codes, device_type) {
    return codes ? (codes[device_type] ?? codes.default) : undefined;
}

/**
 * Builds common.states for a state whose values are parameter codes. Number states use the
 * hexadecimal code as number.
 *
 * @param {Record<string, string>} codes code -> label
 * @param {string} type type of the state ("number" or "string")
 * @returns {Record<string, string>} value -> label
 */
function codeStates(codes, type) {
    /** @type {Record<string, string>} */
    const states = {};
    for (const [code, label] of Object.entries(codes)) {
        states[type === 'number' ? String(parseInt(code, 16)) : code.toUpperCase()] = label;
    }
    return states;
}

/**
 * Converts a value written by the user into a parameter code.
 *
 * @param {Record<string, string> | undefined} codes code -> label, undefined if the codes are unknown
 * @param {string} type type of the state ("number" or "string")
 * @param {any} val value written by the user
 * @returns {string | null} two-digit hexadecimal code, null if the value is invalid
 */
function toCode(codes, type, val) {
    let code;
    if (type === 'number') {
        if (typeof val === 'boolean' || val === null || val === '') {
            return null;
        }
        const n = Number(val);
        if (!Number.isInteger(n) || n < 0 || n > 255) {
            return null;
        }
        code = n.toString(16).toUpperCase().padStart(2, '0');
    } else {
        if (typeof val !== 'string' || !/^[0-9A-Fa-f]{2}$/.test(val)) {
            return null;
        }
        code = val.toUpperCase();
    }

    if (codes && !Object.keys(codes).some(c => c.toUpperCase() === code)) {
        return null;
    }
    return code;
}

module.exports = {
    decodePower,
    decodeImevent,
    codesFor,
    codeStates,
    toCode,
    isQuery,
    commandTag,
    enqueueCommand,
    extractReplies,
};
