/**
 * recorder/manager.ts
 * 三类录制的状态机与采集编排（主进程侧）。
 *
 * 数据流：
 *   面板 --recorder-*--> main.ts --> manager
 *   页面 --ipcRenderer.send('...:record-event')--> manager（点击标记）
 *   manager --cdp-session--> Profiler / Network / capturePage
 *   manager --executeJavaScript--> __mcpRecord（只读快照 / 签名）
 */
import * as path from 'path';
import * as fs from 'fs';
import * as store from './store';
import * as cdp from '../cdp-session';
import { StreamWriter, writeBuffer, writeJson, readJson, readRecords, gzipFile, dirSize } from './writer';
import {
    diffSnapshots, trimProfile, buildProjectTree, functionTable, summarizeUrls, parsePacket,
    matchProtocolFilter, diffFunctionTables, diffPacketSets, PacketRec, Snapshot, ProfileMerger,
} from './diff';
import { detachExternalClients, bridgeStatus } from './takeover';

declare const Editor: any;

const DEFAULT_OPTIONS = {
    profileSampleInterval: 250,
    activityPollMs: 150,
    propertyScanMs: 500,
    l2Mode: 'standard',
    quietMs: 500,
    maxChainMs: 10000,
    armedTimeoutMs: 600000,
    armedShotMs: 0,
    captureShots: false,
    profileSegmentMs: 5000,
    snapshotBudgetMs: 150,
    snapshotMode: 'auto',
    maxNodes: 30000,
    protocolFilter: '*',
    recordChanges: true,
    maxCalls: 50000,
    includeHot: false,
    clickOnly: true,
    moduleFilter: '',
    maxEventsPerSec: 4000,
    maxShots: 60,
    keyframeMs: 2000,
    timelineMaxMs: 600000,
    maxSizeBytes: 500 * 1024 * 1024,
    payloadTruncateBytes: 32 * 1024,
};

interface ActiveCheckpoint {
    id: string;
    index: number;
    click: any;
    startedAt: number;
    endedAt: number;
    lastSig: string;
    lastL2: string;
    lastActivityAt: number;
    lastNetAt: number;
    deadline: number;
    netFrames: number;
    anchorUs: number | null;
    timer: any;
    settled: boolean;
}

interface ActiveSession {
    id: string;
    type: 'click' | 'timeline' | 'network';
    dir: string;
    options: any;
    startedAt: number;
    meta: store.SessionMeta;
    profilerOn: boolean;
    networkOn: boolean;
    metricsTimer: any;
    changesTimer: any;
    shotsTimer: any;
    armedShotsTimer: any;
    profileTimer: any;
    profileBusy: boolean;
    segmentStart: number;
    merger: ProfileMerger;
    engineUs: number;
    urlTop: Map<string, { url: string; nodes: number; samples: number }>;
    segments: Array<{
        t0: number; t1: number; totalUs: number; samples: number;
        functionCount: number;
        top: Array<{ name: string; url: string; line: number; us: number }>;
        functions: Array<{ name: string; url: string; line: number; totalUs: number; selfUs: number; samples: number }>;
    }>;
    deadlineTimer: any;
    checkpointIndex: number;
    current: ActiveCheckpoint | null;
    clickQueue: any[];
    armedShots: string[];
    packets: PacketRec[];
    sentAt: Map<string, number>;
    metricsWriter: StreamWriter | null;
    changesWriter: StreamWriter | null;
    eventsWriter: StreamWriter | null;
    packetWriter: StreamWriter | null;
    callsWriter: StreamWriter | null;
    tablesWriter: StreamWriter | null;
    netbizWriter: StreamWriter | null;
    callsCount: number;
    tablesCount: number;
    netbizCount: number;
    shotCount: number;
    heapPeak: number;
    liveBytes: number;
    stopping: boolean;
    stoppingReason: string;
    finished: boolean;
    maxPackets: number;
}

let active: ActiveSession | null = null;
let pendingStart: any = null;
let lastStatePush = 0;
let lastHeap = 0;
const seenEventIds = new Map<string, number>();

// ------------------------------------------------------------------ 工具

function notifyPanel(channel: string, payload: any): void {
    try { Editor.Ipc.sendToPanel('mcp-inspector-bridge', channel, payload); } catch (e) { }
}

function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}

function bridgeVersion(): string {
    try { return String(require('../../package.json').version || '0.0.0'); } catch (e) { return '0.0.0'; }
}

function nowId(prefix: string): string {
    const d = new Date();
    const pad = (n: number) => (n < 10 ? '0' + n : '' + n);
    const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    return prefix + '-' + ts + '-' + Math.floor(Math.random() * 46656).toString(36);
}

function optionsOf(raw: any): any {
    const opts: any = {};
    const src = raw || {};
    Object.keys(DEFAULT_OPTIONS).forEach((k) => {
        opts[k] = (src[k] === undefined || src[k] === null) ? (DEFAULT_OPTIONS as any)[k] : src[k];
    });
    return opts;
}

async function evalPage(expr: string): Promise<any> {
    try { return await cdp.evaluate(expr); } catch (e) { return undefined; }
}

async function capturePng(file: string): Promise<boolean> {
    try {
        const wc = cdp.getTarget() || cdp.findPreviewTarget();
        if (!wc || !wc.capturePage) return false;
        const img = await wc.capturePage();
        if (!img || (img.isEmpty && img.isEmpty())) return false;
        writeBuffer(file, img.toPNG());
        return true;
    } catch (e) {
        return false;
    }
}

async function refreshHeap(): Promise<number> {
    try {
        const v = await evalPage('(performance && performance.memory) ? performance.memory.usedJSHeapSize : 0');
        if (typeof v === 'number' && v > 0) lastHeap = v;
    } catch (e) { }
    return lastHeap;
}

function pushState(force = false): void {
    const now = Date.now();
    if (!force && now - lastStatePush < 250) return;
    lastStatePush = now;
    const payload: any = {
        status: active ? (active.current ? 'recording-checkpoint' : 'recording') : 'idle',
        sessions: list(),
        active: active ? {
            id: active.id,
            type: active.type,
            startedAt: active.startedAt,
            elapsedMs: now - active.startedAt,
            bytes: active.liveBytes,
            checkpoints: active.checkpointIndex,
            packets: active.packets.length,
            shots: active.shotCount,
            heapPeak: active.heapPeak,
            armed: false,
            calls: active.callsCount,
            tables: active.tablesCount,
            netbiz: active.netbizCount,
        } : null,
        storageDir: store.getRootDir(),
        version: bridgeVersion(),
    };
    notifyPanel('recorder-state', payload);
}

// ------------------------------------------------------------------ 列表 / 详情

