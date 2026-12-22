// @ts-nocheck
/**
 * probe/record.ts — 页面侧录制辅助（只读）
 *
 * 硬约束：本文件只做"读"和"旁听"：
 *   - 监听器一律 { capture: true, passive: true }，绝不 preventDefault / stopPropagation；
 *   - 不包装任何 cc / 业务原型；
 *   - 所有读取 try/catch，单个坏节点不影响整体。
 *
 * 唯一会阻塞主线程的是"点击时同步快照"（需求方已确认）：它在 pointerdown 捕获阶段
 * 同步序列化整棵场景，代价 10~300ms，由主进程按预算决定是否降级。
 */
import { safeGetCcEngine } from './engine-helper';

const MARK = '[mcp-recorder] mark';
const MAX_STRING = 256;
const MAX_ARRAY = 20;
const MAX_DEPTH = 2;

const HIDDEN_PROPS = ['name', 'uuid', 'node', 'enabled', 'enabledInHierarchy', '_scriptAsset', '__scriptAsset',
    '_isOnLoadCalled', '_objFlags', 'AnimList', '_enabled', '_id', '_name'];

/** 常用表现属性白名单（L2 扫描时优先命中） */
const PERF_KEYS = ['string', 'opacity', 'progress', 'spriteFrame', 'color', 'enabled', 'visible', 'percent',
    'fillRange', 'fillStart', 'interactable', 'scaleX', 'scaleY', 'width', 'height', 'angle', 'rotation'];

interface RecOptions {
    snapshotBudgetMs: number;
    maxNodes: number;
    l2Mode: 'standard' | 'full' | 'off';
    snapshotOnClick: boolean;
    snapshotMode: 'auto' | 'full' | 'partial';
    instrument: boolean;
}

interface RecState {
    installed: boolean;
    armed: boolean;
    options: RecOptions;
    bufId: number;
    buf: string;
    prevL1: any;
    prevL2: any;
    listeners: Array<{ type: string; fn: any }>;
    lastError: string;
}

function fnv(h: number, v: number): number {
    h ^= v;
    return (h * 16777619) >>> 0;
}

function strHash(h: number, s: string): number {
    const n = Math.min(s.length, 256);
    for (let i = 0; i < n; i++) h = fnv(h, s.charCodeAt(i));
    return h;
}

function shortId(node: any): string {
    const id = (node && (node.uuid || node._id)) || '';
    const s = String(id);
    return s.length > 8 ? s.slice(0, 8) : s;
}

function isPrimitive(v: any): boolean {
    return v === null || v === undefined || typeof v === 'number' || typeof v === 'boolean' ||
        typeof v === 'string' || typeof v === 'bigint';
}

function packValue(v: any, depth: number): any {
    if (isPrimitive(v)) {
        if (typeof v === 'string' && v.length > MAX_STRING) return v.slice(0, MAX_STRING);
        return v === undefined ? null : v;
    }
    if (typeof v === 'function') return undefined;
    try {
        // 资产 / 节点引用：只留 uuid
        const uuid = v._uuid || v.uuid;
        if (uuid && typeof uuid === 'string') return 'ref:' + (uuid.length > 40 ? uuid.slice(0, 40) : uuid);
        if (Array.isArray(v)) {
            if (depth >= MAX_DEPTH) return '[' + v.length + ']';
            const arr = [];
            for (let i = 0; i < v.length && i < MAX_ARRAY; i++) {
                const pv = packValue(v[i], depth + 1);
                if (pv !== undefined) arr.push(pv);
            }
            return arr;
        }
        if (depth >= MAX_DEPTH) return typeof v;
        const out = {};
        const keys = Object.keys(v);
        for (let i = 0; i < keys.length && i < MAX_ARRAY; i++) {
            const pv = packValue(v[keys[i]], depth + 1);
            if (pv !== undefined) out[keys[i]] = pv;
        }
        return out;
    } catch (e) {
        return undefined;
    }
}

