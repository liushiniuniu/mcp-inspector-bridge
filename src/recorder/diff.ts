/**
 * recorder/diff.ts
 * 纯函数：快照差分、CPU profile 裁剪与调用树、协议过滤、两条录制的对比。
 * 不依赖 Electron / fs，可用 node 直接单测（scripts/check-recorder.js）。
 */

export interface SnapComp { k: string; v: any; }
export interface SnapNode {
    p: string;           // 节点路径（parent/child 名，末尾带 uuid 后缀避免重名）
    u?: string;          // uuid
    n: string;           // name
    a: number;           // active
    x: number; y: number;
    r?: number;          // rotation/angle
    sx?: number; sy?: number;
    w?: number; h?: number;
    o?: number;          // opacity
    c?: string;          // color hex
    comps?: SnapComp[];
}
export interface Snapshot {
    v: number;
    scene: string;
    frame: number;
    paused: boolean;
    ts: number;
    nodes: SnapNode[];
}

export interface SnapshotDiff {
    added: string[];
    removed: string[];
    changed: Array<{ p: string; k: string; before: any; after: any }>;
    truncated: boolean;
}

const NODE_KEYS: Array<keyof SnapNode> = ['a', 'x', 'y', 'r', 'sx', 'sy', 'w', 'h', 'o', 'c'];

function val(v: any): any {
    if (v === undefined) return null;
    if (typeof v === 'object') {
        try { return JSON.parse(JSON.stringify(v)); } catch (e) { return String(v); }
    }
    return v;
}

function same(a: any, b: any): boolean {
    if (a === b) return true;
    if (a === null || b === null || a === undefined || b === undefined) return false;
    if (typeof a === 'object' || typeof b === 'object') {
        try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return false; }
    }
    return false;
}

export function diffSnapshots(before: Snapshot | null, after: Snapshot | null, maxChanges = 20000): SnapshotDiff {
    const out: SnapshotDiff = { added: [], removed: [], changed: [], truncated: false };
    if (!before || !after) { out.truncated = true; return out; }
    const bm = new Map<string, SnapNode>();
    const am = new Map<string, SnapNode>();
    for (let i = 0; i < before.nodes.length; i++) bm.set(before.nodes[i].p, before.nodes[i]);
    for (let i = 0; i < after.nodes.length; i++) am.set(after.nodes[i].p, after.nodes[i]);

    am.forEach((node, p) => { if (!bm.has(p)) out.added.push(p); });
    bm.forEach((_node, p) => { if (!am.has(p)) out.removed.push(p); });

    am.forEach((afterNode, p) => {
        const beforeNode = bm.get(p);
        if (!beforeNode) return;
        for (let i = 0; i < NODE_KEYS.length; i++) {
            const k = NODE_KEYS[i];
            if (!same(beforeNode[k], afterNode[k])) {
                out.changed.push({ p, k: String(k), before: val(beforeNode[k]), after: val(afterNode[k]) });
            }
        }
        if (!same(beforeNode.comps, afterNode.comps)) {
            const bc = compMap(beforeNode.comps);
            const ac = compMap(afterNode.comps);
            ac.forEach((v, key) => {
                const bv = bc.get(key);
                if (!same(bv, v)) out.changed.push({ p, k: key, before: val(bv), after: val(v) });
            });
            bc.forEach((v, key) => {
                if (!ac.has(key)) out.changed.push({ p, k: key, before: val(v), after: null });
            });
        }
    });

    if (out.changed.length > maxChanges) {
        out.changed.length = maxChanges;
        out.truncated = true;
    }
    return out;
}

function compMap(comps: SnapComp[] | undefined): Map<string, any> {
    const m = new Map<string, any>();
    if (!comps) return m;
    for (let i = 0; i < comps.length; i++) {
        const c = comps[i];
        if (!c || !c.v) continue;
        const keys = Object.keys(c.v);
        for (let j = 0; j < keys.length; j++) {
            m.set('comp:' + c.k + '.' + keys[j], c.v[keys[j]]);
        }
    }
    return m;
}

// ---------------------------------------------------------------- CPU profile

export interface ProfileNode {
    id: number;
    callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number };
    children?: number[];
    parent?: number;
    hitCount?: number;
}
export interface Profile {
    nodes: ProfileNode[];
    startTime: number;
    endTime: number;
    samples: number[];
    timeDeltas: number[];
}