export function list(): any[] {
    const idx = store.readIndex();
    return idx.sessions.map((s) => ({
        id: s.id,
        type: s.type,
        createdAt: s.createdAt,
        durationMs: s.durationMs,
        status: s.status,
        sizeRawBytes: s.sizeRawBytes,
        sizeGzBytes: s.sizeGzBytes,
        heap: s.heap,
        counts: s.counts,
        options: { protocolFilter: s.options && s.options.protocolFilter, l2Mode: s.options && s.options.l2Mode },
        note: s.note,
        checkpoints: (s.checkpoints || []).map((c) => ({
            id: c.id, index: c.index, createdAt: c.createdAt, chainMs: c.chainMs,
            settleReason: c.settleReason, beforeCoverage: c.beforeCoverage,
            snapshotCostMs: c.snapshotCostMs, sizeRawBytes: c.sizeRawBytes,
            sizeGzBytes: c.sizeGzBytes, counts: c.counts, timingAccuracy: c.timingAccuracy,
        })),
    }));
}

function snapshotToTree(snap: Snapshot | null, maxNodes = 4000): any {
    if (!snap || !Array.isArray(snap.nodes)) return null;
    const nodes = snap.nodes.slice(0, maxNodes);
    const root: any = { p: '', n: snap.scene || 'Scene', children: [] };
    const map = new Map<string, any>();
    map.set('', root);
    let truncated = snap.nodes.length > maxNodes;
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (!n || !n.p) continue;
        const item: any = {
            p: n.p, n: n.n, a: n.a, x: n.x, y: n.y, o: n.o, c: n.c,
            comps: n.comps || [],
            children: [],
        };
        map.set(n.p, item);
        const idx = n.p.lastIndexOf('/');
        const parentPath = idx === -1 ? '' : n.p.slice(0, idx);
        const parent = map.get(parentPath) || root;
        parent.children.push(item);
        nodes[i] = item;
    }
    return { root, truncated, total: snap.nodes.length };
}

function readProfileTree(file: string): any {
    const gz = file + '.gz';
    if (!fs.existsSync(file) && !fs.existsSync(gz)) return null;
    try {
        let text = '';
        if (fs.existsSync(file)) text = fs.readFileSync(file, 'utf-8');
        else text = require('zlib').gunzipSync(fs.readFileSync(gz)).toString('utf-8');
        const prof = JSON.parse(text);
        const tree = buildProjectTree(prof);
        return {
            rows: tree.rows.slice(0, 4000),
            totalUs: tree.totalUs,
            engineUs: tree.engineUs,
            functions: tree.functions.slice(0, 300),
            topUrls: summarizeUrls(prof, 12),
            truncated: tree.rows.length > 4000,
            projectOnly: true,
        };
    } catch (e) {
        return null;
    }
}

export function detail(id: string, cpId?: string): any {
    const idx = store.readIndex();
    const session = idx.sessions.find((s) => s.id === id);
    if (!session) return { error: 'NOT_FOUND' };
    const dir = store.sessionDir(id);

    if (cpId) {
        const cpMeta = (session.checkpoints || []).find((c) => c.id === cpId);
        if (!cpMeta) return { error: 'CHECKPOINT_NOT_FOUND' };
        const cpDir = store.checkpointDir(id, cpId);
        const before = readJsonMaybeGz(path.join(cpDir, 'state-before.json')) as Snapshot | null;
        const after = readJsonMaybeGz(path.join(cpDir, 'state-after.json')) as Snapshot | null;
        const diff = readJsonMaybeGz(path.join(cpDir, 'diff.json'));
        const network = readRecords(path.join(cpDir, 'network.jsonl'), 2000);
        const profile = readProfileTree(path.join(cpDir, 'profile.cpuprofile'));
        return {
            session: summarizeSession(session),
            checkpoint: cpMeta,
            diff: diff || { added: [], removed: [], changed: [], truncated: true },
            before: snapshotToTree(before),
            after: snapshotToTree(after),
            profile,
            network,
            shots: {
                before: fileUrl(path.join(cpDir, 'shot-before.png')),
                after: fileUrl(path.join(cpDir, 'shot-after.png')),
            },
        };
    }

    // 点击录制（操作录制）：三列数据 —— 调用链 / 配置表 / 业务网络
    if (session.type === 'click') {
        const calls = readRecords(path.join(dir, 'calls.jsonl.gz'), 25000);
        calls.sort((x: any, y: any) => (x.id || 0) - (y.id || 0));
        const tables = readRecords(path.join(dir, 'tables.jsonl.gz'), 3000);
        const netbiz = readRecords(path.join(dir, 'netbiz.jsonl.gz'), 3000);
        const events = readRecords(path.join(dir, 'events.jsonl.gz'), 3000);
        let netOut = netbiz;
        if (!netOut.length) {
            const raw = readRecords(path.join(dir, 'network.jsonl.gz'), 3000);
            netOut = raw.map((p: any) => ({ t: p.t, dir: p.dir, id: p.c, data: p.payload, raw: true }));
        }
        const moduleMap: Record<string, { mod: string; calls: number; selfUs: number }> = {};
        for (let i = 0; i < calls.length; i++) {
            const c = calls[i];
            const k = String(c.mod || '(unknown)');
            const m = moduleMap[k] || { mod: k, calls: 0, selfUs: 0 };
            m.calls++;
            m.selfUs += Number(c.dur) || 0;
            moduleMap[k] = m;
        }
        const hasData = calls.length > 0 || tables.length > 0 || netbiz.length > 0;
        const hasOldCheckpoints = (session.checkpoints || []).length > 0;
        if (hasData || !hasOldCheckpoints) {
            return {
                flow: true,
                session: summarizeSession(session),
                calls: calls.slice(0, 8000),
                tables: tables.slice(-3000),
                netbiz: netOut.slice(-3000),
                events,
                modules: Object.keys(moduleMap).map((k) => moduleMap[k]).sort((a, b) => b.calls - a.calls).slice(0, 200),
            };
        }
        // 旧版点击录制（检查点式）没有仪表数据：继续走下面的旧详情
    }

    // 会话级详情（时间 / 网络）
    const metrics = readRecords(path.join(dir, 'metrics.jsonl.gz'), 4000);
    const changes = readRecords(path.join(dir, 'changes.jsonl.gz'), 3000);
    const events = readRecords(path.join(dir, 'events.jsonl.gz'), 3000);
    const packets = readRecords(path.join(dir, 'network.jsonl.gz'), 3000);
    const shotDir = path.join(dir, 'shots');
    let shots: string[] = [];
    try {
        shots = fs.readdirSync(shotDir).filter((f) => f.endsWith('.png')).sort().slice(-60).map((f) => fileUrl(path.join(shotDir, f)));
    } catch (e) { }
    const sessProfile = readJsonMaybeGz(path.join(dir, 'profile.session.json'));
    return {
        session: summarizeSession(session),
        profile: sessProfile ? {
            rows: (sessProfile.rows || []).slice(0, 4000),
            functions: sessProfile.functions || [],
            segments: sessProfile.segments || [],
            topUrls: sessProfile.topUrls || [],
            totalUs: sessProfile.totalUs || 0,
            engineUs: sessProfile.engineUs || 0,
            truncated: !!sessProfile.truncated,
            sampleKind: sessProfile.sampleKind || 'continuous',
        } : null,
        metrics, changes, events, packets: packets.slice(-2000), shots,
    };
}

