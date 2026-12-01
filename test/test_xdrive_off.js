'use strict';
// xDrive Off: what it sends to the car, and when it refuses. The DSC write leaves only
// with the setting on, the car stationary (speed < 0.5) and a second press.
const assert = require('assert'), fs = require('fs'), path = require('path');
const { XDriveControl } = require('../apps/xdrive_off/xdrive');
const { LimTrigger } = require('../apps/xdrive_off/lim_trigger');

function rig(live) {
    let clock = 1000;
    const sent = [], values = { xdrive: 'off' };
    const log = { info() {}, warn() {}, error() {} };
    const ctx = { log, spec: { version: '0.1.0' }, settings: { get: (k) => values[k] } };
    const car = { data: () => Object.assign({ demo: false }, live) };
    const physical = async (ecu, sid, data) => {
        sent.push([ecu, sid].concat(data).map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' '));
        if (sid === 0x22 && data[0] === 0xF1 && data[1] === 0x50) return ecu === 0x29 ? [0x62, 0xF1, 0x50, 0x00, 0x0F, 0x28, 0x50] : [0x7F, 0x22, 0x31];
        if (sid === 0x22 && data[0] === 0xDB && data[1] === 0xE1) return [0x62, 0xDB, 0xE1, 0x01];
        if (sid === 0x22) return [0x7F, 0x22, 0x31];
        if (sid === 0x2E) return [0x6E, data[0], data[1]];
        return null;
    };
    const x = new XDriveControl(ctx, car, () => clock);
    const link = { available: true, diag: { physical } };
    return { x, sent, values, link, live, tick: (ms) => { clock += ms; } };
}
const writes = (sent) => sent.filter((s) => s.split(' ')[1] === '2E');

