/**
 * recorder/store.ts
 * 录制结果的目录布局、索引、删除与打开目录。
 *
 * 根目录：<documents>/mcp-inspector-recordings/（跨工程、不进 git）
 *   index.json
 *   <sessionId>/session.json
 *   <sessionId>/checkpoints/<cpId>/meta.json
 */
import * as fs from 'fs';
import * as path from 'path';

declare const Editor: any;

export interface SessionMeta {
    id: string;
    type: 'click' | 'timeline' | 'network';
    schemaVersion: number;
    bridgeVersion: string;
    engineVersion?: string;
    previewUrl?: string;
    createdAt: number;
    durationMs: number;
    status: 'recording' | 'done' | 'aborted' | 'truncated' | 'cancelled';
    sizeRawBytes: number;
    sizeGzBytes: number;
    heap: { before?: number; after?: number; peak?: number };
    counts: {
        checkpoints: number; packets: number; events: number; changes: number; shots: number;
        calls?: number; tables?: number; netbiz?: number;
    };
    options: any;
    note?: string;
    checkpoints?: CheckpointMeta[];
}

export interface CheckpointMeta {
    id: string;
    sessionId: string;
    index: number;
    createdAt: number;
    click: { x: number; y: number; nodeUuid?: string; nodePath?: string };
    chainMs: number;
    settleReason: 'quiet' | 'timeout' | 'manual';
    beforeCoverage: 'full' | 'partial' | 'none';
    snapshotCostMs: { before: number; after: number };
    heapDelta?: number;
    sizeRawBytes: number;
    sizeGzBytes: number;
    counts: { network: number; changes: number; events: number };
    timingAccuracy: 'exact' | 'coarse';
}

export interface RecordingIndex {
    schemaVersion: number;
    sessions: SessionMeta[];
}

export function getRootDir(): string {
    let base = '';
    try {
        const { app } = require('electron');
        if (app && typeof app.getPath === 'function') base = app.getPath('documents');
    } catch (e) { }
    if (!base) {
        try { base = path.join(require('os').homedir(), 'Documents'); } catch (e) { base = '.'; }
    }
    return path.join(base, 'mcp-inspector-recordings');
}

export function ensureRoot(): string {
    const dir = getRootDir();
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

export function sessionDir(id: string): string {
    return path.join(getRootDir(), id);
}

export function checkpointDir(sessionId: string, cpId: string): string {
    return path.join(sessionDir(sessionId), 'checkpoints', cpId);
}

export function indexPath(): string {
    return path.join(getRootDir(), 'index.json');
}

export function readIndex(): RecordingIndex {
    const raw = safeReadJson(indexPath());
    if (raw && Array.isArray(raw.sessions)) {
        // 补全老数据的缺省字段
        for (let i = 0; i < raw.sessions.length; i++) {
            const s = raw.sessions[i];
            if (!s.heap) s.heap = {};
            if (!s.counts) s.counts = { checkpoints: 0, packets: 0, events: 0, changes: 0, shots: 0 };
        }
        return raw;
    }
    return rebuildIndex();
}

export function writeIndexAtomic(idx: RecordingIndex): void {
    ensureRoot();
    const target = indexPath();
    const tmp = target + '.tmp';
    try {
        fs.writeFileSync(tmp, JSON.stringify(idx, null, 2), 'utf-8');
        fs.renameSync(tmp, target);
    } catch (e) {
        try { fs.writeFileSync(target, JSON.stringify(idx, null, 2), 'utf-8'); } catch (e2) { }
    }
}

/** 索引丢失/损坏时，扫描各 session 目录重建 */
export function rebuildIndex(): RecordingIndex {
    const root = ensureRoot();
    const sessions: SessionMeta[] = [];
    try {
        const items = fs.readdirSync(root);
        for (let i = 0; i < items.length; i++) {
            const dir = path.join(root, items[i]);
            let st: any;
            try { st = fs.statSync(dir); } catch (e) { continue; }
            if (!st.isDirectory()) continue;
            const metaFile = path.join(dir, 'session.json');
            const meta = safeReadJson(metaFile);
            if (!meta || !meta.id) continue;
            meta.checkpoints = readCheckpointMetas(meta.id);
            sessions.push(meta);
        }
    } catch (e) { }
    sessions.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const idx: RecordingIndex = { schemaVersion: 1, sessions };
    try { writeIndexAtomic(idx); } catch (e) { }
    return idx;
}

export function readCheckpointMetas(sessionId: string): CheckpointMeta[] {
    const dir = path.join(sessionDir(sessionId), 'checkpoints');
    const out: CheckpointMeta[] = [];
    try {
        const items = fs.readdirSync(dir);
        for (let i = 0; i < items.length; i++) {
            const meta = safeReadJson(path.join(dir, items[i], 'meta.json'));
            if (meta && meta.id) out.push(meta);
        }
    } catch (e) { }
    out.sort((a, b) => (a.index || 0) - (b.index || 0));
    return out;
}

export function saveSessionMeta(meta: SessionMeta): void {
    ensureRoot();
    fs.mkdirSync(sessionDir(meta.id), { recursive: true });
    writeJsonFile(path.join(sessionDir(meta.id), 'session.json'), meta);
}

export function saveCheckpointMeta(sessionId: string, meta: CheckpointMeta): void {
    const dir = checkpointDir(sessionId, meta.id);
    fs.mkdirSync(dir, { recursive: true });
    writeJsonFile(path.join(dir, 'meta.json'), meta);
}

export function deleteSession(id: string): RecordingIndex {
    const idx = readIndex();
    const target = sessionDir(id);
    try { removeDir(target); } catch (e) { }
    idx.sessions = idx.sessions.filter((s) => s.id !== id);
    writeIndexAtomic(idx);
    return idx;
}

export function deleteCheckpoint(sessionId: string, cpId: string): RecordingIndex {
    const idx = readIndex();
    const s = idx.sessions.find((x) => x.id === sessionId);
    try { removeDir(checkpointDir(sessionId, cpId)); } catch (e) { }
    if (s) {
        s.checkpoints = (s.checkpoints || []).filter((c) => c.id !== cpId);
        s.counts.checkpoints = s.checkpoints.length;
        s.sizeRawBytes = Math.max(0, s.sizeRawBytes - 0);
        saveSessionMeta(s);
    }
    writeIndexAtomic(idx);
    return idx;
}

export function openRoot(): void {
    const dir = ensureRoot();
    try {
        const { shell } = require('electron');
        if (shell && typeof shell.openPath === 'function') { shell.openPath(dir); return; }
    } catch (e) { }
    try { require('child_process').exec(`open "${dir}"`); } catch (e) { }
}

function removeDir(dir: string): void {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch (e) { }
    try {
        const items = fs.readdirSync(dir);
        for (let i = 0; i < items.length; i++) {
            const p = path.join(dir, items[i]);
            if (fs.statSync(p).isDirectory()) removeDir(p); else fs.unlinkSync(p);
        }
        fs.rmdirSync(dir);
    } catch (e) { }
}

function writeJsonFile(file: string, data: any): void {
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8');
}

function safeReadJson(file: string): any {
    try {
        if (!fs.existsSync(file)) return null;
        return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch (e) {
        return null;
    }
}
