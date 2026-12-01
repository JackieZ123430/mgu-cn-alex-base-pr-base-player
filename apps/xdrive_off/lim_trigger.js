'use strict';
/*
 * LIM trigger: HOLD the LIM button 5 s -> xDrive off. The xDrive-off itself runs through
 * XDriveControl.triggerOff(), which enforces the SAME gate (Stationary: speed < 0.5, the
 * "xDrive control" setting, a live diagnostic link), so this never fires while the car moves.
 *
 * How the press is seen: the head unit gets no LIM event (it is not among the steering-wheel
 * buttons the MGU receives). The BDC (body domain controller, 0x40) reads the MFL buttons over
 * LIN and reports them in DID 0xD081 LENKRAD_MFL ("Status der MFL-Tasten", 14 one-byte fields,
 * BMW's BDC_G11 description). This module polls 22 D0 81 every 250 ms through the kit's
 * ReadOnlyDiag, which can only send reads (no session, no write can leave through it).
 *
 * Which of the 14 fields is LIM is not documented (no "LIM" field; a guess is the
 * ACC/DCC switch button). So the app LEARNS it once: Settings -> "LIM hold 5 s" -> Learn, then
 * hold LIM ~3 s and release. The fields that changed while held AND went back on release
 * become the LIM signature (a field that stays set after release is a latch, not the button,
 * and is left out). Every change of the D081 bytes is logged ("lim D081 ..."), so the log
 * shows what each button does even before learning.
 *
 * Only the 5 s hold is used: a short press can fall between two polls.
 */
const BDC = 0x40;
const DID_MFL = 0xD081;                // LENKRAD_MFL
const DID_SGBD_INDEX = 0xF150;
const POLL_MS = 250;
const HOLD_MS = 5000;                  // hold LIM this long -> fire
const LEARN_HOLD_MS = 1500;            // learn: the same change held this long is the candidate
const LEARN_RELEASE_MS = 20000;        // learn: ...and some of it must go back within this
const REARM_MS = 3000;                 // ignore holds for this long after a fire
const WAKE_MS = 10000;                 // retry a BDC that stopped answering (ignition off, asleep)
const SETTING = 'limGesture';          // off | learn | on
const SIGNATURE = 'limSignature';      // learned "index=value,..." (hex values), kept in settings.json

const hx = (b) => ('0' + (b & 0xFF).toString(16)).slice(-2).toUpperCase();
const hexOf = (bytes) => bytes.map(hx).join(' ');
function parseSignature(s) {
    if (typeof s !== 'string' || !s) return null;
    const out = s.split(',').map((p) => p.split('=')).filter((p) => p.length === 2)
        .map((p) => [parseInt(p[0], 10), parseInt(p[1], 16)]).filter((p) => p[0] >= 0 && p[1] >= 0);
    return out.length ? out : null;
}
const formatSignature = (sig) => sig.map((p) => p[0] + '=' + hx(p[1])).join(',');

class LimTrigger {
    /** opts: { fire: () => Promise, armed: () => bool (xDrive control on), now?, link? (ReadOnlyDiag-like), setTimer? } */
    constructor(ctx, opts) {
        this.ctx = ctx;
        this.log = ctx.log;
        this.settings = ctx.settings;
        this.fire = opts.fire;
        this.armed = opts.armed || (() => true);
        this.now = opts.now || (() => Date.now());
        this.link = opts.link || null;
        this.setTimer = opts.setTimer || ((fn, ms) => { const t = setInterval(fn, ms); if (t.unref) t.unref(); return t; });
        this.timer = null;
        this.polling = false;
        this.supported = null;          // false: the BDC refused D081 (this BDC does not report the MFL keys)
        this.bdcIndex = null;
        this.bytes = null;              // last D081 data (14 bytes)
        this.idle = null;               // D081 with no button pressed (taken when polling / learning starts)
        this.downAt = 0;                // LIM held since
        this.firedFor = 0;
        this.blockedUntil = 0;
        this.learn = null;              // { key, candidate, since, heldAt }
        this.lastWake = 0;
        this.note = null;
    }

    get mode() { const m = this.settings && this.settings.get(SETTING); return m === 'learn' || m === 'on' ? m : 'off'; }
    get signature() { return parseSignature(this.settings && this.settings.get(SIGNATURE)); }
    /** Poll only when it can matter: learning, or the gesture on with xDrive control on. */
    active() { return this.mode === 'learn' || (this.mode === 'on' && !!this.signature && this.armed()); }

    start() {
        if (this.settings && this.settings.onChange) {
            this.settings.onChange((key, value) => {
                if (key !== SETTING) return;
                this.idle = null; this.learn = null; this.downAt = 0; this.note = null;
                this.log.info('lim: gesture ' + value + (this.signature ? ' (learned ' + formatSignature(this.signature) + ')' : ''));
            });
        }
        this.log.info('lim: gesture ' + this.mode + (this.signature ? ' (learned ' + formatSignature(this.signature) + ')' : ' (not learned)'));
        this.timer = this.setTimer(() => { this.poll().catch((e) => this.log.warn('lim poll: ' + e)); }, POLL_MS);
    }

    stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

    async _link() {
        if (this.link) return this.link;
        const { ReadOnlyDiag } = require('./kit/readonly-diag');   // the kit is vendored at build time
        this.link = await new ReadOnlyDiag(this.ctx.signals, this.log, { gapMs: 25 }).init();
        return this.link;
    }