function summarizeSession(s: store.SessionMeta): any {
    return {
        id: s.id, type: s.type, createdAt: s.createdAt, durationMs: s.durationMs,
        status: s.status, sizeRawBytes: s.sizeRawBytes, sizeGzBytes: s.sizeGzBytes,
        heap: s.heap, counts: s.counts, options: s.options, note: s.note,
        checkpoints: s.checkpoints || [],
    };
}

function fileUrl(p: string): string {
    try {
        if (!fs.existsSync(p)) return '';
        return 'file://' + encodeURI(p.replace(/\\/g, '/'));
    } catch (e) {
        return '';
    }
}

export function compare(a: any, b: any): any {
    if (!a || !b || a.id === b.id && a.cpId === b.cpId) return { error: 'INVALID' };
    const sa = findSession(a.id); const sb = findSession(b.id);
    if (!sa || !sb || sa.type !== sb.type) return { error: 'TYPE_MISMATCH' };

    if (sa.type === 'click') {
        if (!a.cpId || !b.cpId) {
            const ca = readRecords(path.join(store.sessionDir(a.id), 'calls.jsonl.gz'), 100000);
            const cb = readRecords(path.join(store.sessionDir(b.id), 'calls.jsonl.gz'), 100000);
            const fnKey = (c: any) => String(c.cls || '') + '.' + String(c.fn || '');
            const agg = (list: any[]) => {
                const m = new Map<string, { key: string; count: number; selfUs: number; mod: string }>();
                for (let i = 0; i < list.length; i++) {
                    const c = list[i];
                    const k = fnKey(c);
                    const cur = m.get(k) || { key: k, count: 0, selfUs: 0, mod: String(c.mod || '') };
                    cur.count++; cur.selfUs += Number(c.dur) || 0;
                    m.set(k, cur);
                }
                return m;
            };
            const ma = agg(ca); const mb = agg(cb);
            const rows: any[] = [];
            ma.forEach((v, k) => {
                const bv = mb.get(k);
                rows.push({ key: k, mod: v.mod, aCount: v.count, bCount: bv ? bv.count : 0, aUs: v.selfUs, bUs: bv ? bv.selfUs : 0 });
            });
            mb.forEach((v, k) => { if (!ma.has(k)) rows.push({ key: k, mod: v.mod, aCount: 0, bCount: v.count, aUs: 0, bUs: v.selfUs }); });
            rows.sort((p, q) => Math.abs(q.bUs - q.aUs) - Math.abs(p.bUs - p.aUs));
            return { kind: 'click-flow', a: summarizeSession(sa), b: summarizeSession(sb), functions: rows.slice(0, 300) };
        }
        const pa = readProfileTree(path.join(store.checkpointDir(a.id, a.cpId), 'profile.cpuprofile'));
        const pb = readProfileTree(path.join(store.checkpointDir(b.id, b.cpId), 'profile.cpuprofile'));
        const fa = pa ? pa.functions : [];
        const fb = pb ? pb.functions : [];
        const da = readJsonMaybeGz(path.join(store.checkpointDir(a.id, a.cpId), 'diff.json'));
        const db = readJsonMaybeGz(path.join(store.checkpointDir(b.id, b.cpId), 'diff.json'));
        const ma = (sa.checkpoints || []).find((c) => c.id === a.cpId);
        const mb = (sb.checkpoints || []).find((c) => c.id === b.cpId);
        return {
            kind: 'click',
            a: { session: summarizeSession(sa), checkpoint: ma || null },
            b: { session: summarizeSession(sb), checkpoint: mb || null },
            functions: diffFunctionTables(fa, fb).slice(0, 300),
            states: {
                a: da ? { added: da.added.length, removed: da.removed.length, changed: da.changed.length } : null,
                b: db ? { added: db.added.length, removed: db.removed.length, changed: db.changed.length } : null,
            },
        };
    }

    if (sa.type === 'network') {
        const pa = readRecords(path.join(store.sessionDir(a.id), 'network.jsonl.gz'), 100000);
        const pb = readRecords(path.join(store.sessionDir(b.id), 'network.jsonl.gz'), 100000);
        return {
            kind: 'network',
            a: summarizeSession(sa), b: summarizeSession(sb),
            packets: diffPacketSets(pa, pb),
        };
    }

    const ma = readRecords(path.join(store.sessionDir(a.id), 'metrics.jsonl.gz'), 100000);
    const mb = readRecords(path.join(store.sessionDir(b.id), 'metrics.jsonl.gz'), 100000);
    return { kind: 'timeline', a: summarizeSession(sa), b: summarizeSession(sb), metrics: diffMetrics(ma, mb) };
}

function diffMetrics(a: any[], b: any[]): any {
    const avg = (arr: any[], key: string) => {
        let sum = 0; let n = 0;
        for (let i = 0; i < arr.length; i++) { const v = arr[i] && arr[i][key]; if (typeof v === 'number') { sum += v; n++; } }
        return n ? sum / n : 0;
    };
    const keys = ['fps', 'avgFps', 'fps1pLow', 'drawCall', 'logicTime', 'renderTime', 'totalMemory', 'nodeCount'];
    const rows = keys.map((k) => ({ key: k, a: Math.round(avg(a, k) * 100) / 100, b: Math.round(avg(b, k) * 100) / 100 }));
    return { rows, aCount: a.length, bCount: b.length };
}

function findSession(id: string): store.SessionMeta | null {
    const idx = store.readIndex();
    return idx.sessions.find((s) => s.id === id) || null;
}

// ------------------------------------------------------------------ 页面事件

cdp.on('Runtime.consoleAPICalled', (params: any) => {
    try {
        const args = params && params.args ? params.args : [];
        let text = '';
        for (let i = 0; i < args.length; i++) if (args[i] && typeof args[i].value === 'string') text += args[i].value + ' ';
        const idx = text.indexOf('[mcp-recorder] mark');
        if (idx === -1) return;
        const m = /mark\s+(\S+)/.exec(text);
        if (!m) return;
        marks.set(m[1], Math.round((params.timestamp || 0) * 1e6));
    } catch (e) { }
});