/** 按绝对微秒裁剪采样（保留 [startUs, endUs]） */
export function trimProfile(profile: Profile, startUs: number, endUs: number): Profile {
    const samples = profile.samples || [];
    const deltas = profile.timeDeltas || [];
    const keepSamples: number[] = [];
    const keepDeltas: number[] = [];
    let t = profile.startTime || 0;
    let prev = startUs;
    for (let i = 0; i < samples.length; i++) {
        t += deltas[i] || 0;
        if (t >= startUs && t <= endUs) {
            keepSamples.push(samples[i]);
            keepDeltas.push(Math.max(0, t - prev));
            prev = t;
        }
    }
    return {
        nodes: profile.nodes,
        startTime: startUs,
        endTime: endUs,
        samples: keepSamples,
        timeDeltas: keepDeltas,
    };
}

export interface TreeRow {
    id: number;
    parentId: number;
    depth: number;
    name: string;
    url: string;
    line: number;
    selfUs: number;
    totalUs: number;
    samples: number;
    isGame: boolean;
}

/** 游戏代码判定（Cocos 预览页脚本 URL） */
export function isGameFrame(name: string, url: string): boolean {
    if (!url) return false;
    if (/preview-scripts\//.test(url)) return true;
    if (/quick-scripts|__qc_bundle__|quick_compile/.test(url)) return true;
    if (/\/assets\//.test(url)) return true;
    if (/cocos2d|engine\.js|engine\.min/i.test(url)) return false;
    // 兜底：非引擎文件、且不是匿名 native 帧
    return !!name && !/^cc\./.test(name);
}

/**
 * 由采样构建调用树（self = 末帧耗时，total = 子树耗时）。
 * rootId：默认根 = 最上层的游戏代码帧里 total 最大者；找不到则用 profile 根。
 */
export function buildProfileTree(profile: Profile): { rows: TreeRow[]; rootId: number | null; totalUs: number } {
    const nodes = profile.nodes || [];
    const samples = profile.samples || [];
    const deltas = profile.timeDeltas || [];
    const byId = new Map<number, ProfileNode>();
    for (let i = 0; i < nodes.length; i++) byId.set(nodes[i].id, nodes[i]);

    const parentOf = new Map<number, number>();
    for (let i = 0; i < nodes.length; i++) {
        const ch = nodes[i].children || [];
        for (let j = 0; j < ch.length; j++) parentOf.set(ch[j], nodes[i].id);
    }

    const selfUs = new Map<number, number>();
    const sampleCount = new Map<number, number>();
    let totalUs = 0;
    for (let i = 0; i < samples.length; i++) {
        const id = samples[i];
        const d = deltas[i] || 0;
        totalUs += d;
        selfUs.set(id, (selfUs.get(id) || 0) + d);
        sampleCount.set(id, (sampleCount.get(id) || 0) + 1);
    }

    const totalMap = new Map<number, number>();
    selfUs.forEach((us, id) => {
        let cur: number | undefined = id;
        const seen = new Set<number>();
        while (cur !== undefined && !seen.has(cur)) {
            seen.add(cur);
            totalMap.set(cur, (totalMap.get(cur) || 0) + us);
            cur = parentOf.get(cur);
        }
    });

    const depthMap = new Map<number, number>();
    const depthOf = (id: number): number => {
        if (depthMap.has(id)) return depthMap.get(id) as number;
        const p = parentOf.get(id);
        const d = p === undefined ? 0 : depthOf(p) + 1;
        depthMap.set(id, d);
        return d;
    };

    const rows: TreeRow[] = [];
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const cf = n.callFrame || { functionName: '', url: '', lineNumber: 0, columnNumber: 0 };
        const name = cf.functionName || '(anonymous)';
        const row: TreeRow = {
            id: n.id,
            parentId: parentOf.get(n.id) === undefined ? -1 : (parentOf.get(n.id) as number),
            depth: 0,
            name,
            url: cf.url || '',
            line: (cf.lineNumber || 0) + 1,
            selfUs: selfUs.get(n.id) || 0,
            totalUs: totalMap.get(n.id) || 0,
            samples: sampleCount.get(n.id) || 0,
            isGame: isGameFrame(name, cf.url || ''),
        };
        rows.push(row);
    }

    // 只暴露有耗时的节点，按深度排序（父在前）
    const visible = rows.filter((r) => r.totalUs > 0 || r.selfUs > 0);
    const visibleIds = new Set(visible.map((r) => r.id));
    const byIdRow = new Map<number, TreeRow>();
    visible.forEach((r) => byIdRow.set(r.id, r));

    const roots = visible.filter((r) => !visibleIds.has(r.parentId));
    roots.forEach((r) => { r.depth = 0; });
    const ordered: TreeRow[] = [];
    const walk = (row: TreeRow) => {
        ordered.push(row);
        const node = byId.get(row.id);
        const ch = node && node.children ? node.children : [];
        for (let i = 0; i < ch.length; i++) {
            const cr = byIdRow.get(ch[i]);
            if (!cr) continue;
            cr.depth = row.depth + 1;
            walk(cr);
        }
    };
    roots.sort((a, b) => b.totalUs - a.totalUs);
    roots.forEach(walk);

    // 默认根：topmost 游戏代码帧中 total 最大者
    let rootId: number | null = null;
    let bestUs = -1;
    for (let i = 0; i < ordered.length; i++) {
        const r = ordered[i];
        if (!r.isGame) continue;
        if (hasGameAncestor(r, byIdRow)) continue;
        if (r.totalUs > bestUs) { bestUs = r.totalUs; rootId = r.id; }
    }
    if (rootId === null && ordered.length > 0) rootId = ordered[0].id;

    return { rows: ordered, rootId, totalUs };
}

function hasGameAncestor(row: TreeRow, byIdRow: Map<number, TreeRow>): boolean {
    let cur = byIdRow.get(row.parentId);
    let guard = 0;
    while (cur && guard++ < 200) {
        if (cur.isGame) return true;
        cur = byIdRow.get(cur.parentId);
    }
    return false;
}

/** 项目代码判定：只认预览/构建产物里的业务脚本，引擎（cocos2d/boot/engine）一律不算 */
export function isProjectFrame(name: string, url: string): boolean {
    if (!url) return false;
    if (/__quick_compile__\.js/.test(url)) return false;
    if (/preview-scripts\//.test(url)) return true;
    if (/quick-scripts|__qc_bundle__|quick_compile/.test(url)) return true;
    if (/\/assets\/.+\.js/.test(url)) return true;
    if (/\/subpackages?\//.test(url)) return true;
    return false;
}

export interface ProjectRow {
    key: string;
    parentKey: string;
    depth: number;
    name: string;
    url: string;
    line: number;
    totalUs: number;
    selfUs: number;
    samples: number;
    entries: number;
    isGame: boolean;
}

/**
 * 只保留项目代码帧的调用链：
 *   - 每个采样先摘出栈里的项目帧（引擎帧全部丢弃），按"项目帧顺序"累计；
 *   - 最内层项目帧拿走这段时间（self），链上每个项目帧都累计 inclusive；
 *   - 最内层项目帧发生切换时记为一次"触发"（entries 近似调用次数）。
 * 整段栈里没有项目帧的时间记入 engineUs（引擎独占）。
 */
export function buildProjectTree(profile: Profile): {
    rows: ProjectRow[];
    totalUs: number;
    engineUs: number;
    functions: Array<{ name: string; url: string; line: number; totalUs: number; selfUs: number; samples: number }>;
    truncated: boolean;
} {
    const nodes = profile.nodes || [];
    const samples = profile.samples || [];
    const deltas = profile.timeDeltas || [];
    const byId = new Map<number, ProfileNode>();
    const parentOf = new Map<number, number>();
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        byId.set(n.id, n);
        const ch = n.children || [];
        for (let j = 0; j < ch.length; j++) parentOf.set(ch[j], n.id);
    }
    const keyOf = (n: ProfileNode): string => {
        const cf = n.callFrame || { functionName: '', url: '', lineNumber: 0, columnNumber: 0 };
        return (cf.functionName || '(anonymous)') + '|' + (cf.url || '') + '|' + ((cf.lineNumber || 0) + 1);
    };
    const map = new Map<string, ProjectRow>();
    let engineUs = 0;
    let prevLeaf = '';
    for (let i = 0; i < samples.length; i++) {
        const delta = deltas[i] || 0;
        let cur: number | undefined = samples[i];
        const frames: ProfileNode[] = [];
        const seen = new Set<number>();
        while (cur !== undefined && !seen.has(cur)) {
            seen.add(cur);
            const n = byId.get(cur);
            if (!n) break;
            const cf = n.callFrame || { functionName: '', url: '' } as any;
            if (isProjectFrame(cf.functionName || '', cf.url || '')) frames.unshift(n);
            cur = parentOf.get(cur);
        }
        if (frames.length === 0) {
            engineUs += delta;
            prevLeaf = '';
            continue;
        }
        let path = '';
        for (let j = 0; j < frames.length; j++) {
            const f = frames[j];
            const fk = keyOf(f);
            path = path + '>' + fk;
            let row = map.get(path);
            if (!row) {
                const parentPath = j === 0 ? '' : path.slice(0, path.length - fk.length - 1);
                const cf = f.callFrame || { functionName: '', url: '', lineNumber: 0 } as any;
                row = {
                    key: path,
                    parentKey: parentPath,
                    depth: j,
                    name: cf.functionName || '(anonymous)',
                    url: cf.url || '',
                    line: (cf.lineNumber || 0) + 1,
                    totalUs: 0, selfUs: 0, samples: 0, entries: 0, isGame: true,
                };
                map.set(path, row);
            }
            row.totalUs += delta;
            row.samples++;
            if (j === frames.length - 1) {
                row.selfUs += delta;
                if (path !== prevLeaf) { row.entries++; prevLeaf = path; }
            }
        }
    }

    const children = new Map<string, ProjectRow[]>();
    map.forEach((r) => {
        const arr = children.get(r.parentKey) || [];
        arr.push(r);
        children.set(r.parentKey, arr);
    });
    children.forEach((arr) => arr.sort((a, b) => b.totalUs - a.totalUs));
    const rows: ProjectRow[] = [];
    const walk = (parentKey: string, depth: number): void => {
        const arr = children.get(parentKey) || [];
        for (let i = 0; i < arr.length; i++) {
            const r = arr[i];
            r.depth = depth;
            rows.push(r);
            walk(r.key, depth + 1);
        }
    };
    walk('', 0);
    let totalUs = 0;
    const roots = children.get('') || [];
    for (let i = 0; i < roots.length; i++) totalUs += roots[i].totalUs;
    return { rows, totalUs, engineUs, functions: functionTable(rows), truncated: rows.length >= 6000 };
}

/** 采样到的脚本 URL 汇总（用于诊断"为什么没识别出项目函数"） */
export function summarizeUrls(profile: Profile, limit = 15): Array<{ url: string; nodes: number; samples: number }> {
    const m = new Map<string, { url: string; nodes: number; samples: number }>();
    const nodes = profile.nodes || [];
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const url = (n.callFrame && n.callFrame.url) || '';
        if (!url) continue;
        let cur = m.get(url);
        if (!cur) { cur = { url, nodes: 0, samples: 0 }; m.set(url, cur); }
        cur.nodes++;
        cur.samples += n.hitCount || 0;
    }
    return Array.from(m.values()).sort((a, b) => (b.samples - a.samples) || (b.nodes - a.nodes)).slice(0, limit);
}

/** 调用树 → 函数聚合表（用于详情与对比） */
type FuncRowLike = { name: string; url: string; line: number; totalUs: number; selfUs: number; samples: number; entries?: number };

export function functionTable(rows: FuncRowLike[]): Array<{ name: string; url: string; line: number; totalUs: number; selfUs: number; samples: number; entries: number }> {
    const m = new Map<string, { name: string; url: string; line: number; totalUs: number; selfUs: number; samples: number; entries: number }>();
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const key = r.name + '|' + r.url + '|' + r.line;
        const cur = m.get(key);
        if (cur) {
            cur.selfUs += r.selfUs;
            cur.samples += r.samples;
            cur.entries += r.entries || 0;
            if (r.totalUs > cur.totalUs) cur.totalUs = r.totalUs;
        } else {
            m.set(key, { name: r.name, url: r.url, line: r.line, totalUs: r.totalUs, selfUs: r.selfUs, samples: r.samples, entries: r.entries || 0 });
        }
    }
    return Array.from(m.values()).sort((a, b) => b.totalUs - a.totalUs);
}

