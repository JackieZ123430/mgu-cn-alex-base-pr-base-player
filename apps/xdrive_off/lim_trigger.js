'use strict';
/*
 * LIM trigger (experimental): watch the cruise-control LIM button and fire xDrive-off on a
 * deliberate gesture - HOLD LIM for 5 s, OR press LIM 5 times quickly. The xDrive-off itself
 * runs through XDriveControl.triggerOff(), which enforces the SAME gate (standstill etc.), so
 * this never fires while the car is moving.
 *
 * !!! THE LIM SIGNAL IS NOT IN THIS APP'S KNOWN CATALOG !!!
 * The kit subscribes per declared field (kit/runtime/signals.js) and the field must also be
 * listed in app.json "signals" - so an unknown field cannot be sniffed. You must identify the
 * real interface + field + "pressed" value for the LIM/limiter button on your car (BMW signal
 * catalog, the MGU community, or a SOME/IP trace), then fill CONFIG below AND add the same
 * interface/field to app.json "signals". Until CONFIG.iface is set, this module stays inert.
 */

// === FILL THIS IN AFTER YOU IDENTIFY THE LIM SIGNAL ===
const CONFIG = {
    iface: null,              // e.g. 'de.bmw.infotainment.vehicle.CDS'  (also add to app.json "signals")
    field: null,              // e.g. 'statusCruiseControl'
    // return true when the raw value means "LIM button down / limiter engaged":
    isPressed: (v) => false,  // e.g. (v) => v && v.statusLimiterButton === 'BETAETIGT'
};

const HOLD_MS = 5000;         // hold LIM this long -> fire
const PRESS_COUNT = 5;        // or this many distinct presses...
const PRESS_WINDOW_MS = 4000; // ...within this window -> fire
const REARM_MS = 3000;        // ignore everything for this long after a fire

class LimTrigger {
    /** opts: { fire: () => Promise, now?: () => number } */
    constructor(ctx, opts) {
        this.ctx = ctx;
        this.log = ctx.log;
        this.fire = opts.fire;
        this.now = opts.now || (() => Date.now());
        this.pressed = false;
        this.downAt = 0;
        this.taps = [];
        this.holdFiredFor = 0;
        this.blockedUntil = 0;
        this._sub = null;
        this.active = !!(CONFIG.iface && CONFIG.field);
    }

    start() {
        if (!this.active) { this.log.info('lim-trigger: LIM signal not configured - inert (see lim_trigger.js CONFIG)'); return; }
        const handlers = {};
        handlers[CONFIG.field] = (v) => { try { this._raw(v); } catch (e) { this.log.warn('lim-trigger raw: ' + e); } };
        this.ctx.signals.watch(CONFIG.iface, '1', handlers, this.log)
            .then((s) => { this._sub = s; this.log.info('lim-trigger: watching ' + CONFIG.iface + '.' + CONFIG.field); })
            .catch((e) => this.log.error('lim-trigger watch', e));
    }

    stop() { if (this._sub && this._sub.shutdown) this._sub.shutdown(); this._sub = null; }

    // a new value from the LIM signal: edge-detect press/release
    _raw(v) {
        const now = this.now();
        const down = !!CONFIG.isPressed(v);
        if (down === this.pressed) return;
        this.pressed = down;
        if (down) {
            this.downAt = now;
            this.holdFiredFor = 0;
            if (now >= this.blockedUntil) {
                this.taps = this.taps.filter((t) => now - t <= PRESS_WINDOW_MS);
                this.taps.push(now);
                if (this.taps.length >= PRESS_COUNT) { this.taps = []; this._fire('5x press', now); }
            }
        } else {
            this.downAt = 0;
        }
    }

    // call from the app loop: completes the "hold 5 s" gesture even with no new events
    tick() {
        if (!this.active || !this.pressed) return;
        const now = this.now();
        if (now < this.blockedUntil) return;
        if (this.downAt && this.holdFiredFor !== this.downAt && now - this.downAt >= HOLD_MS) {
            this.holdFiredFor = this.downAt;   // once per continuous hold
            this.taps = [];
            this._fire('5 s hold', now);
        }
    }

    _fire(how, now) {
        this.blockedUntil = now + REARM_MS;
        this.log.info('lim-trigger: ' + how + ' -> xDrive off');
        Promise.resolve().then(() => this.fire()).catch((e) => this.log.error('lim-trigger fire', e));
    }
}

module.exports = { LimTrigger };