const marks = new Map<string, number>();

/** 订阅网络帧 */
cdp.on('Network.webSocketFrameSent', (params: any) => onNetFrame(params, 'req'));
cdp.on('Network.webSocketFrameReceived', (params: any) => onNetFrame(params, 'res'));

function onNetFrame(params: any, dir: 'req' | 'res'): void {
    if (!active || !active.networkOn) return;
    try {
        const resp = params.response || {};
        const payload: string = resp.payloadData || '';
        const parsed = parsePacket(payload);
        if (!matchProtocolFilter(parsed ? parsed.c : undefined, dir, active.options.protocolFilter)) return;
        const keepFull = active.type === 'network';
        const cap = keepFull ? active.options.payloadTruncateBytes : Math.min(2048, active.options.payloadTruncateBytes);
        const rec: PacketRec = {
            t: Date.now(),
            ts: params.timestamp,
            dir: dir,
            c: parsed ? parsed.c : undefined,
            o: parsed ? parsed.o : undefined,
            size: payload.length,
            requestId: params.requestId,
            payload: payload.length > cap ? payload.slice(0, cap) : payload,
        };
        if (dir === 'req' && parsed && parsed.o) active.sentAt.set(String(parsed.o), params.timestamp || 0);
        if (dir === 'res' && parsed && parsed.o) {
            const sent = active.sentAt.get(String(parsed.o));
            if (sent) { rec.latency = Math.max(0, ((params.timestamp || 0) - sent) * 1000); active.sentAt.delete(String(parsed.o)); }
        }
        active.packets.push(rec);
        const capCount = active.type === 'network' ? active.maxPackets : 5000;
        while (active.packets.length > capCount) active.packets.shift();
        active.meta.counts.packets++;
        active.liveBytes += rec.size;
        if (active.packetWriter) active.packetWriter.append(rec);
        if (active.current) { active.current.netFrames++; active.current.lastNetAt = Date.now(); }
        maybeRotateWriters();
    } catch (e) { }
}

function maybeRotateWriters(): void {
    if (!active) return;
    if (active.liveBytes > active.options.maxSizeBytes) {
        stop('truncated');
    }
}

cdp.onDetach((reason: string) => {
    if (active) {
        active.stoppingReason = 'aborted';
        finishSession('aborted', 'CDP detached: ' + reason);
    }
});

export function onPageEvent(payload: any): void {
    if (!payload || typeof payload !== 'object') return;
    if (payload.eventId) {
        const now = Date.now();
        seenEventIds.forEach((t, k) => { if (now - t > 15000) seenEventIds.delete(k); });
        if (seenEventIds.has(payload.eventId)) return;
        seenEventIds.set(payload.eventId, now);
    }
    if (!active) return;
    if (payload.kind === 'status') { pushState(); return; }

    if (active.eventsWriter) active.eventsWriter.append(payload);
    active.meta.counts.events++;

    pushState();
}

const seenBatchIds = new Set<string>();

/** 仪表批量数据（函数调用 / 表查询 / 业务网络），来自页面直发或面板兜底转发 */
export function handleBatch(payload: any): void {
    if (!active || active.type !== 'click' || !payload || !Array.isArray(payload.events)) return;
    if (payload.batchId) {
        if (seenBatchIds.has(payload.batchId)) return;
        seenBatchIds.add(payload.batchId);
        if (seenBatchIds.size > 500) seenBatchIds.clear();
    }
    const s = active;
    const maxCalls = 60000;
    const maxRows = 20000;
    for (let i = 0; i < payload.events.length; i++) {
        const ev = payload.events[i];
        if (!ev || !ev.e) continue;
        try {
            if (ev.e === 'c') {
                if (s.callsCount >= maxCalls) continue;
                if (s.callsWriter) s.callsWriter.append(ev);
                s.callsCount++;
            } else if (ev.e === 't') {
                if (s.tablesCount >= maxRows) continue;
                if (s.tablesWriter) s.tablesWriter.append(ev);
                s.tablesCount++;
            } else if (ev.e === 'n') {
                if (s.netbizCount >= maxRows) continue;
                if (s.netbizWriter) s.netbizWriter.append(ev);
                s.netbizCount++;
            }
        } catch (e) { }
    }
    s.liveBytes += Math.min(2000, 80 + payload.events.length * 120);
    s.meta.counts.calls = s.callsCount;
    s.meta.counts.tables = s.tablesCount;
    s.meta.counts.netbiz = s.netbizCount;
    maybeRotateWriters();
    pushState();
}

// ------------------------------------------------------------------ 预检 / 启动

export async function preflight(type: string): Promise<any> {
    const t = cdp.findPreviewTarget();
    if (!t) return { error: 'NO_PREVIEW', message: '未找到预览画面，请先打开预览面板' };
    if (cdp.isAttached()) return { ok: true };

    try {
        if (t.isDevToolsOpened && t.isDevToolsOpened()) {
            notifyPanel('recorder-close-devtools', {});
            await sleep(450);
        }
    } catch (e) { }

    if (!cdp.ensureAttached()) {
        const st = await bridgeStatus();
        // 目标存在但 attach 失败，几乎必然是另一个 CDP 客户端（VSCode / DevTools）。
        // 只要代理在跑就给出抢占选项；老版本桥拿不到 clients 数时也照给。
        if (st.reachable) return { needTakeover: true, clients: st.clients };
        const err = cdp.getLastAttachError();
        return { error: 'ATTACH_FAILED', message: String(err && err.message || 'CDP attach 失败') };
    }
    return { ok: true };
}