export interface MergedRow {
    key: string;
    parentKey: string;
    depth: number;
    name: string;
    url: string;
    line: number;
    selfUs: number;
    totalUs: number;
    samples: number;
    entries: number;
    isGame: boolean;
}

/**
 * 把多段 CPU profile 的调用树合并成一棵"整场录制"的树。
 * 合并键 = 调用路径（父键 + 本帧 name|url|line），因此不同段的同一调用路径会被累加。
 */
export class ProfileMerger {
    private nodes = new Map<string, MergedRow>();

    add(rows: TreeRow[]): void {
        if (!rows || rows.length === 0) return;
        // 极端场景保护：调用路径过多时停止合并，避免内存失控
        if (this.nodes.size > 150000) return;
        const idKey = new Map<number, string>();
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            const parentKey = r.parentId === -1 ? '' : (idKey.get(r.parentId) || '');
            const key = parentKey + '>' + r.name + '|' + r.url + '|' + r.line;
            idKey.set(r.id, key);
            let n = this.nodes.get(key);
            if (!n) {
                n = {
                    key, parentKey, depth: r.depth, name: r.name, url: r.url, line: r.line,
                    selfUs: 0, totalUs: 0, samples: 0, entries: (r as any).entries || 0, isGame: r.isGame,
                };
                this.nodes.set(key, n);
            }
            n.selfUs += r.selfUs;
            n.totalUs += r.totalUs;
            n.samples += r.samples;
            n.entries += (r as any).entries || 0;
        }
    }

    /** 合并"只含项目帧"的调用树（key/parentKey 已经就绪） */
    addProject(rows: ProjectRow[]): void {
        if (!rows || rows.length === 0) return;
        if (this.nodes.size > 150000) return;
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            let n = this.nodes.get(r.key);
            if (!n) {
                n = {
                    key: r.key, parentKey: r.parentKey, depth: r.depth, name: r.name, url: r.url, line: r.line,
                    selfUs: 0, totalUs: 0, samples: 0, entries: 0, isGame: true,
                };
                this.nodes.set(r.key, n);
            }
            n.selfUs += r.selfUs;
            n.totalUs += r.totalUs;
            n.samples += r.samples;
            n.entries += r.entries || 0;
        }
    }

    get size(): number { return this.nodes.size; }

    finish(limit = 6000): { rows: MergedRow[]; totalUs: number; truncated: boolean } {
        const byParent = new Map<string, MergedRow[]>();
        this.nodes.forEach((n) => {
            const arr = byParent.get(n.parentKey) || [];
            arr.push(n);
            byParent.set(n.parentKey, arr);
        });
        byParent.forEach((arr) => arr.sort((a, b) => b.totalUs - a.totalUs));
        const out: MergedRow[] = [];
        let totalUs = 0;
        const walk = (parentKey: string, depth: number): void => {
            if (out.length >= limit) return;
            const children = byParent.get(parentKey) || [];
            for (let i = 0; i < children.length; i++) {
                const c = children[i];
                c.depth = depth;
                out.push(c);
                if (parentKey === '') totalUs += c.totalUs;
                walk(c.key, depth + 1);
            }
        };
        walk('', 0);
        return { rows: out, totalUs, truncated: out.length >= limit };
    }
}

