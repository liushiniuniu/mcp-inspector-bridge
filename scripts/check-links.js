#!/usr/bin/env node
/**
 * 调用链"连线"自检（不依赖 Electron）：
 *   - UIManager.OpenUI 异步打开界面后，界面自己的首个根调用（如 ProcessingFacilityPop.onShow）
 *     会挂回 OpenUI 的调用帧；
 *   - NET.send 会挂到发起它的工程方法下；
 *   - NetReciver.onMessage 跨时间挂回对应协议 id 的 NET.send 节点下（请求 → 响应 → 处理函数一条链）。
 *
 *   npm run build && node scripts/check-links.js
 */
const path = require('path');
const assert = require('assert');

const batches = [];
global.performance = { now: () => Date.now() };
class FakeScheduler {
    constructor() { this.cbs = []; }
    schedule(cb, target) { this.cbs.push({ cb: cb, target: target }); return true; }
    scheduleOnce(cb, target) { this.cbs.push({ cb: cb, target: target }); return true; }
    unschedule(cb, target) {
        for (let i = this.cbs.length - 1; i >= 0; i--) {
            if (this.cbs[i].cb === cb) { this.cbs.splice(i, 1); return true; }
        }
        return false;
    }
}
global.window = {
    setTimeout: global.setTimeout,
    setInterval: global.setInterval,
    cc: { js: { getClassName: (c) => c.__name || c.name || '' }, Scheduler: FakeScheduler },
    __mcpInspector: { sendRecordBatch: (b) => batches.push(b) },
    __quick_compile_project__: { registerModule: function () { } },
};
let instrument;
try { instrument = require(path.join(__dirname, '..', 'dist', 'probe', 'instrument.js')); }
catch (e) { console.error('[check-links] 需要先构建：npm run build'); process.exit(1); }

instrument.initInstrument();
const loader = global.window.__quick_compile_project__;
const api = global.window.__mcpInstrument;
api.install({ maxCalls: 2000, clickOnly: false });

class PopUI { onShow() { return 'shown'; } }
PopUI.__name = 'PopUI';
loader.registerModule('assets/subpack/power/Facility/PopUI.js', { exports: { PopUI: PopUI } });
class UIManager { OpenUI(info) { return true; } }
UIManager.__name = 'UIManager';
loader.registerModule('assets/Script/Game/Common/UIManager.js', { exports: { UIManager: UIManager } });
class Comp { first() { return 1; } later() { return 2; } }
Comp.__name = 'Comp';
loader.registerModule('assets/Script/Game/Module/Comp.js', { exports: { Comp: Comp } });
class Nest { outer() { return this.inner(); } inner() { return 7; } }
Nest.__name = 'Nest';
loader.registerModule('assets/Script/Game/Module/Nest.js', { exports: { Nest: Nest } });
class Timer { kick() { window.setTimeout(() => this.work(), 0); } work() { return 1; } }
Timer.__name = 'Timer';
loader.registerModule('assets/Script/Game/Module/Timer.js', { exports: { Timer: Timer } });
class SchedUser { start(sch) { sch.schedule(() => this.tick(), this); } tick() { return 2; } }
SchedUser.__name = 'SchedUser';
loader.registerModule('assets/Script/Game/Module/SchedUser.js', { exports: { SchedUser: SchedUser } });