export async function start(req: any): Promise<any> {
    if (active) return { error: 'BUSY', message: '已有录制在进行中' };
    const type = req && req.type;
    if (type !== 'click' && type !== 'timeline' && type !== 'network') return { error: 'BAD_TYPE' };

    let pf = await preflight(type);
    if (pf.needTakeover) {
        if (!req.takeover) { pendingStart = req; return pf; }
        await detachExternalClients();
        await sleep(350);
        pf = await preflight(type);
    }
    if (!pf.ok) return pf;

    const options = optionsOf(req.options);
    const id = nowId('s');
    const dir = store.sessionDir(id);
    fs.mkdirSync(dir, { recursive: true });

    active = {
        id, type, dir, options,
        startedAt: Date.now(),
        meta: {
            id, type, schemaVersion: 1, bridgeVersion: bridgeVersion(),
            createdAt: Date.now(), durationMs: 0, status: 'recording',
            sizeRawBytes: 0, sizeGzBytes: 0, heap: {},
            counts: { checkpoints: 0, packets: 0, events: 0, changes: 0, shots: 0 },
            options,
        },
        profilerOn: false, networkOn: false,
        metricsTimer: null, changesTimer: null, shotsTimer: null, armedShotsTimer: null,
        profileTimer: null, profileBusy: false, segmentStart: 0,
        merger: new ProfileMerger(), engineUs: 0, urlTop: new Map(), segments: [],
        deadlineTimer: null,
        checkpointIndex: 0, current: null, clickQueue: [],
        armedShots: [],
        packets: [], sentAt: new Map(),
        metricsWriter: null, changesWriter: null, eventsWriter: null, packetWriter: null,
        callsWriter: null, tablesWriter: null, netbizWriter: null,
        callsCount: 0, tablesCount: 0, netbizCount: 0,
        shotCount: 0, heapPeak: 0, liveBytes: 0,
        stopping: false, stoppingReason: '', finished: false, maxPackets: 200000,
    };

    // 页面探针必须存在且能工作
    const pageState = await evalPage('window.__mcpRecord ? window.__mcpRecord.state() : null');
    if (!pageState) {
        active = null;
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { }
        return { error: 'PROBE_MISSING', message: '页面里没有录制探针，请刷新预览后重试' };
    }

    try {
        await cdp.enableDomain('Runtime');
        if (type === 'click' || type === 'timeline') {
            await cdp.enableDomain('Network');
            active.networkOn = true;
        } else if (type === 'network') {
            await cdp.enableDomain('Network');
            active.networkOn = true;
        }

        active.eventsWriter = new StreamWriter(dir, 'events');
        active.meta.heap.before = await refreshHeap();
        active.heapPeak = lastHeap;

        // 点击录制走"函数仪表"（精确调用链 + 入参/返回值 + 表查询 + 业务网络），不再做采样
        if (type !== 'click') {
            await cdp.send('Profiler.enable');
            await cdp.send('Profiler.setSamplingInterval', { interval: options.profileSampleInterval });
            await cdp.send('Profiler.start');
            active.profilerOn = true;
            active.segmentStart = Date.now();
            active.profileTimer = setInterval(() => { rotateProfiler(); }, options.profileSegmentMs || 5000);
        }

        if (type === 'click') {
            active.callsWriter = new StreamWriter(dir, 'calls');
            active.tablesWriter = new StreamWriter(dir, 'tables');
            active.netbizWriter = new StreamWriter(dir, 'netbiz');
            active.packetWriter = new StreamWriter(dir, 'network');
            await evalPage('window.__mcpRecord.install(' + JSON.stringify({
                snapshotOnClick: false,
                instrument: true,
                instrumentOptions: {
                    maxCalls: options.maxCalls,
                    includeHot: !!options.includeHot,
                    moduleFilter: options.moduleFilter || '',
                    maxEventsPerSec: options.maxEventsPerSec,
                    clickOnly: options.clickOnly !== false,
                },
            }) + ')');
            try {
                const ist = await evalPage('window.__mcpInstrument ? window.__mcpInstrument.state() : null');
                if (!ist || !ist.modules) {
                    notifyPanel('recorder-toast', { kind: 'warn', text: '没有捕获到工程模块（预览可能早于探针启动）；请刷新预览后重新录制' });
                }
            } catch (e) { }
            startSessionDeadline(options.timelineMaxMs);
        } else if (type === 'timeline') {
            await evalPage('window.__mcpRecord.install(' + JSON.stringify({
                snapshotBudgetMs: options.snapshotBudgetMs,
                maxNodes: options.maxNodes,
                l2Mode: options.recordChanges ? options.l2Mode : 'off',
                snapshotOnClick: false,
            }) + ')');
            active.metricsWriter = new StreamWriter(dir, 'metrics');
            if (options.recordChanges) active.changesWriter = new StreamWriter(dir, 'changes');
            active.packetWriter = new StreamWriter(dir, 'network');
            startTimelineCollectors();
            startSessionDeadline(options.timelineMaxMs);
        } else {
            active.packetWriter = new StreamWriter(dir, 'network');
            if (options.recordChanges) {
                active.changesWriter = new StreamWriter(dir, 'changes');
                await evalPage('window.__mcpRecord.install(' + JSON.stringify({
                    snapshotBudgetMs: options.snapshotBudgetMs,
                    maxNodes: options.maxNodes,
                    l2Mode: options.l2Mode,
                    snapshotOnClick: false,
                }) + ')');
                startChangesCollector();
            }
            startSessionDeadline(options.timelineMaxMs);
        }

        store.saveSessionMeta(active.meta);
        upsertIndex(active.meta);
        pushState(true);
        return { ok: true, id };
    } catch (e: any) {
        if (active) {
            active.stopping = true;
            finishSession('aborted', 'start failed: ' + (e && e.message));
        }
        return { error: 'START_FAILED', message: String(e && e.message || e) };
    }
}

async function upsertIndex(meta: store.SessionMeta): Promise<void> {
    const idx = store.readIndex();
    const pos = idx.sessions.findIndex((s) => s.id === meta.id);
    if (pos === -1) idx.sessions.unshift(meta); else idx.sessions[pos] = meta;
    store.writeIndexAtomic(idx);
}

/** 抢占确认后继续之前被挡住的录制 */
export async function confirmTakeover(): Promise<any> {
    if (!pendingStart) return { error: 'NO_PENDING' };
    const req = pendingStart;
    pendingStart = null;
    return start({ type: req.type, options: req.options, takeover: true });
}

export function cancelPending(): void {
    pendingStart = null;
}

// ------------------------------------------------------------------ 点击检查点

function handleClick(payload: any): void {
    if (!active || active.type !== 'click') return;
    if (active.current) { active.clickQueue.push(payload); return; }
    runCheckpoint(payload);
}

async function runCheckpoint(payload: any): Promise<void> {
    const s = active;
    if (!s) return;
    const index = ++s.checkpointIndex;
    const cpId = 'c-' + Date.now().toString(36) + '-' + index;
    const cpDir = store.checkpointDir(s.id, cpId);
    fs.mkdirSync(cpDir, { recursive: true });

    // 点击前画面：armed 截图环的最近一张
    try {
        const lastShot = s.armedShots[s.armedShots.length - 1];
        if (lastShot && fs.existsSync(lastShot)) fs.copyFileSync(lastShot, path.join(cpDir, 'shot-before.png'));
    } catch (e) { }

    // 点击时页面已同步拍好的"前"快照：立刻分片拉回
    let beforeBytes = 0;
    try {
        const info = await evalPage('window.__mcpRecord.snapshotLen()');
        if (info && info.bytes > 0) beforeBytes = await pullBuffer(cpDir, 'state-before.json', info.bufId, info.bytes);
    } catch (e) { }

    const cp: ActiveCheckpoint = {
        id: cpId, index, click: payload, startedAt: Date.now(), endedAt: 0,
        lastSig: '', lastL2: '', lastActivityAt: Date.now(), lastNetAt: Date.now(),
        deadline: Date.now() + s.options.maxChainMs,
        netFrames: 0, anchorUs: resolveAnchor(payload.eventId), timer: null, settled: false,
    };
    s.current = cp;
    s.meta.counts.checkpoints = index;
    pushState(true);
    startSettleWatcher(cp, beforeBytes);
}