/** 枚举组件声明属性（复用 crawler 的做法：__props__ + __attrs__ + cc.Class.attr） */
function collectProps(comp: any, l2Mode: string): any {
    const out = {};
    if (!comp) return out;
    let keys: string[] = [];
    try {
        const reg = new Set();
        const ctor = comp.constructor;
        if (ctor) {
            if (Array.isArray(ctor.__props__)) ctor.__props__.forEach((p) => reg.add(p));
            if (ctor.__attrs__) Object.keys(ctor.__attrs__).forEach((attrKey) => {
                const idx = attrKey.indexOf('|');
                if (idx > 0) reg.add(attrKey.substring(0, idx));
            });
        }
        if (l2Mode === 'full') {
            if (reg.size > 0) keys = Array.from(reg);
            else keys = Object.keys(comp);
        } else {
            // standard：白名单 + 原始类型声明属性
            const regList = reg.size > 0 ? Array.from(reg) : Object.keys(comp);
            for (let i = 0; i < regList.length; i++) {
                const k = regList[i];
                if (PERF_KEYS.indexOf(k) !== -1) { keys.push(k); continue; }
                let v;
                try { v = comp[k]; } catch (e) { continue; }
                if (isPrimitive(v) && typeof v !== 'function') keys.push(k);
            }
        }
    } catch (e) {
        return out;
    }
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (HIDDEN_PROPS.indexOf(key) !== -1) continue;
        let visible = true;
        try {
            if (window.cc && window.cc.Class && typeof window.cc.Class.attr === 'function') {
                const attr = window.cc.Class.attr(comp.constructor, key);
                if (attr && attr.visible === false) visible = false;
            }
        } catch (e) { }
        if (!visible) continue;
        let v;
        try { v = comp[key]; } catch (e) { continue; }
        const pv = packValue(v, 0);
        if (pv !== undefined) out[key] = pv;
    }
    return out;
}

function compKeys(): string[] {
    return PERF_KEYS;
}