    /** One 22 D0 81 to the BDC; the reply drives learning and the hold. */
    async poll() {
        if (this.polling || this.supported === false || !this.active()) return;
        this.polling = true;
        try {
            const link = await this._link();
            if (!link.available) return;
            if (link.silent && link.silent(BDC) && this.now() - this.lastWake >= WAKE_MS) { this.lastWake = this.now(); link.wake(BDC); }
            if (this.bdcIndex === null) {
                const id = await link.read(BDC, DID_SGBD_INDEX);
                if (id && id[0] === 0x62) { this.bdcIndex = hexOf(id.slice(3)).replace(/ /g, '').replace(/^0+(?=.{6})/, ''); this.log.info('lim: BDC ' + this.bdcIndex); }
            }
            this.onReply(await link.read(BDC, DID_MFL));
        } finally { this.polling = false; }
    }

    /** A D081 reply (or null / undefined when none came). Exposed for the tests. */
    onReply(uds) {
        if (!uds || !uds.length) return;                       // no answer: keep the state, try again
        if (uds[0] === 0x7F) {
            this.supported = false;
            this.note = 'This BDC does not report the steering-wheel buttons (NRC ' + hx(uds[2]) + ')';
            this.log.warn('lim: BDC refused 22 D0 81 (7F 22 ' + hx(uds[2]) + ') - LIM gesture unavailable');
            return;
        }
        if (uds[0] !== 0x62 || uds[1] !== 0xD0 || uds[2] !== 0x81) return;
        this.supported = true;
        const bytes = uds.slice(3), now = this.now();
        if (!this.bytes || hexOf(bytes) !== hexOf(this.bytes)) this.log.info('lim D081 ' + hexOf(bytes));
        this.bytes = bytes;
        if (!this.idle) { this.idle = bytes.slice(); this.log.info('lim: idle D081 ' + hexOf(bytes)); return; }
        if (this.mode === 'learn') this._learn(bytes, now);
        else if (this.mode === 'on') this._hold(bytes, now);
    }

    _diff(bytes) { const out = []; bytes.forEach((b, i) => { if (b !== this.idle[i]) out.push([i, b]); }); return out; }

    _learn(bytes, now) {
        const diff = this._diff(bytes), key = formatSignature(diff);
        const L = this.learn;
        if (!L || !L.heldAt) {
            // waiting for one change held LEARN_HOLD_MS
            if (!diff.length) { this.learn = null; this.note = 'Hold LIM about 3 s, then release'; return; }
            if (!L || L.key !== key) { this.learn = { key, candidate: diff, since: now, heldAt: 0 }; return; }
            if (now - L.since >= LEARN_HOLD_MS) { L.heldAt = now; this.note = 'Got it · now release LIM'; this.log.info('lim: learn candidate ' + key); }
            return;
        }
        // held: the fields that go back to idle on release are the button
        const back = L.candidate.filter((p) => bytes[p[0]] === this.idle[p[0]]);
        if (back.length) {
            const latched = L.candidate.filter((p) => back.indexOf(p) < 0);
            this.log.info('lim: learned LIM = ' + formatSignature(back) + (latched.length ? ' (latched, left out: ' + formatSignature(latched) + ')' : ''));
            this.settings.set(SIGNATURE, formatSignature(back));
            this.settings.set(SETTING, 'on');                     // resets learn / idle through onChange
            this.note = 'LIM learned · hold LIM 5 s for xDrive off';
        } else if (now - L.heldAt >= LEARN_RELEASE_MS) {
            this.log.warn('lim: learn failed - ' + L.key + ' did not go back after release (a latch, not the button)');
            this.learn = null;
            this.note = 'Not learned: that value stays after release · try again';
        }
    }

    _hold(bytes, now) {
        const sig = this.signature;
        const down = !!sig && sig.every((p) => bytes[p[0]] === p[1]);
        if (!down) { this.downAt = 0; return; }
        if (!this.downAt) { this.downAt = now; this.log.info('lim: LIM down'); }
        if (now < this.blockedUntil || this.firedFor === this.downAt) return;
        if (now - this.downAt >= HOLD_MS) {
            this.firedFor = this.downAt;
            this.blockedUntil = now + REARM_MS;
            this.log.info('lim: LIM held ' + (now - this.downAt) + ' ms -> xDrive off');
            Promise.resolve().then(() => this.fire()).catch((e) => this.log.error('lim fire', e));
        }
    }

    /** Kept for main.js: the hold is finished by the poll replies, nothing to do per frame. */
    tick() {}

    /** For the screen. */
    view() {
        const sig = this.signature;
        let text;
        if (this.supported === false) text = this.note;
        else if (this.mode === 'off') text = 'LIM gesture off (Settings)';
        else if (this.mode === 'learn') text = this.note || 'Learn: hold LIM about 3 s, then release';
        else if (!sig) text = 'LIM not learned yet · Settings > LIM hold 5 s > Learn';
        else if (this.downAt) text = 'LIM held ' + Math.min(5, Math.floor((this.now() - this.downAt) / 1000)) + ' / 5 s';
        else text = this.note || 'Hold LIM 5 s for xDrive off';
        return { mode: this.mode, learned: !!sig, text, bdc: this.bdcIndex, raw: this.bytes ? hexOf(this.bytes) : null };
    }
}

module.exports = { LimTrigger, parseSignature, formatSignature, HOLD_MS, POLL_MS };