function resolveAnchor(eventId: string): number | null {
    if (!eventId) return null;
    const v = marks.get(eventId);
    if (v) { marks.delete(eventId); return v; }
    return null;
}

function startSettleWatcher(cp: ActiveCheckpoint, beforeBytes: number): void {
    const s = active;
    if (!s) return;
    let l2Tick = 0;
    cp.timer = setInterval(async () => {
        if (!active || active !== s || s.current !== cp) return;
        const now = Date.now();
        try {
            const l1 = await evalPage("window.__mcpRecord.activity('L1')");
            if (l1 && l1 !== cp.lastSig) { cp.lastSig = l1; cp.lastActivityAt = now; }
            if (++l2Tick % 4 === 0 && s.options.l2Mode !== 'off') {
                const l2 = await evalPage("window.__mcpRecord.activity('L2')");
                if (l2 && l2 !== cp.lastL2) { cp.lastL2 = l2; cp.lastActivityAt = now; }
            }
        } catch (e) { }
        const quiet = (now - cp.lastActivityAt >= s.options.quietMs) && (now - cp.lastNetAt >= s.options.quietMs);
        if (quiet) { finishCheckpoint(cp, 'quiet', beforeBytes); return; }
        if (now >= cp.deadline) { finishCheckpoint(cp, 'timeout', beforeBytes); return; }
    }, s.options.activityPollMs);
}

async function finishCheckpoint(cp: ActiveCheckpoint, reason: string, beforeBytes: number): Promise<void> {
    const s = active;
    if (!s || s.current !== cp) return;
    s.current = null;
    cp.settled = true;
    cp.endedAt = Date.now();
    if (cp.timer) { clearInterval(cp.timer); cp.timer = null; }

    const cpDir = store.checkpointDir(s.id, cp.id);
    const chainMs = cp.endedAt - cp.startedAt;

    // 调用链：停止采样 → 裁剪 → 立即重启给下一个检查点
    let profileFile = '';
    let timingAccuracy: 'exact' | 'coarse' = 'coarse';
    if (s.profilerOn) {
        s.profileBusy = true;
        try {
            const res = await cdp.send('Profiler.stop');
            const prof = res && res.profile;
            if (prof && prof.samples && prof.samples.length > 0) {
                let startUs = cp.anchorUs;
                if (startUs && prof.startTime && startUs < prof.startTime) { startUs = prof.startTime; timingAccuracy = 'coarse'; }
                if (!startUs) startUs = Math.max(prof.startTime, prof.endTime - (chainMs + 120) * 1000);
                else if (timingAccuracy !== 'coarse') timingAccuracy = 'exact';
                let trimmed = trimProfile(prof, startUs, prof.endTime);
                if (!trimmed.samples || trimmed.samples.length === 0) {
                    // 时钟基准对不上（或点击落在采样段之外）时退回整段 profile，并标记粗对齐
                    trimmed = { nodes: prof.nodes, startTime: prof.startTime, endTime: prof.endTime, samples: prof.samples, timeDeltas: prof.timeDeltas };
                    timingAccuracy = 'coarse';
                }
                profileFile = path.join(cpDir, 'profile.cpuprofile');
                writeJson(profileFile, trimmed);
                // 检查点窗口也并入"整场调用树"，这样会话级详情同样能看
                try {
                    const pt = buildProjectTree(trimmed);
                    s.merger.addProject(pt.rows);
                    s.engineUs += pt.engineUs || 0;
                    const urls = summarizeUrls(trimmed as any, 40);
                    for (let j = 0; j < urls.length; j++) {
                        const u = urls[j];
                        const cur = s.urlTop.get(u.url) || { url: u.url, nodes: 0, samples: 0 };
                        cur.nodes += u.nodes; cur.samples += u.samples;
                        s.urlTop.set(u.url, cur);
                    }
                } catch (e) { }
            }
        } catch (e) { }
        try {
            await cdp.send('Profiler.start');
            s.segmentStart = Date.now();
        } catch (e) { s.profilerOn = false; }
        s.profileBusy = false;
    }

    // 后截图（默认关闭：需求只关心数据与调用链）
    if (s.options.captureShots) await capturePng(path.join(cpDir, 'shot-after.png'));

    // 后快照
    let afterBytes = 0;
    try {
        const info = await evalPage('window.__mcpRecord.snapshot()');
        if (info && info.bytes > 0) afterBytes = await pullBuffer(cpDir, 'state-after.json', info.bufId, info.bytes);
    } catch (e) { }

    // 差分
    const before = readJson<any>(path.join(cpDir, 'state-before.json'), null);
    const after = readJson<any>(path.join(cpDir, 'state-after.json'), null);
    const diff = diffSnapshots(before, after);
    writeJson(path.join(cpDir, 'diff.json'), diff);

    // 期间网络帧
    const winStart = cp.startedAt - 50;
    const winEnd = cp.endedAt + 50;
    const frames = s.packets.filter((p) => p.t >= winStart && p.t <= winEnd);
    if (frames.length > 0) {
        const lines = frames.map((f) => JSON.stringify(f)).join('\n');
        fs.writeFileSync(path.join(cpDir, 'network.jsonl'), lines + '\n', 'utf-8');
    }

    const sizeRaw = dirSize(cpDir);
    const cpMeta: store.CheckpointMeta = {
        id: cp.id, sessionId: s.id, index: cp.index, createdAt: cp.startedAt,
        click: {
            x: cp.click.x, y: cp.click.y, nodeUuid: cp.click.targetUuid || '',
            nodePath: '',
        },
        chainMs,
        settleReason: (reason as any),
        beforeCoverage: cp.click.beforeCoverage === 'partial' ? 'partial' : (before ? 'full' : 'none'),
        snapshotCostMs: { before: cp.click.beforeSnapshotCostMs || 0, after: 0 },
        heapDelta: undefined,
        sizeRawBytes: sizeRaw,
        sizeGzBytes: 0,
        counts: { network: frames.length, changes: diff.changed.length, events: 0 },
        timingAccuracy,
    };
    store.saveCheckpointMeta(s.id, cpMeta);

    // 同步快照超预算：本会话后续检查点自动降级为局部快照
    if (s.options.snapshotMode !== 'full' && cp.click.beforeSnapshotCostMs > s.options.snapshotBudgetMs && s.options.snapshotMode !== 'partial') {
        s.options.snapshotMode = 'partial';
        try {
            await evalPage('window.__mcpRecord.setOptions({ snapshotMode: "partial" })');
            notifyPanel('recorder-toast', { kind: 'warn', text: '同步快照耗时 ' + cp.click.beforeSnapshotCostMs + 'ms 超过预算，后续检查点自动降级为局部快照' });
        } catch (e) { }
    }

    s.meta.sizeRawBytes += sizeRaw;
    s.meta.checkpoints = store.readCheckpointMetas(s.id);
    s.meta.counts.checkpoints = s.meta.checkpoints.length;
    store.saveSessionMeta(s.meta);
    upsertIndex(s.meta);
    pushState(true);

    // 处理排队中的点击
    if (s.clickQueue.length > 0) {
        const next = s.clickQueue.shift();
        setTimeout(() => runCheckpoint(next), 120);
    }
}

