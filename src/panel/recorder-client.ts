/**
 * panel/recorder-client.ts
 * 面板侧录制客户端：与主进程收发、维护 globalState.recorder、弹窗与 toast。
 * 组件只依赖本文件，不直接拼 IPC 通道名。
 */
const { globalState } = require('./store');
declare const Editor: any;

function channel(name: string): string {
    return 'mcp-inspector-bridge:' + name;
}

export interface Ack { error?: string; message?: string; [k: string]: any; }

export function sendToMain(name: string, args?: any, timeoutMs = 15000): Promise<any> {
    return new Promise((resolve) => {
        let done = false;
        const timer = setTimeout(() => { if (!done) { done = true; resolve({ error: 'TIMEOUT' }); } }, timeoutMs);
        try {
            if (typeof Editor === 'undefined' || !Editor.Ipc) { done = true; clearTimeout(timer); resolve({ error: 'NO_EDITOR' }); return; }
            Editor.Ipc.sendToMain(channel(name), args || {}, (err: any, res: any) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve(err ? { error: String(err && err.message || err) } : (res || {}));
            });
        } catch (e: any) {
            if (!done) { done = true; clearTimeout(timer); }
            resolve({ error: String(e && e.message || e) });
        }
    });
}

export function applyState(payload: any): void {
    const r = globalState.recorder;
    if (!payload) return;
    if (payload.status) r.status = payload.status;
    if (Array.isArray(payload.sessions)) r.sessions = payload.sessions;
    if (payload.active !== undefined) r.active = payload.active;
    if (payload.storageDir) r.storageDir = payload.storageDir;
    if (payload.version) r.version = payload.version;
}

export function toast(kind: 'ok' | 'warn' | 'err', text: string): void {
    globalState.recorder.toast = { kind, text, at: Date.now() };
}

export function clearToast(): void {
    globalState.recorder.toast = null;
}

export async function refreshList(): Promise<any[]> {
    const res = await sendToMain('recorder-list');
    if (res && Array.isArray(res.sessions)) {
        globalState.recorder.sessions = res.sessions;
        return res.sessions;
    }
    return globalState.recorder.sessions;
}

function currentOptions(): any {
    const o = globalState.recorder.options;
    return {
        protocolFilter: o.protocolFilter,
        recordChanges: !!o.recordChanges,
        l2Mode: o.l2Mode,
        quietMs: Number(o.quietMs) || 500,
        maxChainMs: Number(o.maxChainMs) || 10000,
        payloadTruncateBytes: Number(o.payloadTruncateBytes) || 32768,
        keyframeMs: Number(o.keyframeMs) || 2000,
        captureShots: !!o.captureShots,
        armedShotMs: o.captureShots ? (Number(o.armedShotMs) || 500) : 0,
        maxCalls: Number(o.maxCalls) || 50000,
        includeHot: !!o.includeHot,
        clickOnly: o.clickOnly !== false,
        moduleFilter: o.moduleFilter || '',
        maxEventsPerSec: Number(o.maxEventsPerSec) || 4000,
    };
}

export async function start(type: 'click' | 'timeline' | 'network'): Promise<void> {
    const r = globalState.recorder;
    if (r.busy || r.status !== 'idle') return;
    r.busy = true;
    try {
        const res = await sendToMain('recorder-start', { type, options: currentOptions() });
        if (res && res.needTakeover) { r.modal = { kind: 'takeover', type, clients: res.clients || 0 }; return; }
        if (res && res.error) { toast('err', res.message || res.error); return; }
        if (res && res.ok) { toast('ok', type === 'click' ? '已开始录制：在预览里操作，结束后点「停止录制」' : '录制已开始'); }
        await refreshList();
        pushOptionsIntoState();
    } finally {
        r.busy = false;
    }
}

export async function confirmTakeover(): Promise<void> {
    globalState.recorder.modal = null;
    const res = await sendToMain('recorder-takeover-confirm');
    if (res && res.needTakeover) { toast('err', '抢占失败：VSCode 可能仍在连接，请先在 VSCode 里停止调试'); return; }
    if (res && res.error) toast('err', res.message || res.error);
    else toast('warn', '已断开 VSCode 的调试连接，录制结束后请重新 F5 attach');
    await refreshList();
}

export async function cancelModal(): Promise<void> {
    globalState.recorder.modal = null;
    await sendToMain('recorder-cancel');
}

export async function stop(): Promise<void> {
    const res = await sendToMain('recorder-stop', { reason: 'manual' }, 60000);
    if (res && res.error) toast('err', res.message || res.error);
    await refreshList();
}

export async function removeSession(id: string, cpId?: string): Promise<void> {
    const res = await sendToMain('recorder-delete', { id, cpId });
    if (res && res.error) { toast('err', res.message || res.error); return; }
    if (res && res.sessions) globalState.recorder.sessions = res.sessions;
    globalState.recorder.selected = [];
    await refreshList();
}

export async function openDetail(id: string, cpId?: string): Promise<void> {
    const res = await sendToMain('recorder-detail', { id, cpId }, 30000);
    if (res && res.error) { toast('err', res.message || res.error); return; }
    globalState.recorder.detail = res;
}

export function closeDetail(): void {
    globalState.recorder.detail = null;
}

export function toggleSelect(item: { id: string; cpId?: string }): void {
    const r = globalState.recorder;
    const key = item.id + (item.cpId || '');
    const idx = r.selected.findIndex((s: any) => (s.id + (s.cpId || '')) === key);
    if (idx >= 0) { r.selected.splice(idx, 1); return; }
    if (r.selected.length >= 2) r.selected.shift();
    r.selected.push({ id: item.id, cpId: item.cpId });
}

export function isSelected(item: { id: string; cpId?: string }): boolean {
    const key = item.id + (item.cpId || '');
    return globalState.recorder.selected.some((s: any) => (s.id + (s.cpId || '')) === key);
}

export async function compareSelected(): Promise<void> {
    const r = globalState.recorder;
    if (r.selected.length !== 2) { toast('warn', '请勾选同类型的两条结果再对比'); return; }
    const [a, b] = r.selected;
    const res = await sendToMain('recorder-compare', { a, b }, 30000);
    if (res && res.error) { toast('err', res.error); return; }
    r.compare = res;
}

export function closeCompare(): void {
    globalState.recorder.compare = null;
}

export async function openDir(): Promise<void> {
    await sendToMain('recorder-open-dir');
}

export function pushOptionsIntoState(): void {
    // 预留：设置项持久化（localStorage），当前由组件直接 v-model
}
