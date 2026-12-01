'use strict';
/*
 * xDrive Off - standalone app.
 * Sends the DSC LMV_FUNKTION write (DBE1) to take xDrive to RWD while the car is stationary
 * (no Park required: "Stationary" is the hard gate, enforced inside xdrive.js). Behind the
 * "xDrive control" setting (default Off). Optional LIM-button gesture via lim_trigger.js.
 *
 * xdrive.js and diaglink.js are from cauliflowermossgrape/idrive7-apps (GPL-3.0); lim_trigger.js
 * and this file are new. The whole app is GPL-3.0-or-later. See NOTICE.
 */
const mgu = require('./kit/mgu');
const { Canvas } = require('./kit/canvas');
const Car = require('./kit/car');
const { DiagLink } = require('./diaglink');
const { XDriveControl } = require('./xdrive');
const { LimTrigger } = require('./lim_trigger');

const W = 1920, H = 720;

function col(t, k, fb) { return (t && t[k]) || fb; }

function draw(cv, t, v, lv) {
    cv.clear(col(t, 'bg0', '#0b0f14'));
    const cx = W / 2;
    // title
    cv.text('xDRIVE', cx, 90, 34, col(t, 'dim', '#9fb1c6'), { align: 'center', font: 'bold', spacing: 6 });

    // big mode word
    const mode = v.mode === 'RWD' ? 'RWD' : v.mode === 'AWD' ? 'xDRIVE (AWD)' : v.mode === 'REQUESTED' ? 'SENT' : '—';
    const modeCol = v.mode === 'RWD' ? col(t, 'accent', '#2f9bff')
        : v.mode === 'AWD' ? col(t, 'text', '#ffffff')
            : v.mode === 'REQUESTED' ? col(t, 'ok', '#49d1a8') : col(t, 'dim', '#9fb1c6');
    cv.text(mode, cx, 250, 120, modeCol, { align: 'center', font: 'bold', spacing: 2 });

    // status / note / blocker
    let status = v.note || v.blocker || (v.enabled ? 'Ready' : 'Turn on "xDrive control" in Settings');
    let statusCol = v.noteType === 'warn' ? col(t, 'warn', '#ffb44d') : v.blocker ? col(t, 'warn', '#ffb44d') : col(t, 'dim', '#9fb1c6');
    if (v.confirming && v.confirmWhat === 'off') { status = 'Press xDrive OFF again to confirm'; statusCol = col(t, 'warn', '#ffb44d'); }
    if (v.busy) { status = 'Sending to the DSC...'; statusCol = col(t, 'dim', '#9fb1c6'); }
    cv.text(status, cx, 340, 26, statusCol, { align: 'center', font: 'label' });

    // the gate checks
    const checks = Array.isArray(v.checks) ? v.checks : [];
    let x = cx - ((checks.length - 1) * 230) / 2;
    checks.forEach((c) => {
        const cc = c.ok === true ? col(t, 'ok', '#49d1a8') : c.ok === false ? col(t, 'crit', '#ff5964') : col(t, 'dim', '#55657a');
        // a coloured dot (the kit's fonts have no check / cross glyphs)
        const w = cv.textWidth ? cv.textWidth(c.label, 20, { font: 'label' }) : c.label.length * 10;
        cv.circle(x - w / 2 - 14, 433, c.ok === null ? 4 : 7, cc);
        cv.text(c.label, x, 440, 20, cc, { align: 'center', font: 'label' });
        x += 230;
    });

    // variant line
    if (v.index) {
        const line = (v.unit || 'DSC') + ' ' + v.index + (v.tested ? ' · tested' : '') + (v.engineMayRun ? ' · engine-run OK' : '');
        cv.text(line, cx, 500, 18, col(t, 'dim', '#55657a'), { align: 'center', font: 'label' });
    }

    // the LIM gesture: state, and the raw BDC D081 bytes while learning (what each button does)
    const limLine = lv ? lv.text : 'xDrive OFF button';
    cv.text(limLine, cx, H - 80, 22, lv && lv.mode !== 'off' ? col(t, 'text', '#ffffff') : col(t, 'dim', '#9fb1c6'), { align: 'center', font: 'label' });
    if (lv && lv.mode === 'learn' && lv.raw) cv.text('BDC ' + (lv.bdc || '?') + ' · D081 ' + lv.raw, cx, H - 44, 16, col(t, 'dim', '#55657a'), { align: 'center', font: 'label' });
}

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const car = new Car(ctx, ['rpm', 'speed', 'gear', 'condition']);
        const xdrive = new XDriveControl(ctx, car);
        const lim = new LimTrigger(ctx, { fire: () => xdrive.triggerOff(), armed: () => xdrive.enabled });
        lim.start();

        let loop = null;
        const render = async () => {
            // DBE1 every 4 s and the front-axle torque (DB32) every 1 s: keeps RWD / AWD on screen current
            const r = xdrive.tick();
            if (r) r.then(repaint).catch((e) => log.error('xdrive', e));
            const t = ctx.theme ? ctx.theme() : {};
            const cv = (ctx.canvas && ctx.canvas(W, H)) || new Canvas(W, H);
            draw(cv, t, xdrive.view(), lim.view());
            await ui.image('MAIN_GFX', cv);
        };
        const repaint = () => (loop && loop.kick ? loop.kick() : render());
        const act = (fn) => () => { const p = fn(); repaint(); return Promise.resolve(p).then(repaint).catch((e) => log.error('act', e)); };

        ui.onClick('BTN_XOFF', act(() => xdrive.requestOff()));
        ui.onClick('BTN_XON', act(() => xdrive.requestOn()));

        loop = ctx.loop('MAIN', 20, render);

        // re-identify the DSC when a setting changes (e.g. xDrive control turned on)
        settings.onChange((key) => Promise.resolve(key === 'xdrive' && xdrive.refresh()).then(repaint).catch((e) => log.error('settings', e)));

        // bring up the diagnostic link and hand it to xDrive (read-only until a button/gesture)
        let link = null;
        try {
            link = await new DiagLink(ctx.signals, log, (ctx.spec && ctx.spec.config) || {}).init();
        } catch (e) { log.error('diag init', e); }
        await xdrive.start(link);
        // the link often comes up after boot: re-identify then
        if (link && link.onAvailable) link.onAvailable(() => xdrive.refresh().then(repaint).catch((e) => log.error('link', e)));

        await render();
        log.info('xdrive_off ready (link=' + (link && link.available ? 'up' : 'down') + ')');
    },
});