// ------------------------------------------------------------------ 时间录制

function startTimelineCollectors(): void {
    const s = active;
    if (!s) return;
    let lastShotAt = 0;
    s.metricsTimer = setInterval(async () => {
        if (!active || active !== s) return;
        try {
            const tick = await evalPage('window.__mcpProfilerTick ? window.__mcpProfilerTick() : null');
            if (tick && s.metricsWriter) {
                s.metricsWriter.append(Object.assign({ t: Date.now() }, tick));
                s.liveBytes += 200;
            }
            if (typeof tick.totalMemory === 'number') s.heapPeak = Math.max(s.heapPeak, tick.jsHeapUsed || 0);
        } catch (e) { }
        pushState();
    }, 500);

    if (s.options.recordChanges) {
        s.changesTimer = setInterval(async () => {
            if (!active || active !== s || !s.changesWriter) return;
            try {
                const d = await evalPage('window.__mcpRecord ? window.__mcpRecord.diffSince() : null');
                if (d && ((d.l1 && d.l1.length) || (d.l2 && d.l2.length))) {
                    s.changesWriter.append({ t: Date.now(), l1: d.l1, l2: d.l2 });
                    s.meta.counts.changes += (d.l1.length + d.l2.length);
                    s.liveBytes += 300 * (d.l1.length + d.l2.length);
                }
            } catch (e) { }
        }, s.options.propertyScanMs);
    }

    if (!s.options.captureShots) return;
    s.shotsTimer = setInterval(async () => {
        if (!active || active !== s) return;
        const now = Date.now();
        if (now - lastShotAt < s.options.keyframeMs) return;
        lastShotAt = now;
        if (s.shotCount >= s.options.maxShots) return;
        const dir = path.join(s.dir, 'shots');
        fs.mkdirSync(dir, { recursive: true });
        const ok = await capturePng(path.join(dir, 'kf-' + String(++s.shotCount).padStart(4, '0') + '.png'));
        if (!ok) s.shotCount--;
        s.meta.counts.shots = s.shotCount;
    }, 500);
}

function startChangesCollector(): void {
    const s = active;
    if (!s || !s.changesWriter) return;
    s.changesTimer = setInterval(async () => {
        if (!active || active !== s || !s.changesWriter) return;
        try {
            const d = await evalPage('window.__mcpRecord ? window.__mcpRecord.diffSince() : null');
            if (d && ((d.l1 && d.l1.length) || (d.l2 && d.l2.length))) {
                s.changesWriter.append({ t: Date.now(), l1: d.l1, l2: d.l2 });
                s.meta.counts.changes += (d.l1.length + d.l2.length);
                s.liveBytes += 300 * (d.l1.length + d.l2.length);
            }
        } catch (e) { }
    }, s.options.propertyScanMs);
}

// ------------------------------------------------------------------ armed 相关

function startArmedShots(): void {
    const s = active;
    if (!s || !s.options.captureShots || !s.options.armedShotMs) return;
    const dir = path.join(s.dir, 'armed');
    fs.mkdirSync(dir, { recursive: true });
    s.armedShotsTimer = setInterval(async () => {
        if (!active || active !== s || s.current) return;
        const file = path.join(dir, 'arm-' + Date.now() + '.png');
        const ok = await capturePng(file);
        if (!ok) return;
        s.armedShots.push(file);
        while (s.armedShots.length > 2) {
            const old = s.armedShots.shift();
            try { if (old) fs.unlinkSync(old); } catch (e) { }
        }
    }, s.options.armedShotMs);
}

function processSegment(s: ActiveSession, prof: any, t0: number, t1: number): void {
    if (!prof || !prof.samples || prof.samples.length === 0) return;
    try {
        const tree = buildProjectTree(prof);
        if (!tree.rows || tree.rows.length === 0) { s.engineUs += tree.engineUs || 0; return; }
        s.merger.addProject(tree.rows);
        s.engineUs += tree.engineUs || 0;
        const urls = summarizeUrls(prof, 40);
        for (let i = 0; i < urls.length; i++) {
            const u = urls[i];
            const cur = s.urlTop.get(u.url) || { url: u.url, nodes: 0, samples: 0 };
            cur.nodes += u.nodes; cur.samples += u.samples;
            s.urlTop.set(u.url, cur);
        }
        const all = functionTable(tree.rows);
        const top = all.slice(0, 5).map((x) => ({ name: x.name, url: x.url, line: x.line, us: x.totalUs }));
        s.segments.push({
            t0, t1, totalUs: tree.totalUs, samples: prof.samples.length,
            functionCount: all.length,
            top,
            functions: all.slice(0, 60),
        });
        if (s.segments.length > 3000) s.segments.shift();
    } catch (e) { }
}

/**
 * 分段轮转 profile，避免单段无限增长：
 *   - 时间/网络录制：每段合并进整场调用树，并记录该段的 top 函数（时间轴用）；
 *   - 点击录制：armed 空闲段直接丢弃，只把检查点窗口的调用树合并进整场树。
 */
async function rotateProfiler(): Promise<void> {
    const s = active;
    if (!s || s.profileBusy || !s.profilerOn) return;
    if (s.type === 'click' && s.current) return;
    s.profileBusy = true;
    const t0 = s.segmentStart || Date.now();
    try {
        const res = await cdp.send('Profiler.stop');
        const prof = res && res.profile;
        if (s.type !== 'click' && prof) processSegment(s, prof, t0, Date.now());
        s.segmentStart = Date.now();
        await cdp.send('Profiler.start');
    } catch (e) {
        s.profilerOn = false;
    } finally {
        s.profileBusy = false;
    }
}