export function diffFunctionTables(
    a: Array<{ name: string; url: string; line: number; totalUs: number; selfUs: number }>,
    b: Array<{ name: string; url: string; line: number; totalUs: number; selfUs: number }>
): Array<{ name: string; aUs: number | null; bUs: number | null; deltaUs: number | null; url: string }> {
    const key = (x: any) => x.name + '|' + x.url + '|' + x.line;
    const am = new Map<string, any>();
    const bm = new Map<string, any>();
    a.forEach((x) => am.set(key(x), x));
    b.forEach((x) => bm.set(key(x), x));
    const all: Array<{ name: string; aUs: number | null; bUs: number | null; deltaUs: number | null; url: string }> = [];
    am.forEach((x, k) => {
        const y = bm.get(k);
        all.push({ name: x.name, aUs: x.totalUs, bUs: y ? y.totalUs : null, deltaUs: y ? y.totalUs - x.totalUs : null, url: x.url });
    });
    bm.forEach((y, k) => {
        if (!am.has(k)) all.push({ name: y.name, aUs: null, bUs: y.totalUs, deltaUs: null, url: y.url });
    });
    all.sort((p, q) => Math.abs(q.deltaUs || q.bUs || 0) - Math.abs(p.deltaUs || p.aUs || 0));
    return all;
}