setTimeout(() => {
    const ui = new UIManager();
    ui.OpenUI({ name: 'PopUI' });
    const pop = new PopUI();
    pop.onShow();
    api.flush();
    const evs = batches.flatMap((b) => b.events || []);
    const open = evs.find((e) => e.e === 'c' && e.fn === 'OpenUI');
    const show = evs.find((e) => e.e === 'c' && e.fn === 'onShow');
    assert(open && show, '记录 OpenUI / onShow');
    assert.strictEqual(show.pid, open.id, 'onShow 挂到 OpenUI 下');
    console.log('  ✓ 异步 UI 打开：onShow → OpenUI');

    const comp = new Comp();
    comp.first();
    comp.later();
    api.flush();
    const ce = batches.flatMap((b) => b.events || []).filter((e) => e.e === 'c' && (e.fn === 'first' || e.fn === 'later'));
    const first = ce.find((e) => e.fn === 'first');
    const later = ce.find((e) => e.fn === 'later');
    assert(first && later && later.pid === first.id, '同一对象 3s 内的异步回调挂回上一条调用');
    console.log('  ✓ 同一对象异步回调：later → first');

    api.noteClick('k1', 'down');
    const nest = new Nest();
    nest.outer();
    api.flush();
    const ne = batches.flatMap((b) => b.events || []).filter((e) => e.e === 'c' && (e.fn === 'outer' || e.fn === 'inner'));
    const outer = ne.find((e) => e.fn === 'outer');
    const inner = ne.find((e) => e.fn === 'inner');
    assert(outer && inner, '记录 outer/inner');
    assert.strictEqual(outer.trigger, 'k1', '点击窗口内的根调用归属到该点击');
    assert.strictEqual(inner.pid, outer.id, '子调用挂在根调用下');
    assert.strictEqual(inner.trigger, 'k1', '子调用继承点击归属');
    console.log('  ✓ 点击归属：outer → inner（trigger=k1）');

    class NSocketManager { send(id, data) { return true; } }
    NSocketManager.__name = 'NSocketManager';
    loader.registerModule('assets/Script/Core/Net/NetMgr.js', { exports: { NSocketManager: NSocketManager } });
    class NetReciver { onMessage(pack) { return pack.c; } }
    NetReciver.__name = 'NetReciver';
    loader.registerModule('assets/Script/Core/Net/NetReciver.js', { exports: { NetReciver: NetReciver } });
    class Caller { doSend(sock) { sock.send(151, { a: 1 }); } }
    Caller.__name = 'Caller';
    loader.registerModule('assets/Script/Game/Module/Caller.js', { exports: { Caller: Caller } });

    setTimeout(() => {
        const sock = new NSocketManager();
        const rec = new NetReciver();
        const caller = new Caller();
        caller.doSend(sock);
        rec.onMessage({ c: 151, o: 'k1', d: { ok: 1 } });
        api.flush();
        const ev = batches.flatMap((b) => b.events || []);
        const doSend = ev.find((e) => e.e === 'c' && e.fn === 'doSend');
        const send = ev.find((e) => e.e === 'c' && e.fn === 'send');
        const onMsg = ev.find((e) => e.e === 'c' && e.fn === 'onMessage');
        assert(doSend && send && onMsg, '记录 doSend/send/onMessage');
        assert.strictEqual(send.pid, doSend.id, 'NET.send 挂到调用方 doSend 下');
        assert.strictEqual(onMsg.pid, send.id, 'NET.onMessage 挂回对应请求下');
        console.log('  ✓ 网络：doSend → NET.send #151 → NET.onMessage #151');

        api.noteClick('k2', 'down');
        const tm = new Timer();
        tm.kick();
        global.setTimeout(() => {
            api.flush();
            const tev = batches.flatMap((b) => b.events || []).filter((e) => e.e === 'c' && (e.fn === 'kick' || e.fn === 'work'));
            const kick = tev.find((e) => e.fn === 'kick');
            const work = tev.find((e) => e.fn === 'work');
            assert(kick && work, '记录 kick/work');
            assert.strictEqual(work.pid, kick.id, 'setTimeout 回调里的调用挂回调度者');
            assert.strictEqual(work.trigger, 'k2', 'setTimeout 回调继承点击归属');
            console.log('  ✓ setTimeout：work → kick（trigger=k2）');

            const sch = new global.window.cc.Scheduler();
            api.noteClick('k3', 'down');
            const su = new SchedUser();
            su.start(sch);
            const entry = sch.cbs.shift();
            entry.cb.call(su);
            api.flush();
            const se = batches.flatMap((b) => b.events || []).filter((e) => e.e === 'c' && (e.fn === 'start' || e.fn === 'tick'));
            const start = se.find((e) => e.fn === 'start');
            const tick = se.find((e) => e.fn === 'tick');
            assert(start && tick, '记录 start/tick');
            assert.strictEqual(tick.pid, start.id, 'Scheduler 回调里的调用挂回调度者');
            assert.strictEqual(tick.trigger, 'k3', 'Scheduler 回调继承点击归属');

            api.noteClick('k4', 'down');
            const su2 = new SchedUser();
            const sch2 = new global.window.cc.Scheduler();
            const origCb = () => 0;
            su2.start = function (s) { s.schedule(origCb, su2); };
            su2.start(sch2);
            assert.strictEqual(sch2.cbs.length, 1);
            assert.strictEqual(sch2.unschedule(origCb, su2), true, 'unschedule 能按原回调取消');
            assert.strictEqual(sch2.cbs.length, 0);
            console.log('  ✓ Scheduler：tick → start；unschedule 原回调仍可取消');
            console.log('[check-links] all 6 checks passed');
            process.exit(0);
        }, 60);
    }, 400);
}, 400);