(async () => {
    // Off by default: nothing is read or written.
    let r = rig({ rpm: 700, speed: 0, stage: 'D' });
    await r.x.start(r.link);
    await r.x.requestOff(); await r.x.requestOff();
    assert.deepStrictEqual(r.sent, [], 'setting off: nothing is sent');

    // On, rolling in D: refused, no write.
    r = rig({ rpm: 900, speed: 12, stage: 'D' });
    r.values.xdrive = 'on';
    await r.x.start(r.link);
    assert.strictEqual(r.x.index, '0F2850', 'the DSC variant is identified');
    await r.x.requestOff(); await r.x.requestOff();
    assert.deepStrictEqual(writes(r.sent), [], 'moving: no write');
    assert(/stationary/i.test(r.x.view().blocker), 'the blocker names Stationary');

    // Speed unknown: refused.
    r.live.speed = null;
    await r.x.requestOff(); await r.x.requestOff();
    assert.deepStrictEqual(writes(r.sent), [], 'no speed signal: no write');

    // The gate is speed < 0.5: 0.5 km/h is refused.
    r.live.speed = 0.5;
    await r.x.requestOff(); await r.x.requestOff();
    assert.deepStrictEqual(writes(r.sent), [], '0.5 km/h: no write');

    // Stopped in D with the engine running (0F2850): first press asks, second sends DBE1 = 00.
    r.live.speed = 0;
    await r.x.requestOff();
    assert.deepStrictEqual(writes(r.sent), [], 'the first press only asks');
    r.tick(1000);
    await r.x.requestOff();
    assert.deepStrictEqual(writes(r.sent), ['29 2E DB E1 00'], 'the second press sends xDrive off to the DSC');

    // A late second press (after 6 s) asks again instead of sending.
    await r.x.requestOn(); r.tick(7000); await r.x.requestOn();
    assert.deepStrictEqual(writes(r.sent), ['29 2E DB E1 00'], 'a late confirm does not send');
    await r.x.requestOn();
    assert.deepStrictEqual(writes(r.sent), ['29 2E DB E1 00', '29 2E DB E1 01'], 'xDrive on: DBE1 = 01');

    // The LIM path runs the same gate: never while moving.
    r.live.speed = 5;
    await r.x.triggerOff();
    assert.strictEqual(writes(r.sent).length, 2, 'LIM gesture while moving: no write');

    // ---- LIM: hold 5 s, seen through the BDC's D081 (read only), learned once ----
    const IDLE = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const reply = (changes) => { const b = IDLE.slice(); Object.keys(changes || {}).forEach((i) => { b[i] = changes[i]; }); return [0x62, 0xD0, 0x81].concat(b); };
    const limRig = (values) => {
        let clock = 0, fired = 0, armed = true;
        const listeners = [], vals = Object.assign({}, values), calls = [];
        const settings = { get: (k) => vals[k], set: (k, v) => { vals[k] = v; listeners.forEach((fn) => fn(k, v)); }, onChange: (fn) => listeners.push(fn) };
        const quiet = { info() {}, warn() {}, error() {} };
        const link = { available: true, read: async (addr, did) => { calls.push([addr, did]); return null; } };
        const lim = new LimTrigger({ log: quiet, settings }, { fire: () => { fired++; }, armed: () => armed, now: () => clock, link, setTimer: () => null });
        lim.start();
        const feed = async (changes, ms) => { clock += ms || 250; lim.onReply(reply(changes)); await Promise.resolve(); await Promise.resolve(); };
        return { lim, vals, calls, feed, fired: () => fired, setArmed: (a) => { armed = a; } };
    };

    // Off by default: the BDC is not even read.
    let L = limRig({});
    await L.lim.poll();
    assert.deepStrictEqual(L.calls, [], 'gesture off: nothing is read');

    // Learn: idle, then LIM held (byte 3 = 01, plus a "last key" byte 12 = 02 that latches), then release.
    L = limRig({ limGesture: 'learn' });
    await L.lim.poll();
    assert(L.calls.every((c) => c[0] === 0x40), 'only the BDC is asked');
    await L.feed({});                                   // idle
    for (let t = 0; t < 8; t++) await L.feed({ 3: 1, 12: 2 });
    await L.feed({ 12: 2 });                            // released: byte 3 back, byte 12 stays (latch)
    assert.strictEqual(L.vals.limSignature, '3=01', 'the latched byte is left out of the signature');
    assert.strictEqual(L.vals.limGesture, 'on', 'learning switches the gesture on');

    // On: a 5 s hold fires once; a shorter one does not.
    await L.feed({ 12: 2 });                            // first reply after the switch: new idle
    for (let t = 0; t < 12; t++) await L.feed({ 3: 1, 12: 2 });   // 3 s
    await L.feed({ 12: 2 });
    assert.strictEqual(L.fired(), 0, '3 s hold: nothing');
    for (let t = 0; t < 22; t++) await L.feed({ 3: 1 });          // 5.25 s
    assert.strictEqual(L.fired(), 1, '5 s hold: xDrive off requested once');
    for (let t = 0; t < 30; t++) await L.feed({ 3: 1 });          // still held
    assert.strictEqual(L.fired(), 1, 'one fire per hold');
    await L.feed({ 3: 1 }, 0); L.lim.onReply(null);              // a missed poll keeps the hold state
    assert(L.lim.downAt > 0, 'no answer does not count as a release');

    // xDrive control off: the BDC is not polled for the gesture.
    L.setArmed(false); L.calls.length = 0;
    await L.lim.poll();
    assert.deepStrictEqual(L.calls, [], 'xDrive control off: no polling');

    // A BDC without D081: the gesture says so and stops asking.
    L = limRig({ limGesture: 'learn' });
    L.lim.onReply([0x7F, 0x22, 0x31]);
    assert.strictEqual(L.lim.supported, false);
    assert(/does not report/.test(L.lim.view().text));
    L.calls.length = 0; await L.lim.poll();
    assert.deepStrictEqual(L.calls, [], 'refused: no more requests');

    // The gesture goes through the same gate as the button: a fire while moving writes nothing.
    // (checked above: triggerOff() at 5 km/h sent no 2E)

    // The poll uses the kit's read-only link, never the writing Diag.
    const limSrc = fs.readFileSync(path.join(__dirname, '../apps/xdrive_off/lim_trigger.js'), 'utf8');
    assert(/require\('\.\/kit\/readonly-diag'\)/.test(limSrc) && !/require\('\.\/kit\/diag'\)|diaglink/.test(limSrc), 'LIM polling is read-only');

    // The screen keeps reading the mode: the app loop calls xdrive.tick().
    assert(/xdrive\.tick\(\)/.test(fs.readFileSync(path.join(__dirname, '../apps/xdrive_off/main.js'), 'utf8')), 'main loop polls DBE1 / DB32');

    console.log('xDrive Off: off by default, Stationary gate, double press, DBE1 00/01, LIM learn + 5 s hold (read-only) passed');
})().catch((e) => { console.error(e); process.exit(1); });