// ---------------------------------------------------------------- 网络协议

export interface ParsedPacket { c?: number; o?: string; }

/** 从 WS 帧文本解析协议 id（JSON 的 c / 应答索引 o） */
export function parsePacket(payloadText: string): ParsedPacket | null {
    if (!payloadText) return null;
    const head = payloadText.length > 200000 ? payloadText.slice(0, 200000) : payloadText;
    try {
        const obj = JSON.parse(head);
        if (!obj || typeof obj !== 'object') return null;
        return { c: typeof obj.c === 'number' ? obj.c : (obj.c !== undefined ? Number(obj.c) : undefined), o: obj.o };
    } catch (e) {
        // 兼容被截断的超长 payload：用正则捞 c
        const m = /"c"\s*:\s*(-?\d+)/.exec(head);
        if (m) return { c: Number(m[1]) };
        return null;
    }
}

/** 过滤串：`*` / `101,205` / `301-320` / `req:101` / `res:205` */
export function matchProtocolFilter(c: number | undefined, dir: 'req' | 'res', filter: string): boolean {
    const text = (filter || '').trim();
    if (!text || text === '*') return true;
    const tokens = text.split(/[,，\s]+/).filter(Boolean);
    for (let i = 0; i < tokens.length; i++) {
        let tok = tokens[i];
        let wantDir = '';
        const dm = /^(req|res):/i.exec(tok);
        if (dm) { wantDir = dm[1].toLowerCase(); tok = tok.slice(dm[0].length); }
        if (wantDir && wantDir !== dir) continue;
        if (tok === '*') return true;
        const range = /^(\d+)-(\d+)$/.exec(tok);
        if (range) {
            const a = Number(range[1]); const b = Number(range[2]);
            if (c !== undefined && c >= Math.min(a, b) && c <= Math.max(a, b)) return true;
            continue;
        }
        if (/^-?\d+$/.test(tok) && c !== undefined && Number(tok) === c) return true;
    }
    return false;
}

