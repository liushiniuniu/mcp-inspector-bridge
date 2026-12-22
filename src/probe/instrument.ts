// @ts-nocheck
/**
 * probe/instrument.ts —— 项目代码函数调用仪表（录制"操作"用）
 *
 * 目标：记录**项目脚本**里的函数触发与调用链（含入参/返回值）、配置表查询、业务层网络收发。
 * 做法：
 *   1. 早期接管 quick-compiler 的 registerModule，收集每个工程模块的 exports；
 *   2. 录制开始时，把模块里导出的**类原型方法 / 静态方法 / 无原型导出函数**包一层透明代理；
 *      （ES module 的导出引用在模块执行时就被取走，所以"已导出的独立函数"只能包装未被提前取走引用的；
 *        类方法走原型查找，任何时刻包装都有效——这是主路径）
 *   3. 代理只做三件事：序列化入参、计时、序列化返回值，然后原样调用原函数；不改变参数与返回值。
 *   4. 配置表查询（TableManager 的查询方法）与 NET.send / NetReciver.onMessage 单独打点。
 *
 * 约束：
 *   - 只读 + 透传，不吞异常、不改参数、不改变返回值；
 *   - 序列化有深度/长度/数量上限，超限截断；
 *   - 默认跳过 update/lateUpdate 等每帧热方法；可选项开启；
 *   - 任何异常都吞掉，绝不影响游戏。
 */

const HOT_METHODS = ['update', 'lateUpdate', 'fixedUpdate', 'render', 'onPreRender', 'onPostRender',
    '_update', '_lateUpdate', '_render', '_flush'];

const TABLE_METHODS = ['getTableGroup', 'getTableDataById', 'getTableIdByKeyValue', 'getTableDataByKeyValue',
    'getFirstTableDataByKeyValue', 'find', 'getTableByKey', 'getFirstTableByKey', 'search', 'everyone',
    'GetRewardItems'];

const MAX_DEPTH = 24;
const MAX_ARGS = 6;
const MAX_ARG_CHARS = 320;
const MAX_TOTAL_CHARS = 1200;

interface InstrumentOptions {
    maxCalls: number;
    includeHot: boolean;
    moduleFilter: string;
    maxEventsPerSec: number;
}