export function initRecord(): void {
    if (window.__mcpRecord) return;

    const state: RecState = {
        installed: false,
        armed: false,
        options: { snapshotBudgetMs: 150, maxNodes: 30000, l2Mode: 'standard', snapshotOnClick: true, snapshotMode: 'auto', instrument: false },
        bufId: 0,
        buf: '',
        prevL1: null,
        prevL2: null,
        listeners: [],
        lastError: '',
    };

    function post(payload: any): void {
        try {
            if (window.__mcpInspector && typeof window.__mcpInspector.sendRecordEvent === 'function') {
                window.__mcpInspector.sendRecordEvent(payload);
            }
        } catch (e) { }
    }

    function nodeAngle(node: any): number {
        try {
            if (typeof node.angle === 'number') return node.angle;
            if (typeof node.rotation === 'number') return node.rotation;
        } catch (e) { }
        return 0;
    }

    function snapshotNow(modeOverride?: string): { bytes: number; nodes: number; costMs: number; coverage: string } {
        const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
        const eng = safeGetCcEngine();
        const scene = eng && eng.director && eng.director.getScene ? eng.director.getScene() : null;
        if (!scene) return { bytes: 0, nodes: 0, costMs: 0, coverage: 'none' };

        const partial = modeOverride === 'partial';
        const maxNodes = partial ? Math.min(state.options.maxNodes || 30000, 3000) : (state.options.maxNodes || 30000);
        const nodes: any[] = [];
        let truncated = false;

        const visit = (node: any, path: string, depth: number): void => {
            if (!node || nodes.length >= maxNodes) { truncated = true; return; }
            const rec: any = { p: path, u: String(node.uuid || node._id || ''), n: String(node.name || '') };
            try {
                rec.a = node.active === false ? 0 : 1;
                rec.x = Math.round((node.x || 0) * 100) / 100;
                rec.y = Math.round((node.y || 0) * 100) / 100;
                rec.r = Math.round(nodeAngle(node) * 100) / 100;
                rec.sx = Math.round((node.scaleX !== undefined ? node.scaleX : 1) * 1000) / 1000;
                rec.sy = Math.round((node.scaleY !== undefined ? node.scaleY : 1) * 1000) / 1000;
                rec.w = node.width !== undefined ? Math.round(node.width) : 0;
                rec.h = node.height !== undefined ? Math.round(node.height) : 0;
                rec.o = node.opacity !== undefined ? node.opacity : 255;
                try { if (node.color && typeof node.color.toHEX === 'function') rec.c = '#' + node.color.toHEX(); } catch (e) { }
            } catch (e) {
                state.lastError = String(e && e.message || e);
            }
            try {
                const list = node._components || [];
                if (list.length > 0) {
                    const comps: any[] = [];
                    for (let i = 0; i < list.length; i++) {
                        const comp = list[i];
                        if (!comp) continue;
                        let k = '';
                        try {
                            k = (window.cc && window.cc.js && window.cc.js.getClassName)
                                ? window.cc.js.getClassName(comp) : (comp.name || '');
                        } catch (e) { }
                        if (!k) k = (comp.constructor && comp.constructor.name) || 'Comp';
                        const m = /<(.+)>/.exec(k);
                        if (m) k = m[1];
                        const props = collectProps(comp, state.options.l2Mode);
                        const pk = Object.keys(props);
                        if (pk.length > 0) comps.push({ k: k, v: props });
                    }
                    if (comps.length > 0) rec.comps = comps;
                }
            } catch (e) { }
            nodes.push(rec);
            try {
                const ch = node.children || [];
                for (let i = 0; i < ch.length; i++) {
                    visit(ch[i], path + '/' + String(ch[i].name || '?') + '#' + shortId(ch[i]), depth + 1);
                }
            } catch (e) { }
        };

        let frame = 0;
        let paused = false;
        try { frame = eng.director.getTotalFrames ? eng.director.getTotalFrames() : 0; } catch (e) { }
        try { paused = !!(eng.game && eng.game.isPaused && eng.game.isPaused()); } catch (e) { }

        visit(scene, String(scene.name || 'Scene') + '#' + shortId(scene), 0);

        const snap = {
            v: 1,
            scene: String(scene.name || 'Scene'),
            frame: frame,
            paused: paused,
            ts: Date.now(),
            nodes: nodes,
        };
        let text = '';
        try { text = JSON.stringify(snap); } catch (e) { text = ''; }
        state.buf = text;
        state.bufId++;
        return {
            bytes: text.length,
            nodes: nodes.length,
            costMs: Math.round((((typeof performance !== 'undefined' ? performance.now() : Date.now())) - t0) * 10) / 10,
            coverage: (truncated || partial) ? 'partial' : 'full',
        };
    }

    function walkNodes(cb: (node: any) => void): void {
        const eng = safeGetCcEngine();
        const scene = eng && eng.director && eng.director.getScene ? eng.director.getScene() : null;
        if (!scene) return;
        const stack: any[] = [scene];
        let guard = 0;
        while (stack.length > 0 && guard++ < 200000) {
            const node = stack.pop();
            try { cb(node); } catch (e) { }
            try {
                const ch = node.children || [];
                for (let i = ch.length - 1; i >= 0; i--) stack.push(ch[i]);
            } catch (e) { }
        }
    }

    function hashL1(): string {
        let h = 2166136261;
        let count = 0;
        walkNodes((node) => {
            count++;
            const x = Math.round(((node.x || 0) * 10)) | 0;
            const y = Math.round(((node.y || 0) * 10)) | 0;
            const r = Math.round(nodeAngle(node) * 10) | 0;
            const sx = Math.round((node.scaleX !== undefined ? node.scaleX : 1) * 100) | 0;
            const sy = Math.round((node.scaleY !== undefined ? node.scaleY : 1) * 100) | 0;
            const o = (node.opacity !== undefined ? node.opacity : 255) | 0;
            const a = node.active === false ? 0 : 1;
            const cn = (node.children ? node.children.length : 0) | 0;
            h = fnv(h, x); h = fnv(h, y); h = fnv(h, r); h = fnv(h, sx); h = fnv(h, sy);
            h = fnv(h, o); h = fnv(h, a); h = fnv(h, cn);
        });
        return count.toString(36) + ':' + h.toString(36);
    }

    function nodePropHash(node: any): string {
        let h = 2166136261;
        const list = node._components || [];
        for (let i = 0; i < list.length; i++) {
            const comp = list[i];
            if (!comp) continue;
            const props = collectProps(comp, state.options.l2Mode);
            const keys = Object.keys(props).sort();
            for (let j = 0; j < keys.length; j++) {
                const v = props[keys[j]];
                if (typeof v === 'string') h = strHash(h, keys[j] + '=' + v);
                else if (typeof v === 'number' || typeof v === 'boolean') h = fnv(h, (Number(v) * 1000) | 0);
                else if (v === null) h = fnv(h, 0);
            }
        }
        return h.toString(36);
    }

    function hashL2(): string {
        let h = 2166136261;
        let count = 0;
        if (state.options.l2Mode === 'off') return 'off';
        walkNodes((node) => {
            count++;
            h = strHash(h, nodePropHash(node));
        });
        return count.toString(36) + ':' + h.toString(36);
    }

    /** 时间录制 / 网络录制的"变化流"：只回传发生变化的节点 */
    function diffSince(): any {
        const changedL1: any[] = [];
        const changedL2: any[] = [];
        const prevL1 = state.prevL1 || new Map();
        const prevL2 = state.prevL2 || new Map();
        const nextL1 = new Map();
        const nextL2 = new Map();

        walkNodes((node) => {
            const u = String(node.uuid || node._id || '');
            if (!u) return;
            const cur = {
                a: node.active === false ? 0 : 1,
                x: Math.round((node.x || 0) * 100) / 100,
                y: Math.round((node.y || 0) * 100) / 100,
                r: Math.round(nodeAngle(node) * 100) / 100,
                sx: Math.round((node.scaleX !== undefined ? node.scaleX : 1) * 1000) / 1000,
                sy: Math.round((node.scaleY !== undefined ? node.scaleY : 1) * 1000) / 1000,
                o: node.opacity !== undefined ? node.opacity : 255,
            };
            nextL1.set(u, cur);
            const old = prevL1.get(u);
            if (!old) return;
            if (old.a !== cur.a || old.x !== cur.x || old.y !== cur.y || old.r !== cur.r ||
                old.sx !== cur.sx || old.sy !== cur.sy || old.o !== cur.o) {
                changedL1.push({ u: u, n: node.name, p: nodeUuidPath(node), v: cur });
            }
            if (state.options.l2Mode !== 'off') {
                const h = nodePropHash(node);
                nextL2.set(u, h);
                if (prevL2.has(u) && prevL2.get(u) !== h) {
                    const comps: any[] = [];
                    const list = node._components || [];
                    for (let i = 0; i < list.length; i++) {
                        const comp = list[i];
                        if (!comp) continue;
                        let k = '';
                        try {
                            k = (window.cc && window.cc.js && window.cc.js.getClassName) ? window.cc.js.getClassName(comp) : (comp.name || '');
                        } catch (e) { }
                        if (!k) k = (comp.constructor && comp.constructor.name) || 'Comp';
                        const props = collectProps(comp, state.options.l2Mode);
                        if (Object.keys(props).length > 0) comps.push({ k: k, v: props });
                    }
                    changedL2.push({ u: u, n: node.name, p: nodeUuidPath(node), comps: comps });
                }
            }
        });

        state.prevL1 = nextL1;
        state.prevL2 = nextL2;
        return { l1: changedL1, l2: changedL2 };
    }

    function nodeUuidPath(node: any): string {
        const parts: string[] = [];
        let cur = node;
        let guard = 0;
        while (cur && guard++ < 200) {
            parts.unshift(String(cur.name || '?'));
            cur = cur.parent;
        }
        return parts.join('/');
    }

    let lastClickId = '';
    let lastClickAt = 0;

    function noteClick(id: string, kind: string): void {
        try {
            if (window.__mcpInstrument && typeof window.__mcpInstrument.noteClick === 'function') {
                window.__mcpInstrument.noteClick(id, kind);
            }
        } catch (e) { }
    }

    function onPointerDown(e: any): void {
        if (!state.armed) return;
        if (!e || e.button !== 0) return;
        const evtId = Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36);
        const clickId = 'k' + evtId;
        lastClickId = clickId;
        lastClickAt = Date.now();
        noteClick(clickId, 'down');
        let targetUuid = '';
        try {
            if (window.__mcpNodePicker && typeof window.__mcpNodePicker.hitTest === 'function') {
                targetUuid = window.__mcpNodePicker.hitTest(e.clientX, e.clientY) || '';
            }
        } catch (e2) { }
        // 先打 CDP 时间锚点，再同步拍快照（快照会阻塞主线程）
        try { console.debug(MARK + ' ' + evtId); } catch (e2) { }
        let snap = { bytes: 0, nodes: 0, costMs: 0, coverage: 'none' };
        if (state.options.snapshotOnClick) {
            try { snap = snapshotNow(state.options.snapshotMode === 'partial' ? 'partial' : undefined); } catch (e2) { state.lastError = String(e2 && e2.message || e2); }
        }
        post({
            kind: 'pointer',
            phase: 'down',
            eventId: evtId,
            clickId: clickId,
            x: e.clientX,
            y: e.clientY,
            targetUuid: targetUuid,
            t: Date.now(),
            perfNow: (typeof performance !== 'undefined' ? performance.now() : 0),
            beforeSnapshotCostMs: snap.costMs,
            beforeCoverage: snap.coverage,
            beforeBytes: snap.bytes,
            beforeNodes: snap.nodes,
        });
    }

    function onPointerUp(e: any): void {
        if (!state.armed || !e) return;
        let clickId = lastClickId;
        if (!clickId || Date.now() - lastClickAt > 1200) {
            clickId = 'k' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36);
            lastClickId = clickId;
        }
        lastClickAt = Date.now();
        noteClick(clickId, 'up');
        post({ kind: 'pointer', phase: 'up', x: e.clientX, y: e.clientY, t: Date.now(), clickId: clickId });
    }

    function onWheel(e: any): void {
        if (!state.armed || !e) return;
        post({ kind: 'wheel', x: e.clientX, y: e.clientY, dy: e.deltaY, t: Date.now() });
    }

    function onKeyDown(e: any): void {
        if (!state.armed || !e) return;
        post({ kind: 'key', key: e.key, t: Date.now() });
    }

    function install(opts: any): void {
        if (opts) {
            if (typeof opts.snapshotBudgetMs === 'number') state.options.snapshotBudgetMs = opts.snapshotBudgetMs;
            if (typeof opts.maxNodes === 'number') state.options.maxNodes = opts.maxNodes;
            if (opts.l2Mode === 'standard' || opts.l2Mode === 'full' || opts.l2Mode === 'off') state.options.l2Mode = opts.l2Mode;
            if (typeof opts.snapshotOnClick === 'boolean') state.options.snapshotOnClick = opts.snapshotOnClick;
            if (opts.snapshotMode === 'auto' || opts.snapshotMode === 'full' || opts.snapshotMode === 'partial') state.options.snapshotMode = opts.snapshotMode;
            if (typeof opts.instrument === 'boolean') state.options.instrument = opts.instrument;
        }
        state.armed = true;
        state.prevL1 = new Map();
        state.prevL2 = new Map();
        if (state.installed) return;
        const add = (type: string, fn: any) => {
            try {
                window.addEventListener(type, fn, { capture: true, passive: true });
                state.listeners.push({ type: type, fn: fn });
            } catch (e) { }
        };
        add('pointerdown', onPointerDown);
        add('pointerup', onPointerUp);
        add('wheel', onWheel);
        add('keydown', onKeyDown);
        state.installed = true;
        if (state.options.instrument) {
            try {
                if (window.__mcpInstrument && typeof window.__mcpInstrument.install === 'function') {
                    window.__mcpInstrument.install((opts && opts.instrumentOptions) || {});
                }
            } catch (e) { }
        }
        post({ kind: 'status', installed: true, armed: true, options: state.options });
    }

    function uninstall(): void {
        try { if (window.__mcpInstrument && typeof window.__mcpInstrument.uninstall === 'function') window.__mcpInstrument.uninstall(); } catch (e) { }
        state.armed = false;
        for (let i = 0; i < state.listeners.length; i++) {
            try { window.removeEventListener(state.listeners[i].type, state.listeners[i].fn, true as any); } catch (e) { }
        }
        state.listeners = [];
        state.installed = false;
        state.prevL1 = null;
        state.prevL2 = null;
        post({ kind: 'status', installed: false, armed: false });
    }

    window.__mcpRecord = {
        install: install,
        setOptions: function (opts: any) {
            if (!opts) return state.options;
            if (typeof opts.snapshotBudgetMs === 'number') state.options.snapshotBudgetMs = opts.snapshotBudgetMs;
            if (typeof opts.maxNodes === 'number') state.options.maxNodes = opts.maxNodes;
            if (opts.snapshotMode === 'auto' || opts.snapshotMode === 'full' || opts.snapshotMode === 'partial') state.options.snapshotMode = opts.snapshotMode;
            if (opts.l2Mode === 'standard' || opts.l2Mode === 'full' || opts.l2Mode === 'off') state.options.l2Mode = opts.l2Mode;
            return state.options;
        },
        uninstall: uninstall,
        handleCommand: function (cmd: string, opts: any) {
            if (cmd === 'arm' || cmd === 'install') install(opts);
            else if (cmd === 'disarm' || cmd === 'uninstall') uninstall();
            return this.state();
        },
        snapshot: function () { return snapshotNow(); },
        snapshotLen: function () { return { bufId: state.bufId, bytes: state.buf.length }; },
        readChunk: function (bufId: number, off: number, size: number) {
            if (bufId !== state.bufId) return '';
            return state.buf.substr(off, size);
        },
        activity: function (level: string) { return level === 'L2' ? hashL2() : hashL1(); },
        diffSince: diffSince,
        state: function () {
            return {
                installed: state.installed,
                armed: state.armed,
                options: state.options,
                bufId: state.bufId,
                bufBytes: state.buf.length,
                lastError: state.lastError,
                hasEngine: !!safeGetCcEngine(),
            };
        },
    };
}