export interface PacketRec {
    t: number;                 // 墙钟 ms
    ts?: number;               // 页面时间戳（秒）
    dir: 'req' | 'res';
    c?: number;
    o?: string;
    size: number;
    latency?: number;
    requestId?: string;
    payload?: string;
}

export function summarizePackets(packets: PacketRec[]): Array<{ c: number; count: number; bytes: number; avgLatency: number }> {
    const m = new Map<number, { c: number; count: number; bytes: number; sumLat: number; latN: number }>();
    for (let i = 0; i < packets.length; i++) {
        const p = packets[i];
        const c = typeof p.c === 'number' ? p.c : -1;
        let cur = m.get(c);
        if (!cur) { cur = { c, count: 0, bytes: 0, sumLat: 0, latN: 0 }; m.set(c, cur); }
        cur.count++;
        cur.bytes += p.size || 0;
        if (typeof p.latency === 'number') { cur.sumLat += p.latency; cur.latN++; }
    }
    return Array.from(m.values())
        .map((x) => ({ c: x.c, count: x.count, bytes: x.bytes, avgLatency: x.latN ? x.sumLat / x.latN : 0 }))
        .sort((a, b) => b.count - a.count);
}

export function diffPacketSets(a: PacketRec[], b: PacketRec[]): {
    aOnly: Array<{ c: number; count: number }>;
    bOnly: Array<{ c: number; count: number }>;
    both: Array<{ c: number; countA: number; countB: number; latA: number; latB: number }>;
} {
    const sa = summarizePackets(a);
    const sb = summarizePackets(b);
    const am = new Map<number, any>(); sa.forEach((x) => am.set(x.c, x));
    const bm = new Map<number, any>(); sb.forEach((x) => bm.set(x.c, x));
    const aOnly: any[] = []; const bOnly: any[] = []; const both: any[] = [];
    am.forEach((x, c) => {
        const y = bm.get(c);
        if (y) both.push({ c, countA: x.count, countB: y.count, latA: x.avgLatency, latB: y.avgLatency });
        else aOnly.push({ c, count: x.count });
    });
    bm.forEach((y, c) => { if (!am.has(c)) bOnly.push({ c, count: y.count }); });
    return { aOnly, bOnly, both };
}