function initInstrumentation(): void {
    if (window.__mcpInstrument) return;

    const state: any = {
        installed: false,
        loader: null,
        modules: new Map(),
        wrappedClasses: new WeakSet(),
        wrappers: [],
        stack: [],
        seq: 0,
        calls: 0,
        dropped: 0,
        serializing: false,
        tableDepth: 0,
        buffer: [],
        flushTimer: null,
        batchSeq: 0,
        rateWindowStart: 0,
        rateCount: 0,
        lastOpen: null,
        clickCtx: null,
        forcedParent: null,
        timerHooked: false,
        schedulerHooked: false,
        schedWraps: [],
        lastBySelf: new WeakMap(),
        pendingReqs: new Map(),
        options: { maxCalls: 50000, includeHot: false, moduleFilter: '', maxEventsPerSec: 4000, clickOnly: true },
    };

    function loaderOf(): any {
        return (window as any).__quick_compile_project__ || (window as any).__quick_compile__ || null;
    }

    function hookLoader(qc: any): void {
        if (!qc || typeof qc.registerModule !== 'function') return;
        if (qc.__mcpRecordHooked) { state.loader = qc; return; }
        const orig = qc.registerModule;
        try {
            qc.registerModule = function (modulePath: string, moduleObject: any) {
                let ret;
                try { ret = orig.apply(this, arguments); }
                finally {
                    try { captureModule(modulePath, moduleObject); } catch (e) { }
                }
                return ret;
            };
            qc.__mcpRecordHooked = true;
        } catch (e) {
            return;
        }
        state.loader = qc;
    }

    function tryHook(): void {
        if (state.loader) return;
        const qc = loaderOf();
        if (qc) hookLoader(qc);
    }

    function captureModule(modulePath: string, moduleObject: any): void {
        if (!modulePath || !moduleObject) return;
        if (state.modules.has(modulePath)) return;
        state.modules.set(modulePath, moduleObject);
        // 无论是否在录制都先包好：UI 事件监听在 onLoad 里注册，监听器会保存"当时的函数引用"，
        // 只有提前包好，点击回调才能被记录到。未录制时包装器直接透传，开销很小。
        // exports 有时在 register 之后才填充，多补几次。
        const delays = [0, 400];
        for (let i = 0; i < delays.length; i++) {
            setTimeout(() => { try { wrapModule(modulePath, moduleObject); } catch (e) { } }, delays[i]);
        }
    }

    function shortMod(p: string): string {
        return String(p || '').replace(/^assets\//, '').replace(/\.js$/, '');
    }

    function shouldSkipModule(path: string): boolean {
        if (/\/fws\//.test(path)) return true;
        return false;
    }

    function moduleAllowed(mod: string): boolean {
        const f = state.options.moduleFilter;
        if (!f) return true;
        return String(mod || '').indexOf(f) !== -1;
    }

    // ---------------- 序列化（有界、只读、防递归） ----------------

    function ser(v: any, depth: number, seen: any[], budget: any): any {
        if (budget.chars <= 0) return '[truncated]';
        if (v === null || v === undefined) return v === undefined ? null : null;
        const t = typeof v;
        if (t === 'number' || t === 'boolean') return v;
        if (t === 'string') {
            const s = v.length > MAX_ARG_CHARS ? v.slice(0, MAX_ARG_CHARS) + '…' : v;
            budget.chars -= s.length;
            return s;
        }
        if (t === 'bigint') return String(v);
        if (t === 'function') return '[Function]';
        if (depth > 2) return '[' + t + ']';
        try {
            if (v instanceof Error) return { error: v.message };
            if (seen.indexOf(v) !== -1) return '[Circular]';
            seen.push(v);
            const cc = (window as any).cc;
            if (cc && cc.Node && v instanceof cc.Node) return { node: v.name, uuid: v.uuid || '' };
            if (cc && cc.Component && v instanceof cc.Component) return { comp: (v.constructor && v.constructor.name) || '', node: v.node ? v.node.name : '' };
            if (cc && cc.Asset && v instanceof cc.Asset) return { asset: v._uuid || v.name || '' };
            if (Array.isArray(v)) {
                const out = [];
                for (let i = 0; i < v.length && i < 8; i++) out.push(ser(v[i], depth + 1, seen, budget));
                if (v.length > 8) out.push('…(' + v.length + ' items)');
                return out;
            }
            const out: any = {};
            const keys = Object.keys(v).slice(0, 12);
            for (let i = 0; i < keys.length; i++) out[keys[i]] = ser(v[keys[i]], depth + 1, seen, budget);
            if (Object.keys(v).length > 12) out.__more = Object.keys(v).length - 12;
            return out;
        } catch (e) {
            return '[' + t + ']';
        } finally {
            try { seen.pop(); } catch (e) { }
        }
    }

    function serBudget(v: any): any {
        return ser(v, 0, [], { chars: MAX_TOTAL_CHARS });
    }

    function serArgs(args: any): any[] {
        const out = [];
        const n = Math.min(args.length, MAX_ARGS);
        for (let i = 0; i < n; i++) out.push(serBudget(args[i]));
        if (args.length > MAX_ARGS) out.push('…(' + args.length + ' args)');
        return out;
    }

    function countOf(v: any): number {
        try {
            if (v === null || v === undefined) return 0;
            if (Array.isArray(v)) return v.length;
            if (typeof v === 'object') return Object.keys(v).length;
            return 1;
        } catch (e) { return 0; }
    }

    function sampleOf(v: any): any {
        try {
            if (Array.isArray(v)) return v.length > 0 ? serBudget(v[0]) : null;
            if (v && typeof v === 'object') return serBudget(v);
            return v;
        } catch (e) { return null; }
    }

    // ---------------- 打点 ----------------

    function push(ev: any): void {
        if (!state.installed) return;
        const now = Date.now();
        if (now - state.rateWindowStart > 1000) { state.rateWindowStart = now; state.rateCount = 0; }
        if (++state.rateCount > state.options.maxEventsPerSec) { state.dropped++; return; }
        state.buffer.push(ev);
        if (state.buffer.length >= 400) flush();
    }

    function flush(): void {
        if (!state.buffer.length) return;
        const events = state.buffer;
        state.buffer = [];
        const payload = { batchId: (++state.batchSeq) + '-' + Date.now(), events: events, dropped: state.dropped };
        try {
            if (window.__mcpInspector && typeof window.__mcpInspector.sendRecordBatch === 'function') {
                window.__mcpInspector.sendRecordBatch(payload);
            }
        } catch (e) { }
    }

    function topFrame(): any {
        return state.stack.length ? state.stack[state.stack.length - 1] : null;
    }

    /** 当前是否处于"点击触发的分发窗口"里（DOM pointerdown/up 之后 ~150ms） */
    function clickTriggerNow(): string | null {
        const ctx = state.clickCtx;
        if (!ctx) return null;
        const now = (window.performance && performance.now) ? performance.now() : Date.now();
        if (now > ctx.until) { state.clickCtx = null; return null; }
        return ctx.id;
    }

    /** 由页面点击监听器调用：标记一次点击开始（用于把根调用归属到该点击） */
    function forcedParentFrame(): any {
        return state.forcedParent || null;
    }

    /** 当前这条执行链所属的点击 id（来自栈顶 / setTimeout 调度帧 / 点击窗口） */
    function currentTrigger(): string | null {
        const top = topFrame();
        if (top && top.trigger) return top.trigger;
        const forced = forcedParentFrame();
        if (forced && forced.trigger) return forced.trigger;
        return clickTriggerNow();
    }

    function noteClick(id: string, kind: string): void {
        if (!id) return;
        const now = (window.performance && performance.now) ? performance.now() : Date.now();
        state.clickCtx = { id: String(id), t: now, until: now + 150, kind: kind || 'down' };
    }

    function kindFor(path: string, cls: string, fn: string): string {
        if (/TableManager/.test(path) && TABLE_METHODS.indexOf(fn) !== -1) return 'table';
        if (/NetMgr/.test(path) && fn === 'send') return 'net-req';
        if (/NetReciver/.test(path) && fn === 'onMessage') return 'net-res';
        if (/UIManager/.test(path) && fn === 'OpenUI') return 'ui-open';
        return 'call';
    }

    function openTarget(v: any): string {
        try {
            if (!v) return '';
            if (typeof v === 'string') return v;
            return String(v.name || v.uiName || '');
        } catch (e) { return ''; }
    }

    function matchesOpen(meta: any, target: string): boolean {
        if (!target || target.length < 3) return false;
        const cls = String(meta.cls || '');
        const mod = String(meta.mod || '');
        return (cls && cls.indexOf(target) !== -1) || (mod && mod.indexOf(target) !== -1);
    }

    function invokeCall(meta: any, orig: any, self: any, args: any): any {
        if (!state.installed || state.serializing) return orig.apply(self, args);
        if (!moduleAllowed(meta.mod)) return orig.apply(self, args);
        if (state.stack.length > MAX_DEPTH || state.calls >= state.options.maxCalls) {
            state.dropped++;
            return orig.apply(self, args);
        }
        const t = Date.now();
        let parent: any = topFrame();
        let depth = state.stack.length;
        let trigger: string | null = depth === 0 ? clickTriggerNow() : (parent ? parent.trigger : null);
        // 根调用补链：
        //   1) setTimeout / Scheduler 调度帧；
        //   2) 异步 UI 打开 → 挂回 UIManager.OpenUI；
        //   3) 同一个对象（组件/单例）3s 内的上一条调用。
        const forced = depth === 0 ? forcedParentFrame() : null;
        if (forced) {
            parent = { id: forced.id, trigger: forced.trigger };
            depth = (forced.depth || 0) + 1;
            trigger = forced.trigger || trigger;
        } else if (depth === 0 && state.lastOpen && (t - state.lastOpen.t) < 5000 && matchesOpen(meta, state.lastOpen.target)) {
            parent = { id: state.lastOpen.id, trigger: state.lastOpen.trigger };
            depth = state.lastOpen.depth + 1;
            trigger = state.lastOpen.trigger || trigger;
        } else if (depth === 0 && self && typeof self === 'object') {
            const prev = state.lastBySelf.get(self);
            if (prev && (prev.trigger || !state.options.clickOnly) && (t - prev.t) < 3000 && prev.fn !== meta.fn) {
                parent = { id: prev.id, trigger: prev.trigger };
                depth = prev.depth + 1;
                trigger = prev.trigger || trigger;
            }
        }
        // 只记录点击触发的链：没有被点击归属的调用整段丢掉（不记录、不压栈）
        if (state.options.clickOnly && !trigger) {
            state.dropped++;
            return orig.apply(self, args);
        }
        const id = ++state.seq;
        let argS: any;
        try { state.serializing = true; argS = serArgs(args); } catch (e) { argS = []; }
        finally { state.serializing = false; }
        if (meta.uiOpen) {
            const target = openTarget(args && args[0]);
            if (target) state.lastOpen = { id: id, target: target, t: t, depth: depth, trigger: trigger };
        }
        state.stack.push({ id: id, mod: meta.mod, cls: meta.cls, fn: meta.fn, t: t, depth: depth, trigger: trigger });
        const p0 = (window.performance && performance.now) ? performance.now() : t;
        let ret: any;
        let errText = '';
        try {
            ret = orig.apply(self, args);
            return ret;
        } catch (e: any) {
            errText = String(e && e.message || e);
            throw e;
        } finally {
            try { state.stack.pop(); } catch (e) { }
            state.calls++;
            let retS: any;
            try {
                state.serializing = true;
                retS = (ret && typeof ret.then === 'function') ? '[Promise]' : serBudget(ret);
            } catch (e) { retS = undefined; }
            finally { state.serializing = false; }
            const dur = Math.round(((((window.performance && performance.now) ? performance.now() : Date.now()) - p0) * 100)) / 100;
            push({
                e: 'c', id: id, pid: parent ? parent.id : null, d: depth, t: t, dur: dur,
                mod: meta.mod, cls: meta.cls, fn: meta.fn, trigger: trigger,
                args: argS, ret: retS, err: errText || undefined,
            });
            if (self && typeof self === 'object' && !(state.options.clickOnly && !trigger)) {
                try { state.lastBySelf.set(self, { id: id, depth: depth, t: Date.now(), fn: meta.fn, trigger: trigger }); } catch (e) { }
            }
        }
    }

    function invokeTable(meta: any, orig: any, self: any, args: any): any {
        if (!state.installed || state.serializing || state.tableDepth > 0) return orig.apply(self, args);
        const callerFrame = topFrame() || forcedParentFrame();
        const trig = callerFrame ? callerFrame.trigger : currentTrigger();
        if (state.options.clickOnly && !trig) return orig.apply(self, args);
        state.tableDepth++;
        const t = Date.now();
        const caller = callerFrame;
        try {
            const res = orig.apply(self, args);
            try {
                state.serializing = true;
                push({
                    e: 't', t: t, api: meta.fn, table: String(args[0]), args: serArgs(Array.prototype.slice.call(args, 1)),
                    count: countOf(res), sample: sampleOf(res), trigger: trig || null,
                    mod: caller ? caller.mod : '', cls: caller ? caller.cls : '', fn: caller ? caller.fn : '',
                });
            } finally { state.serializing = false; }
            return res;
        } finally {
            state.tableDepth--;
        }
    }

    function invokeNetSend(meta: any, orig: any, self: any, args: any): any {
        if (!state.installed || state.serializing) return orig.apply(self, args);
        try {
            const caller = topFrame() || forcedParentFrame();
            const proto = args[0];
            const t = Date.now();
            const depth = caller ? (caller.depth || 0) + 1 : 0;
            const trigger = caller ? (caller.trigger || currentTrigger()) : currentTrigger();
            if (state.options.clickOnly && !trigger) return orig.apply(self, args);
            const id = ++state.seq;
            let q = state.pendingReqs.get(proto);
            if (!q) { q = []; state.pendingReqs.set(proto, q); }
            q.push({ id: id, depth: depth, t: t, trigger: trigger });
            if (q.length > 50) q.shift();
            state.serializing = true;
            push({
                e: 'c', id: id, pid: caller ? caller.id : null, d: depth, t: t, dur: 0,
                mod: 'net', cls: 'NET', fn: 'send', synthetic: 'net-send', proto: proto,
                trigger: trigger, args: [proto, serBudget(args[1])], ret: null,
            });
            push({
                e: 'n', dir: 'req', t: t, id: proto, data: serBudget(args[1]), nid: id,
                pid: caller ? caller.id : null,
                mod: caller ? caller.mod : '', cls: caller ? caller.cls : '', fn: caller ? caller.fn : '',
            });
        } catch (e) { }
        finally { state.serializing = false; }
        return orig.apply(self, args);
    }

    function invokeNetRes(meta: any, orig: any, self: any, args: any): any {
        if (!state.installed || state.serializing) return orig.apply(self, args);
        const pack = args[0] || {};
        const proto = pack.c;
        let req: any = null;
        try {
            const q = state.pendingReqs.get(proto);
            if (q && q.length) req = q.shift();
        } catch (e) { }
        const t = Date.now();
        const trigger = req ? (req.trigger || null) : currentTrigger();
        if (state.options.clickOnly && !trigger) return orig.apply(self, args);
        const id = ++state.seq;
        const depth = req ? (req.depth || 0) + 1 : 0;
        // 让响应派发出来的项目调用挂在这条 res 帧下面
        state.stack.push({ id: id, mod: 'net', cls: 'NET', fn: 'onMessage', t: t, depth: depth, trigger: trigger });
        const p0 = (window.performance && performance.now) ? performance.now() : t;
        try {
            return orig.apply(self, args);
        } finally {
            try { state.stack.pop(); } catch (e) { }
            const dur = Math.round(((((window.performance && performance.now) ? performance.now() : Date.now()) - p0) * 100)) / 100;
            try {
                state.serializing = true;
                push({
                    e: 'c', id: id, pid: req ? req.id : null, d: depth, t: t, dur: dur,
                    mod: 'net', cls: 'NET', fn: 'onMessage', synthetic: 'net-res', proto: proto,
                    trigger: trigger, args: [{ c: pack.c, o: pack.o }], ret: null,
                });
                push({
                    e: 'n', dir: 'res', t: t, c: pack.c, o: pack.o, s: pack.s,
                    size: typeof pack.d === 'string' ? pack.d.length : 0,
                    data: serBudget(pack.d), frameId: id, nid: id,
                });
            } catch (e) { }
            finally { state.serializing = false; }
        }
    }

    // ---------------- 包装 ----------------

    function wrapMethod(proto: any, name: string, path: string, cls: string, mod: string): void {
        const desc = Object.getOwnPropertyDescriptor(proto, name);
        if (!desc || typeof desc.value !== 'function') return;
        const orig = desc.value;
        if (orig.__mcpWrapped) return;
        const kind = kindFor(path, cls, name);
        let wrapped: any;
        if (kind === 'table') wrapped = function () { return invokeTable({ mod: mod, cls: cls, fn: name }, orig, this, arguments); };
        else if (kind === 'net-req') wrapped = function () { return invokeNetSend({ mod: mod, cls: cls, fn: name }, orig, this, arguments); };
        else if (kind === 'net-res') wrapped = function () { return invokeNetRes({ mod: mod, cls: cls, fn: name }, orig, this, arguments); };
        else if (kind === 'ui-open') wrapped = function () { return invokeCall({ mod: mod, cls: cls, fn: name, uiOpen: true }, orig, this, arguments); };
        else wrapped = function () { return invokeCall({ mod: mod, cls: cls, fn: name }, orig, this, arguments); };
        wrapped.__mcpWrapped = true;
        try { Object.defineProperty(proto, name, { value: wrapped, writable: true, configurable: true, enumerable: desc.enumerable }); }
        catch (e) { return; }
        state.wrappers.push({ target: proto, name: name, desc: desc });
    }

    function wrapClass(ctor: any, path: string, mod: string): void {
        if (!ctor || typeof ctor !== 'function' || state.wrappedClasses.has(ctor)) return;
        state.wrappedClasses.add(ctor);
        let cls = '';
        try {
            const cc = (window as any).cc;
            cls = (cc && cc.js && cc.js.getClassName) ? cc.js.getClassName(ctor) : '';
        } catch (e) { }
        if (!cls) cls = ctor.name || '';
        const proto = ctor.prototype;
        if (proto) {
            let names: string[] = [];
            try { names = Object.getOwnPropertyNames(proto); } catch (e) { }
            for (let i = 0; i < names.length; i++) {
                const n = names[i];
                if (n === 'constructor' || n.charAt(0) === '_') continue;
                if (!state.options.includeHot && HOT_METHODS.indexOf(n) !== -1) continue;
                wrapMethod(proto, n, path, cls, mod);
            }
        }
        // 静态方法（如工具类静态查询）
        let statics: string[] = [];
        try { statics = Object.getOwnPropertyNames(ctor); } catch (e) { }
        for (let i = 0; i < statics.length; i++) {
            const n = statics[i];
            if (n === 'length' || n === 'name' || n === 'prototype' || n === 'arguments' || n === 'caller' || n.charAt(0) === '_') continue;
            const d = Object.getOwnPropertyDescriptor(ctor, n);
            if (!d || typeof d.value !== 'function') continue;
            if (d.value.__mcpWrapped) continue;
            const orig = d.value;
            const wrapped = function () { return invokeCall({ mod: mod, cls: cls, fn: n }, orig, this, arguments); };
            wrapped.__mcpWrapped = true;
            try { Object.defineProperty(ctor, n, { value: wrapped, writable: true, configurable: true, enumerable: false }); }
            catch (e) { continue; }
            state.wrappers.push({ target: ctor, name: n, desc: d });
        }
    }

    function wrapModule(path: string, moduleObject: any): void {
        if (!moduleObject || !moduleObject.exports) return;
        if (shouldSkipModule(path)) return;
        const exp = moduleObject.exports;
        let keys: string[] = [];
        try { keys = Object.keys(exp); } catch (e) { return; }
        for (let i = 0; i < keys.length; i++) {
            const v = exp[keys[i]];
            if (typeof v !== 'function') continue;
            const proto = v.prototype;
            if (proto && Object.getOwnPropertyNames(proto).length > 1) wrapClass(v, path, shortMod(path));
        }
    }

    function install(opts: any): any {
        if (state.installed) { applyOptions(opts); return state.api.state(); }
        applyOptions(opts);
        state.installed = true;
        state.calls = 0;
        state.dropped = 0;
        state.buffer = [];
        state.stack = [];
        // 包装器在模块注册时就已装好；这里补一遍"钩子装晚/延迟包装"漏掉的模块
        state.modules.forEach((mod, path) => { try { wrapModule(path, mod); } catch (e) { } });
        state.flushTimer = setInterval(flush, 150);
        tryHook();
        tryHookScheduler();
        return state.api.state();
    }

    function applyOptions(opts: any): void {
        if (!opts) return;
        if (typeof opts.maxCalls === 'number') state.options.maxCalls = opts.maxCalls;
        if (typeof opts.includeHot === 'boolean') state.options.includeHot = opts.includeHot;
        if (typeof opts.moduleFilter === 'string') state.options.moduleFilter = opts.moduleFilter;
        if (typeof opts.maxEventsPerSec === 'number') state.options.maxEventsPerSec = opts.maxEventsPerSec;
        if (typeof opts.clickOnly === 'boolean') state.options.clickOnly = opts.clickOnly;
    }

    function uninstall(): void {
        if (!state.installed) return;
        state.installed = false;
        try { flush(); } catch (e) { }
        if (state.flushTimer) { clearInterval(state.flushTimer); state.flushTimer = null; }
        // 包装器保留（未录制时直接透传）：否则 UI 监听器里保存的函数引用会在下次录制时失效
        state.stack = [];
        state.tableDepth = 0;
    }

    /** 记录 setTimeout/setInterval 调度时的调用帧：回调里的项目调用会挂回调度者 */
    function installTimerHooks(): void {
        if (state.timerHooked) return;
        state.timerHooked = true;
        const w: any = window;
        const wrapTimer = (orig: any, repeat: boolean) => {
            if (typeof orig !== 'function') return orig;
            return function (fn: any, delay?: number) {
                const rest = Array.prototype.slice.call(arguments, 2);
                try {
                    if (typeof fn === 'function' && state.installed) {
                        const top = topFrame();
                        const forced = top
                            ? { id: top.id, depth: top.depth, trigger: top.trigger }
                            : (state.forcedParent ? { id: state.forcedParent.id, depth: state.forcedParent.depth, trigger: state.forcedParent.trigger } : null);
                        if (forced && forced.id) {
                            const cb = function () {
                                const prev = state.forcedParent;
                                state.forcedParent = forced;
                                try { return fn.apply(this, arguments); }
                                finally { state.forcedParent = prev; }
                            };
                            return orig.apply(w, [cb, delay].concat(rest));
                        }
                    }
                } catch (e) { }
                return orig.apply(w, [fn, delay].concat(rest));
            };
        };
        try {
            const origST = w.setTimeout;
            const origSI = w.setInterval;
            w.setTimeout = wrapTimer(origST, false);
            w.setInterval = wrapTimer(origSI, true);
        } catch (e) { }
    }

    /**
     * Cocos Scheduler 补链：cc.director.getScheduler().schedule / scheduleOnce 的回调
     * 会挂回调度者的调用帧。unschedule 做原回调→包装回调的映射，避免取消不掉。
     */
    function tryHookScheduler(): boolean {
        if (state.schedulerHooked) return true;
        const cc = (window as any).cc;
        const S = cc && cc.Scheduler;
        if (!S || !S.prototype || typeof S.prototype.schedule !== 'function') return false;
        const proto = S.prototype;
        if (proto.__mcpRecordHooked) { state.schedulerHooked = true; return true; }
        const wrapSched = (name: string) => {
            const orig = proto[name];
            if (typeof orig !== 'function') return;
            proto[name] = function (callback: any, target: any) {
                const rest = Array.prototype.slice.call(arguments, 2);
                try {
                    if (state.installed && typeof callback === 'function') {
                        const top = topFrame();
                        const forced = top
                            ? { id: top.id, depth: top.depth, trigger: top.trigger }
                            : (state.forcedParent
                                ? { id: state.forcedParent.id, depth: state.forcedParent.depth, trigger: state.forcedParent.trigger }
                                : null);
                        if (forced && forced.id) {
                            const wrapped = function () {
                                const prev = state.forcedParent;
                                state.forcedParent = forced;
                                try { return callback.apply(this, arguments); }
                                finally { state.forcedParent = prev; }
                            };
                            state.schedWraps.push({ cb: callback, target: target, wrapped: wrapped });
                            if (state.schedWraps.length > 500) state.schedWraps.shift();
                            return orig.apply(this, [wrapped, target].concat(rest));
                        }
                    }
                } catch (e) { }
                return orig.apply(this, arguments);
            };
        };
        wrapSched('schedule');
        wrapSched('scheduleOnce');
        try {
            const origUnschedule = proto.unschedule;
            if (typeof origUnschedule === 'function') {
                proto.unschedule = function (callback: any, target: any) {
                    try {
                        if (typeof callback === 'function') {
                            for (let i = state.schedWraps.length - 1; i >= 0; i--) {
                                const rec = state.schedWraps[i];
                                if (rec.cb === callback && (!target || rec.target === target)) {
                                    state.schedWraps.splice(i, 1);
                                    return origUnschedule.call(this, rec.wrapped, target);
                                }
                            }
                        }
                    } catch (e) { }
                    return origUnschedule.apply(this, arguments);
                };
            }
        } catch (e) { }
        proto.__mcpRecordHooked = true;
        state.schedulerHooked = true;
        return true;
    }

    const api = {
        install: install,
        uninstall: uninstall,
        flush: flush,
        noteClick: noteClick,
        setOptions: applyOptions,
        state: function () {
            return {
                installed: state.installed,
                modules: state.modules.size,
                wrapped: state.wrappers.length,
                calls: state.calls,
                dropped: state.dropped,
                buffer: state.buffer.length,
                loader: !!state.loader,
            };
        },
    };
    state.api = api;
    (window as any).__mcpInstrument = api;
    installTimerHooks();
    tryHookScheduler();
    const schedTimer = setInterval(() => { if (state.schedulerHooked) { clearInterval(schedTimer); return; } tryHookScheduler(); }, 500);
    setTimeout(() => clearInterval(schedTimer), 60000);

    // 尽早接管模块表（游戏脚本在 load 之后才执行，这里通常来得及）
    tryHook();
    const hookTimer = setInterval(() => { if (state.loader) { clearInterval(hookTimer); return; } tryHook(); }, 100);
    setTimeout(() => clearInterval(hookTimer), 30000);
}

export function initInstrument(): void {
    try { initInstrumentation(); } catch (e) { }
}