function startArmedDeadline(): void {
    const s = active;
    if (!s) return;
    s.deadlineTimer = setTimeout(() => {
        if (active === s && !s.current) stop('armed-timeout');
    }, s.options.armedTimeoutMs);
}

function startSessionDeadline(maxMs: number): void {
    const s = active;
    if (!s) return;
    s.deadlineTimer = setTimeout(() => {
        if (active === s) stop('truncated');
    }, maxMs);
}

// ------------------------------------------------------------------ 停止 / 收尾

export async function stop(reason = 'manual'): Promise<any> {
    if (!active) return { error: 'NOT_RECORDING' };
    if (active.stopping) return { ok: true };
    active.stopping = true;
    const s = active;
    // 收尾当前检查点
    if (s.current) {
        await finishCheckpoint(s.current, 'manual', 0);
    }
    await finishSession(reason === 'truncated' ? 'truncated' : 'done', reason);
    return { ok: true };
}

export function cancel(): void {
    if (active) return;
    pendingStart = null;
}

async function finishSession(status: 'done' | 'aborted' | 'truncated', reason: string): Promise<void> {
    const s = active;
    if (!s || s.finished) return;
    s.finished = true;
    const timers = [s.metricsTimer, s.changesTimer, s.shotsTimer, s.armedShotsTimer, s.profileTimer, s.deadlineTimer, s.current && s.current.timer];
    timers.forEach((t) => { try { if (t) { clearInterval(t); clearTimeout(t); } } catch (e) { } });
    if (s.profilerOn) {
        s.profileBusy = true;
        try {
            const res = await cdp.send('Profiler.stop');
            if (s.type !== 'click' && res && res.profile) processSegment(s, res.profile, s.segmentStart, Date.now());
        } catch (e) { }
        s.profilerOn = false;
        s.profileBusy = false;
    }
    try {
        const merged = s.merger.finish(6000);
        const mergedProfile = {
            rows: merged.rows,
            functions: functionTable(merged.rows).slice(0, 500),
            segments: s.segments,
            topUrls: Array.from(s.urlTop.values()).sort((a, b) => b.samples - a.samples).slice(0, 15),
            totalUs: merged.totalUs,
            engineUs: s.engineUs,
            truncated: merged.truncated,
            sampleKind: s.type === 'click' ? 'checkpoint-windows' : 'continuous',
        };
        writeJson(path.join(s.dir, 'profile.session.json'), mergedProfile);
    } catch (e) { }
    try { await evalPage('window.__mcpRecord && window.__mcpRecord.uninstall()'); } catch (e) { }
    // 给页面最后一次仪表 flush 留出 IPC 时间，再关 writer
    await sleep(250);

    const writers = [s.metricsWriter, s.changesWriter, s.eventsWriter, s.packetWriter, s.callsWriter, s.tablesWriter, s.netbizWriter];
    for (let i = 0; i < writers.length; i++) {
        const w = writers[i];
        if (w) { try { await w.finalize(); } catch (e) { } }
    }

    s.meta.sizeRawBytes = dirSize(s.dir);
    // 大 JSON 异步转 gz（录制路径禁止 gzipSync，避免卡住编辑器）
    await gzipSessionJson(s.dir);

    s.meta.durationMs = Date.now() - s.startedAt;
    s.meta.status = status;
    s.meta.note = reason;
    s.meta.heap.after = await refreshHeap();
    s.meta.heap.peak = Math.max(s.heapPeak, s.meta.heap.after || 0);
    s.meta.checkpoints = store.readCheckpointMetas(s.id);
    s.meta.sizeGzBytes = dirSize(s.dir);
    store.saveSessionMeta(s.meta);
    upsertIndex(s.meta);

    active = null;
    pushState(true);
    notifyPanel('recorder-toast', { kind: status === 'done' ? 'ok' : 'warn', text: '录制结束：' + (reason || status) });
}

async function gzipSessionJson(dir: string): Promise<void> {
    const targets: string[] = [];
    const walk = (d: string) => {
        let items: string[] = [];
        try { items = fs.readdirSync(d); } catch (e) { return; }
        for (let i = 0; i < items.length; i++) {
            const p = path.join(d, items[i]);
            let st: any;
            try { st = fs.statSync(p); } catch (e) { continue; }
            if (st.isDirectory()) { walk(p); continue; }
            if (/\.(json|cpuprofile)$/.test(p) && st.size > 512 * 1024) targets.push(p);
        }
    };
    walk(dir);
    for (let i = 0; i < targets.length; i++) {
        try { await gzipFile(targets[i], targets[i] + '.gz'); } catch (e) { }
    }
}

/** 详情读取要兼容 .gz */
function readJsonMaybeGz(file: string): any {
    const gz = file + '.gz';
    if (fs.existsSync(gz)) {
        try {
            const zlib = require('zlib');
            return JSON.parse(zlib.gunzipSync(fs.readFileSync(gz)).toString('utf-8'));
        } catch (e) { return null; }
    }
    return readJson(file, null);
}

function pullBuffer(dir: string, name: string, bufId: number, bytes: number): Promise<number> {
    return new Promise(async (resolve) => {
        const CH = 1024 * 1024;
        const parts: string[] = [];
        let pulled = 0;
        for (let off = 0; off < bytes; off += CH) {
            try {
                const part = await evalPage('window.__mcpRecord.readChunk(' + bufId + ',' + off + ',' + CH + ')');
                if (!part) break;
                parts.push(part);
                pulled += part.length;
            } catch (e) { break; }
        }
        const text = parts.join('');
        try {
            writeBuffer(path.join(dir, name), Buffer.from(text, 'utf-8'));
        } catch (e) { }
        resolve(pulled);
    });
}

// ------------------------------------------------------------------ 删除 / 打开目录

export function remove(id: string, cpId?: string): any {
    if (active) return { error: 'BUSY' };
    if (cpId) {
        const idx = store.deleteCheckpoint(id, cpId);
        const s = idx.sessions.find((x) => x.id === id);
        if (s) { s.sizeRawBytes = dirSize(store.sessionDir(id)); store.saveSessionMeta(s); store.writeIndexAtomic(idx); }
    } else {
        store.deleteSession(id);
    }
    pushState(true);
    return { ok: true, sessions: list() };
}

export function openDir(): void {
    store.openRoot();
}

export function getStatus(): any {
    return {
        active: active ? { id: active.id, type: active.type } : null,
        storageDir: store.getRootDir(),
        version: bridgeVersion(),
    };
}
