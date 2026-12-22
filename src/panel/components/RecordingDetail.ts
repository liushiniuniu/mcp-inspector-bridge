const { computed, ref } = require('vue');

function pad2(n: number): string { return n < 10 ? '0' + n : '' + n; }

function fmtBytes(n: number): string {
    if (!n || n < 0) return '0B';
    if (n < 1024) return n + 'B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + 'KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + 'MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + 'GB';
}

function fmtTime(ts: number): string {
    try {
        const d = new Date(ts);
        return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
    } catch (e) { return ''; }
}

const KIND_LABEL: any = { click: '点击录制', timeline: '时间录制', network: '网络录制' };
const TAB_LABEL: any = { overview: '概览', tree: '调用树', diff: '状态差异', network: '网络', shots: '截图', metrics: '指标', changes: '变化流', events: '交互事件' };

function fmtMs(us: number): string {
    if (!us) return '0ms';
    if (us < 1000) return us + 'µs';
    return (us / 1000).toFixed(1) + 'ms';
}

export const RecordingDetail = {
    props: {
        data: { type: Object, required: true },
    },
    emits: ['close'],
    setup(props: any) {
        const tab = ref('tree');

        const selectedNode = ref(null);
        const selectedPacket = ref(null);
        const openSeg = ref(-1);
        const flatView = ref(false);
        const flowModule = ref('all');
        const flowSearch = ref('');
        const flowFromTime = ref(0);
        const selectedFlowCall = ref(null);
        const selectedTable = ref(null);
        const selectedNet = ref(null);
        const FLOW_LIMIT = 1500;

        const onlyClicked = ref(true);
        const flowTrigger = ref('');

        const triggerTimes = computed(() => {
            const m = new Map<string, number>();
            const evs = props.data.events || [];
            for (let i = 0; i < evs.length; i++) {
                const e = evs[i];
                if (e && e.clickId && !m.has(String(e.clickId))) m.set(String(e.clickId), Number(e.t) || 0);
            }
            return m;
        });

        const flowRows = computed(() => {
            const list = props.data.calls || [];
            const byId = new Map<number, any>();
            for (let i = 0; i < list.length; i++) {
                const c = list[i];
                byId.set(c.id, Object.assign({}, c, { children: [] as any[] }));
            }
            for (let i = 0; i < list.length; i++) {
                const n = byId.get(list[i].id);
                const p = byId.get(list[i].pid);
                if (p && p !== n) p.children.push(n);
            }
            byId.forEach((n: any) => n.children.sort((a: any, b: any) => a.id - b.id));

            const q = String(flowSearch.value || '').trim().toLowerCase();
            const mod = flowModule.value;
            const only = onlyClicked.value;
            const trig = flowTrigger.value;

            const all: any[] = [];
            byId.forEach((n: any) => all.push(n));
            const triggeredCount = all.filter((n) => n.trigger).length;
            const useClicked = only && triggeredCount > 0;

            const base = all.filter((n) => (!useClicked || n.trigger) && (!trig || String(n.trigger) === trig));
            const baseSet = new Set<any>(base);
            const hasFilter = !!q || mod !== 'all';
            const match = (n: any): boolean => {
                if (mod !== 'all' && String(n.mod || '') !== mod) return false;
                if (q) {
                    const hay = (String(n.cls || '') + '.' + String(n.fn || '') + ' ' + String(n.mod || '')).toLowerCase();
                    if (hay.indexOf(q) === -1) return false;
                }
                return true;
            };
            let include: Set<any> | null = null;
            if (hasFilter) {
                include = new Set<any>();
                const addAncestors = (n: any) => {
                    let cur = n;
                    let guard = 0;
                    while (cur && baseSet.has(cur) && guard++ < 200) {
                        include!.add(cur);
                        cur = byId.get(cur.pid);
                    }
                };
                const addDescendants = (n: any, depth: number) => {
                    if (depth > 60) return;
                    include!.add(n);
                    for (let i = 0; i < n.children.length; i++) {
                        if (baseSet.has(n.children[i])) addDescendants(n.children[i], depth + 1);
                    }
                };
                base.forEach((n) => { if (match(n)) { addAncestors(n); addDescendants(n, 0); } });
            }

            const groupMap = new Map<string, any[]>();
            for (let i = 0; i < base.length; i++) {
                const n = base[i];
                const k = n.trigger ? String(n.trigger) : '';
                let arr = groupMap.get(k);
                if (!arr) { arr = []; groupMap.set(k, arr); }
                arr.push(n);
            }
            const timeOf = (key: string, nodes: any[]): number => {
                if (triggerTimes.value.has(key)) return triggerTimes.value.get(key) as number;
                let t = Number.MAX_SAFE_INTEGER;
                for (let i = 0; i < nodes.length; i++) t = Math.min(t, Number(nodes[i].t) || t);
                return t === Number.MAX_SAFE_INTEGER ? 0 : t;
            };
            const keys = Array.from(groupMap.keys()).sort((a, b) => timeOf(a, groupMap.get(a) as any[]) - timeOf(b, groupMap.get(b) as any[]));

            const rows: any[] = [];
            let truncated = false;
            const walk = (node: any, prefix: string, isLast: boolean, isRoot: boolean) => {
                if (rows.length >= FLOW_LIMIT) { truncated = true; return; }
                if (include && !include.has(node)) return;
                const line = isRoot ? '' : prefix + (isLast ? '└─ ' : '├─ ');
                const childPrefix = isRoot ? '' : prefix + (isLast ? '   ' : '│  ');
                rows.push({ kind: 'node', node: node, prefix: line, matched: hasFilter ? match(node) : false });
                const vis: any[] = [];
                for (let i = 0; i < node.children.length; i++) {
                    const c = node.children[i];
                    if (!baseSet.has(c)) continue;
                    if (include && !include.has(c)) continue;
                    vis.push(c);
                }
                for (let i = 0; i < vis.length; i++) walk(vis[i], childPrefix, i === vis.length - 1, false);
            };

            for (let gi = 0; gi < keys.length; gi++) {
                const key = keys[gi];
                const groupNodes = groupMap.get(key) as any[];
                const roots = groupNodes.filter((n) => !baseSet.has(byId.get(n.pid)));
                roots.sort((a, b) => a.id - b.id);
                rows.push({ kind: 'header', trigger: key, time: timeOf(key, groupNodes), count: roots.length });
                for (let i = 0; i < roots.length; i++) walk(roots[i], '', i === roots.length - 1, true);
            }
            return {
                rows,
                total: list.length,
                triggered: triggeredCount,
                useClicked,
                truncated,
                groups: keys.length,
            };
        });

        const flowTables = computed(() => (props.data.tables || []).slice(-500));
        const flowNet = computed(() => (props.data.netbiz || []).slice(-500));
        const markers = computed(() => {
            const out: any[] = [];
            const seen = new Set<string>();
            const evs = props.data.events || [];
            for (let i = 0; i < evs.length; i++) {
                const e = evs[i];
                if (!e || e.kind !== 'pointer' || e.phase !== 'down') continue;
                const id = String(e.clickId || ('t' + e.t));
                if (seen.has(id)) continue;
                seen.add(id);
                out.push(e);
            }
            return out.slice(-25);
        });
        const flowModules = computed(() => props.data.modules || []);

        function pickCall(c: any): void { selectedFlowCall.value = c; }
        function pickTable(t: any): void { selectedTable.value = t; }
        function pickNet(n: any): void { selectedNet.value = n; }
        function setMarker(m: any): void { flowTrigger.value = String(m.clickId || ''); }
        function clearMarker(): void { flowTrigger.value = ''; }
        function pretty(v: any): string {
            try {
                if (typeof v === 'string') return v.length > 4000 ? v.slice(0, 4000) + '…' : v;
                const s = JSON.stringify(v, null, 1);
                return s && s.length > 4000 ? s.slice(0, 4000) + '…' : (s || '');
            } catch (e) { return '[unserializable]'; }
        }

        const isCheckpoint = computed(() => !!props.data.checkpoint);

        const diff = computed(() => props.data.diff || { added: [], removed: [], changed: [] });
        const profile = computed(() => props.data.profile || null);

        function flatten(node: any, depth: number, out: any[], cap: number): void {
            if (!node || out.length >= cap) return;
            out.push({
                p: node.p, n: node.n, a: node.a, x: node.x, y: node.y, o: node.o, c: node.c,
                comps: node.comps || [], depth: depth,
            });
            const ch = node.children || [];
            for (let i = 0; i < ch.length; i++) flatten(ch[i], depth + 1, out, cap);
        }

        const flatBefore = computed(() => {
            const out: any[] = [];
            if (props.data.before && props.data.before.root) flatten(props.data.before.root, 0, out, 800);
            return out;
        });
        const flatAfter = computed(() => {
            const out: any[] = [];
            if (props.data.after && props.data.after.root) flatten(props.data.after.root, 0, out, 800);
            return out;
        });

        const treeRows = computed(() => (profile.value && profile.value.rows) || []);

        const changedRows = computed(() => (diff.value.changed || []).slice(0, 800));
        const networkRows = computed(() => (props.data.network || props.data.packets || []).slice(-500));
        const shots = computed(() => props.data.shots || {});
        const shotList = computed(() => Array.isArray(props.data.shots) ? props.data.shots : []);
        const tabs = computed(() => {
            if (isCheckpoint.value) {
                const t = ['overview', 'tree', 'diff', 'network'];
                const sh = props.data.shots || {};
                if (sh.before || sh.after) t.push('shots');
                return t;
            }
            const t = ['overview', 'tree'];
            if (metrics.value.length > 0) t.push('metrics');
            if (changes.value.length > 0) t.push('changes');
            if (events.value.length > 0) t.push('events');
            if (networkRows.value.length > 0) t.push('network');
            if (shotList.value.length > 0) t.push('shots');
            return t;
        });
        const metrics = computed(() => (props.data.metrics || []).slice(-120));
        const changes = computed(() => (props.data.changes || []).slice(-200));
        const events = computed(() => (props.data.events || []).slice(-200));

        function pickNode(n: any): void { selectedNode.value = n; }
        function pickPacket(p: any): void { selectedPacket.value = p; }
        function toggleSeg(i: number): void { openSeg.value = openSeg.value === i ? -1 : i; }
        return {
            tab, selectedNode, selectedPacket, isCheckpoint
            , diff, profile, flatBefore, flatAfter, treeRows, changedRows, networkRows
            , shots, shotList, metrics, changes, events, tabs
            , pickNode, pickPacket, openSeg, toggleSeg, flatView
            , flowModule, flowSearch, flowTrigger, onlyClicked, selectedFlowCall, selectedTable, selectedNet
            , flowRows, flowTables, flowNet, markers, flowModules
            , pickCall, pickTable, pickNet, setMarker, clearMarker, pretty
            , fmtBytes, fmtTime, fmtMs, TAB_LABEL, KIND_LABEL,
        };
    },
    template: `
    <div v-if="data.flow" style="position: fixed; inset: 0; z-index: 21000; background: rgba(0,0,0,0.86); display: flex; align-items: center; justify-content: center;">
        <div style="width: min(1600px, 97vw); height: min(920px, 94vh); background: #1b1b1b; border: 1px solid #3a3a3a; border-radius: 8px; display: flex; flex-direction: column; color: #eee; overflow: hidden;">
            <div style="display: flex; align-items: center; gap: 12px; padding: 10px 14px; border-bottom: 1px solid #2f2f2f; background: #222;">
                <div style="font-weight: bold;">操作录制 · 调用链 / 配置表 / 网络</div>
                <div style="color: #999; font-size: 12px;">
                    {{ fmtTime(data.session.createdAt) }} · {{ (data.session.durationMs / 1000).toFixed(1) }}s ·
                    函数 {{ (data.calls || []).length }} · 表查询 {{ (data.tables || []).length }} · 网络 {{ (data.netbiz || []).length }}
                    · 体积 {{ fmtBytes(data.session.sizeGzBytes || data.session.sizeRawBytes) }}
                </div>
                <button @click="$emit('close')" style="margin-left: auto; background: #333; color: #ddd; border: 1px solid #555; border-radius: 3px; padding: 4px 12px; cursor: pointer;">关闭</button>
            </div>

            <div style="flex: 1; display: flex; gap: 8px; padding: 8px; min-height: 0;">
                <!-- 左：调用链 -->
                <div style="flex: 1.15; display: flex; flex-direction: column; border: 1px solid #333; border-radius: 4px; overflow: hidden; background: #181818;">
                    <div style="display: flex; gap: 6px; align-items: center; padding: 6px; border-bottom: 1px solid #2c2c2c; font-size: 11px; color: #aaa;">
                        <span style="color: #c5e1a5; font-weight: bold;">调用链</span>
                        <select v-model="flowModule" style="background: #111; color: #eee; border: 1px solid #444; border-radius: 3px; padding: 1px 2px; font-size: 11px; max-width: 150px;">
                            <option value="all">全部模块</option>
                            <option v-for="m in flowModules" :key="m.mod" :value="m.mod">{{ m.mod }} ({{ m.calls }})</option>
                        </select>
                        <input v-model="flowSearch" placeholder="搜索函数/类/模块（含祖先与下游）" style="flex: 1; min-width: 70px; background: #111; color: #eee; border: 1px solid #444; border-radius: 3px; padding: 1px 4px; font-size: 11px;" />
                        <label style="display: flex; gap: 3px; align-items: center; color: #aaa; white-space: nowrap;" title="只显示由界面点击触发的链（后台/定时器调用不显示）">
                            <input type="checkbox" v-model="onlyClicked" /> 只看点击
                        </label>
                        <span style="color: #666;">{{ flowRows.groups }} 组 / {{ flowRows.triggered }} 条</span>
                    </div>
                    <div v-if="markers.length" style="display: flex; gap: 4px; flex-wrap: wrap; padding: 4px 6px; border-bottom: 1px solid #2c2c2c;">
                        <span v-for="(mk, i) in markers" :key="'mk'+i" @click="setMarker(mk)"
                              style="cursor: pointer; font-size: 10px; padding: 1px 5px; border: 1px solid #555; border-radius: 8px; color: #ffb74d;"
                              :title="'点击标记：定位该点击之后'">🖱 {{ fmtTime(mk.t) }}</span>
                        <span v-if="flowTrigger" @click="clearMarker" style="cursor: pointer; font-size: 10px; color: #90caf9;">全部点击</span>
                    </div>
                    <div style="flex: 1; overflow: auto; font-family: monospace; font-size: 11px;">
                        <template v-for="(row, i) in flowRows.rows" :key="'r'+i">
                            <div v-if="row.kind === 'header'"
                                 style="padding: 4px 6px; background: #202020; color: #ffb74d; font-size: 11px; border-top: 1px solid #2c2c2c;">
                                🖱 {{ row.trigger ? ('点击 ' + fmtTime(row.time) + ' · ' + row.count + ' 条触发链') : '后台 / 未归属调用' }}
                            </div>
                            <div v-else @click="pickCall(row.node)"
                                 :style="{ display: 'flex', gap: '4px', padding: '1px 4px', cursor: 'pointer',
                                           background: selectedFlowCall === row.node ? '#12384a' : (row.matched ? 'rgba(76,175,80,0.12)' : ((row.node.err) ? 'rgba(183,28,28,0.18)' : 'transparent')) }">
                                <span style="white-space: pre; color: #555; font-family: monospace;">{{ row.prefix }}</span>
                                <span :style="{ color: row.node.synthetic ? '#4fc3f7' : (row.node.err ? '#ef9a9a' : '#c5e1a5'), whiteSpace: 'nowrap' }">
                                    {{ row.node.cls ? (row.node.cls + '.') : '' }}{{ row.node.fn }}<span v-if="row.node.proto !== undefined" style="color: #666;"> #{{ row.node.proto }}</span>
                                </span>
                                <span style="color: #555; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 130px;">{{ row.node.mod }}</span>
                                <span style="margin-left: auto; color: #81c784; white-space: nowrap;">{{ row.node.dur }}ms</span>
                            </div>
                        </template>
                        <div v-if="flowRows.rows.length === 0" style="color: #777; padding: 8px;">
                            {{ flowRows.useClicked ? '这段时间没有捕获到由界面点击触发的调用；可取消「只看点击」查看后台调用，或确认点击发生在录制开始之后。' : '没有匹配的调用。清空搜索/模块过滤，或确认工程脚本已被包装。' }}
                        </div>
                        <div v-if="flowRows.truncated" style="color: #ffb74d; padding: 4px 8px; font-size: 11px;">调用太多，仅显示前 1500 条；用搜索或模块过滤缩小范围。</div>
                    </div>
                    <div style="height: 230px; border-top: 1px solid #2c2c2c; overflow: auto; padding: 6px; background: #141414;">
                        <div v-if="selectedFlowCall" style="font-size: 11px; color: #ccc;">
                            <div style="color: #c5e1a5; margin-bottom: 4px;">{{ selectedFlowCall.cls }}.{{ selectedFlowCall.fn }} <span style="color: #666;">{{ selectedFlowCall.mod }} · {{ selectedFlowCall.dur }}ms</span></div>
                            <div style="color: #90caf9;">入参</div>
                            <pre style="margin: 2px 0 6px 0; white-space: pre-wrap; color: #ce93d8;">{{ pretty(selectedFlowCall.args) }}</pre>
                            <div style="color: #90caf9;">返回值</div>
                            <pre style="margin: 2px 0; white-space: pre-wrap; color: #9ccc65;">{{ pretty(selectedFlowCall.ret) }}</pre>
                            <div v-if="selectedFlowCall.err" style="color: #ef9a9a; margin-top: 4px;">异常：{{ selectedFlowCall.err }}</div>
                        </div>
                        <div v-else style="color: #666; font-size: 11px;">点左侧任意调用查看入参 / 返回值</div>
                    </div>
                </div>

                <!-- 中：配置表 -->
                <div style="flex: 0.9; display: flex; flex-direction: column; border: 1px solid #333; border-radius: 4px; overflow: hidden; background: #181818;">
                    <div style="padding: 6px; border-bottom: 1px solid #2c2c2c; font-size: 11px; color: #aaa;">
                        <span style="color: #ffb74d; font-weight: bold;">配置表查询</span>
                        <span style="color: #666;"> · {{ flowTables.length }}</span>
                    </div>
                    <div style="flex: 1; overflow: auto; font-family: monospace; font-size: 11px;">
                        <div v-for="(t, i) in flowTables" :key="'t'+i" @click="pickTable(t)"
                             :style="{ display: 'flex', gap: '6px', padding: '1px 4px', cursor: 'pointer', background: selectedTable === t ? '#3e2723' : 'transparent' }">
                            <span style="color: #888; width: 62px;">{{ fmtTime(t.t) }}</span>
                            <span style="color: #ffb74d; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 120px;">{{ t.table }}</span>
                            <span style="color: #777;">{{ t.api }}</span>
                            <span style="margin-left: auto; color: #81c784;">{{ t.count }}</span>
                        </div>
                        <div v-if="flowTables.length === 0" style="color: #777; padding: 8px;">没有配置表查询</div>
                    </div>
                    <div style="height: 230px; border-top: 1px solid #2c2c2c; overflow: auto; padding: 6px; background: #141414;">
                        <div v-if="selectedTable" style="font-size: 11px;">
                            <div style="color: #ffb74d;">{{ selectedTable.api }}({{ selectedTable.table }})</div>
                            <div style="color: #90caf9; margin-top: 4px;">查询条件</div>
                            <pre style="margin: 2px 0 6px 0; white-space: pre-wrap; color: #ce93d8;">{{ pretty(selectedTable.args) }}</pre>
                            <div style="color: #90caf9;">结果条数 {{ selectedTable.count }}</div>
                            <pre style="margin: 2px 0; white-space: pre-wrap; color: #9ccc65;">{{ pretty(selectedTable.sample) }}</pre>
                            <div style="color: #666; margin-top: 4px;">调用方：{{ selectedTable.cls }}.{{ selectedTable.fn }}</div>
                        </div>
                        <div v-else style="color: #666; font-size: 11px;">点左侧表查询查看条件与结果</div>
                    </div>
                </div>

                <!-- 右：网络 -->
                <div style="flex: 1; display: flex; flex-direction: column; border: 1px solid #333; border-radius: 4px; overflow: hidden; background: #181818;">
                    <div style="padding: 6px; border-bottom: 1px solid #2c2c2c; font-size: 11px; color: #aaa;">
                        <span style="color: #4fc3f7; font-weight: bold;">网络请求</span>
                        <span style="color: #666;"> · {{ flowNet.length }}</span>
                    </div>
                    <div style="flex: 1; overflow: auto; font-family: monospace; font-size: 11px;">
                        <div v-for="(n, i) in flowNet" :key="'n'+i" @click="pickNet(n)"
                             :style="{ display: 'flex', gap: '6px', padding: '1px 4px', cursor: 'pointer', background: selectedNet === n ? '#0d2f3f' : 'transparent' }">
                            <span style="color: #888; width: 62px;">{{ fmtTime(n.t) }}</span>
                            <span :style="{ color: n.dir === 'req' ? '#4fc3f7' : '#81c784', width: '24px' }">{{ n.dir === 'req' ? '↑' : '↓' }}</span>
                            <span style="color: #ffb74d; width: 52px;">#{{ n.id !== undefined ? n.id : (n.c !== undefined ? n.c : '?') }}</span>
                            <span style="color: #777; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">{{ n.mod }}{{ n.fn ? ('.' + n.fn) : '' }}</span>
                        </div>
                        <div v-if="flowNet.length === 0" style="color: #777; padding: 8px;">没有捕获到业务网络</div>
                    </div>
                    <div style="height: 230px; border-top: 1px solid #2c2c2c; overflow: auto; padding: 6px; background: #141414;">
                        <div v-if="selectedNet" style="font-size: 11px;">
                            <div style="color: #4fc3f7;">
                                {{ selectedNet.dir === 'req' ? '发送' : '接收' }}
                                #{{ selectedNet.id !== undefined ? selectedNet.id : selectedNet.c }}
                            </div>
                            <pre style="margin: 4px 0; white-space: pre-wrap; color: #9ccc65;">{{ pretty(selectedNet.data) }}</pre>
                            <div v-if="selectedNet.mod" style="color: #666;">{{ selectedNet.mod }}{{ selectedNet.fn ? ('.' + selectedNet.fn) : '' }}</div>
                        </div>
                        <div v-else style="color: #666; font-size: 11px;">点左侧网络请求查看发送/接收数据</div>
                    </div>
                </div>
            </div>
        </div>
    </div>

    <div v-else style="position: fixed; inset: 0; z-index: 21000; background: rgba(0,0,0,0.82); display: flex; align-items: center; justify-content: center;">
        <div style="width: min(1100px, 94vw); height: min(760px, 92vh); background: #1b1b1b; border: 1px solid #3a3a3a; border-radius: 8px; display: flex; flex-direction: column; color: #eee; overflow: hidden;">
            <div style="display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-bottom: 1px solid #2f2f2f; background: #222;">
                <div style="font-weight: bold;">
                    {{ isCheckpoint ? ('点击检查点 #' + (data.checkpoint.index || '')) : (KIND_LABEL[data.session.type] || '录制') }}
                </div>
                <div style="color: #999; font-size: 12px;">
                    {{ fmtTime(data.checkpoint ? data.checkpoint.createdAt : data.session.createdAt) }}
                    · 时长 {{ ((data.checkpoint ? data.checkpoint.chainMs : data.session.durationMs) / 1000).toFixed(2) }}s
                    · 体积 {{ fmtBytes(data.checkpoint ? (data.checkpoint.sizeGzBytes || data.checkpoint.sizeRawBytes) : (data.session.sizeGzBytes || data.session.sizeRawBytes)) }}
                </div>
                <div v-if="isCheckpoint" style="color: #ffb74d; font-size: 12px;">
                    快照耗时 {{ data.checkpoint.snapshotCostMs ? data.checkpoint.snapshotCostMs.before : 0 }}ms
                    / {{ data.checkpoint.beforeCoverage === 'partial' ? '局部' : '完整' }}
                    / {{ data.checkpoint.timingAccuracy === 'exact' ? '时序精确' : '时序粗对齐' }}
                </div>
                <button @click="$emit('close')" style="margin-left: auto; background: #333; color: #ddd; border: 1px solid #555; border-radius: 3px; padding: 4px 12px; cursor: pointer;">关闭</button>
            </div>

            <div style="display: flex; gap: 4px; padding: 8px 12px; border-bottom: 1px solid #2f2f2f; background: #1f1f1f;">
                <button v-for="t in tabs"
                    :key="t" @click="tab = t"
                    :style="{ padding: '4px 10px', borderRadius: '3px', border: '1px solid ' + (tab === t ? '#4fc3f7' : '#3a3a3a'),
                              background: tab === t ? '#12384a' : '#2a2a2a', color: '#ddd', cursor: 'pointer', fontSize: '12px' }">
                    {{ TAB_LABEL[t] }}
                </button>
            </div>

            <div style="flex: 1; overflow: auto; padding: 12px 14px;">
                <div v-if="tab === 'overview'">
                    <div style="display: grid; grid-template-columns: 160px 1fr; gap: 6px 12px; color: #ccc; font-size: 12px; max-width: 720px;">
                        <div style="color: #888;">状态</div><div>{{ data.session.status }}</div>
                        <div style="color: #888;">类型</div><div>{{ data.session.type }}</div>
                        <div style="color: #888;">数据体积</div><div>{{ fmtBytes(data.session.sizeRawBytes) }}（压缩后 {{ fmtBytes(data.session.sizeGzBytes) }}）</div>
                        <div style="color: #888;">堆增量</div><div>{{ data.session.heap && data.session.heap.after && data.session.heap.before ? fmtBytes(data.session.heap.after - data.session.heap.before) : '—' }}</div>
                        <div style="color: #888;">事件/变化/包</div><div>{{ data.session.counts ? (data.session.counts.events + ' / ' + data.session.counts.changes + ' / ' + data.session.counts.packets) : '—' }}</div>
                        <div v-if="isCheckpoint" style="color: #888;">点击位置</div><div>{{ data.checkpoint.click.x }}, {{ data.checkpoint.click.y }} → {{ data.checkpoint.click.nodeUuid || '—' }}</div>
                        <div v-if="isCheckpoint" style="color: #888;">结束方式</div><div>{{ data.checkpoint.settleReason }}</div>
                        <div v-if="profile" style="color: #888;">调用链</div>
                        <div v-if="profile">{{ profile.sampleKind === 'checkpoint-windows' ? '仅检查点窗口' : '整场连续采集' }} · {{ profile.segments ? profile.segments.length : 0 }} 段 · 项目累计 {{ fmtMs(profile.totalUs) }} · 引擎独占 {{ fmtMs(profile.engineUs || 0) }}</div>
                        <div v-else style="color: #888;">调用链</div><div v-if="!profile">无采样数据</div>
                        <div v-if="isCheckpoint" style="color: #888;">差异统计</div><div>新增节点 {{ diff.added.length }} · 删除 {{ diff.removed.length }} · 属性/状态变化 {{ diff.changed.length }}</div>
                    </div>
                    <div v-if="!isCheckpoint && data.session.checkpoints && data.session.checkpoints.length" style="margin-top: 12px;">
                        <div style="color: #aaa; margin-bottom: 4px;">检查点（{{ data.session.checkpoints.length }}）</div>
                        <div v-for="c in data.session.checkpoints" :key="c.id" style="font-size: 11px; display: flex; gap: 10px; padding: 2px 4px; border-bottom: 1px solid #242424;">
                            <span style="color: #888; width: 70px;">#{{ c.index }}</span>
                            <span style="color: #888; width: 70px;">{{ fmtTime(c.createdAt) }}</span>
                            <span style="color: #ddd; width: 60px;">{{ (c.chainMs / 1000).toFixed(2) }}s</span>
                            <span style="color: #ffb74d; width: 120px;">快照 {{ c.snapshotCostMs ? c.snapshotCostMs.before : 0 }}ms</span>
                            <span style="color: #81c784;">{{ c.counts ? (c.counts.changes + ' 处变化') : '' }}</span>
                        </div>
                    </div>
                    <div v-if="!isCheckpoint && changes.length" style="margin-top: 12px; color: #aaa;">最近变化：{{ changes.length }} 批（详情见「变化流」）</div>
                </div>

                <div v-if="tab === 'tree'">
                    <div style="display: flex; align-items: center; gap: 14px; margin-bottom: 8px; font-size: 12px; color: #999;">
                        <span style="color: #c5e1a5; font-weight: bold;">项目代码函数链</span>
                        <span>累计 {{ profile ? fmtMs(profile.totalUs) : '—' }}</span>
                        <span>函数 {{ profile ? profile.functions.length : 0 }}</span>
                        <span>引擎独占 {{ profile ? fmtMs(profile.engineUs || 0) : '—' }}</span>
                        <button @click="flatView = false" :style="{ padding: '2px 8px', borderRadius: '3px', border: '1px solid ' + (flatView ? '#3a3a3a' : '#4fc3f7'), background: flatView ? '#2a2a2a' : '#12384a', color: '#ddd', cursor: 'pointer', fontSize: '11px' }">调用链树</button>
                        <button @click="flatView = true" :style="{ padding: '2px 8px', borderRadius: '3px', border: '1px solid ' + (flatView ? '#4fc3f7' : '#3a3a3a'), background: flatView ? '#12384a' : '#2a2a2a', color: '#ddd', cursor: 'pointer', fontSize: '11px' }">函数汇总</button>
                        <span style="color: #666;">触发次数为采样估算</span>
                    </div>
                    <div v-if="!profile" style="color: #888;">没有调用链数据（可能未采到采样，或时序对齐失败）</div>
                    <div v-else-if="treeRows.length === 0" style="color: #888;">录制期间没有采到项目代码调用（可能一直空闲/挂起，或工程脚本路径未被识别）</div>
                    <div v-if="profile && treeRows.length === 0 && profile.topUrls && profile.topUrls.length" style="margin-top: 8px; font-size: 11px; color: #999;">
                        <div style="margin-bottom: 4px;">采样到的脚本 URL（用于确认工程脚本路径是否被识别）：</div>
                        <div v-for="(u, i) in profile.topUrls" :key="'u'+i" style="padding: 1px 4px; color: #777;">
                            {{ u.url }} <span style="color: #555;">· 采样 {{ u.samples }} · 函数 {{ u.nodes }}</span>
                        </div>
                    </div>
                    <div v-else-if="!flatView" style="font-family: monospace; font-size: 11px;">
                        <div v-for="(row, idx) in treeRows" :key="(row.key || row.id) + '-' + idx"
                             style="display: flex; gap: 8px; padding: 2px 4px; border-bottom: 1px solid #242424; background: rgba(76,175,80,0.05);">
                            <span :style="{ paddingLeft: (row.depth * 12) + 'px', color: '#c5e1a5' }">{{ row.name }}</span>
                            <span style="color: #555; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 320px;">{{ row.url }}</span>
                            <span style="margin-left: auto; color: #ffb74d; width: 62px; text-align: right;">{{ row.entries || 0 }} 次</span>
                            <span style="color: #81c784; width: 72px; text-align: right;">{{ fmtMs(row.totalUs) }}</span>
                            <span style="color: #64b5f6; width: 78px; text-align: right;">self {{ fmtMs(row.selfUs) }}</span>
                        </div>
                    </div>
                    <div v-if="flatView && profile" style="font-family: monospace; font-size: 11px;">
                        <div v-for="(f, i) in profile.functions.slice(0, 200)" :key="'fn'+i"
                             style="display: flex; gap: 8px; padding: 2px 4px; border-bottom: 1px solid #242424;">
                            <span style="flex: 1; color: #c5e1a5; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">{{ f.name }} <span style="color: #555;">{{ f.url }}</span></span>
                            <span style="color: #ffb74d; width: 62px; text-align: right;">{{ f.entries || 0 }} 次</span>
                            <span style="color: #81c784; width: 72px; text-align: right;">{{ fmtMs(f.totalUs) }}</span>
                            <span style="color: #64b5f6; width: 78px; text-align: right;">self {{ fmtMs(f.selfUs) }}</span>
                        </div>
                        <div v-if="profile.functions.length > 200" style="color: #666; padding: 4px;">仅显示前 200 / {{ profile.functions.length }} 个函数</div>
                    </div>

                    <div v-if="profile && profile.segments && profile.segments.length" style="margin-top: 12px;">
                        <div style="color: #aaa; margin-bottom: 4px;">分段调用链（每段 ≈5s，共 {{ profile.segments.length }} 段；点某段可看该段函数表）</div>
                        <div v-for="(seg, i) in profile.segments" :key="'seg'+i" style="border-bottom: 1px solid #242424;">
                            <div @click="toggleSeg(i)" style="font-size: 11px; padding: 3px 4px; display: flex; gap: 10px; cursor: pointer;">
                                <span style="color: #888; width: 70px;">{{ fmtTime(seg.t0) }}</span>
                                <span style="color: #666; width: 55px;">{{ ((seg.t1 - seg.t0) / 1000).toFixed(1) }}s</span>
                                <span style="color: #81c784; width: 78px;">{{ fmtMs(seg.totalUs) }}</span>
                                <span style="color: #666; width: 52px;">{{ seg.samples }} 样</span>
                                <span style="flex: 1; color: #bbb; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                                    <span v-for="(t, j) in seg.top.slice(0, 3)" :key="j" style="margin-right: 10px;">{{ t.name }} <span style="color: #666;">{{ fmtMs(t.us) }}</span></span>
                                </span>
                                <span style="color: #666;">{{ openSeg === i ? '▾' : '▸' }}</span>
                            </div>
                            <div v-if="openSeg === i" style="padding: 4px 8px 8px 12px; font-family: monospace;">
                                <div v-for="(f, j) in seg.functions.slice(0, 60)" :key="'f'+j"
                                     style="display: flex; gap: 8px; padding: 1px 2px; font-size: 11px;"
                                     :style="{ opacity: f.name && !/^cc\./.test(f.name) ? 1 : 0.55 }">
                                    <span style="flex: 1; color: #ddd; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">{{ f.name }} <span style="color: #555;">{{ f.url }}</span></span>
                                    <span style="color: #81c784; width: 70px; text-align: right;">{{ fmtMs(f.totalUs) }}</span>
                                    <span style="color: #64b5f6; width: 78px; text-align: right;">self {{ fmtMs(f.selfUs) }}</span>
                                </div>
                                <div v-if="seg.functionCount > seg.functions.length" style="color: #666; font-size: 11px;">仅显示前 {{ seg.functions.length }} / {{ seg.functionCount }} 个函数</div>
                            </div>
                        </div>
                    </div>
                </div>

                <div v-if="tab === 'diff'">
                    <div style="display: flex; gap: 12px; height: 100%;">
                        <div style="flex: 1; min-width: 0;">
                            <div style="color: #aaa; margin-bottom: 4px;">变化（{{ diff.changed.length }}）</div>
                            <div v-for="(c, i) in changedRows" :key="i" style="font-size: 11px; padding: 2px 4px; border-bottom: 1px solid #242424;">
                                <span style="color: #90caf9;">{{ c.k }}</span>
                                <span style="color: #777;"> @ {{ c.p }}</span>
                                <div style="color: #bbb;">{{ JSON.stringify(c.before) }} → {{ JSON.stringify(c.after) }}</div>
                            </div>
                        </div>
                        <div style="flex: 1; min-width: 0; display: flex; gap: 8px;">
                            <div style="flex: 1; min-width: 0;">
                                <div style="color: #aaa; margin-bottom: 4px;">前（{{ flatBefore.length }}{{ data.before && data.before.truncated ? ' *' : '' }}）</div>
                                <div style="max-height: 560px; overflow: auto; font-size: 11px;">
                                    <div v-for="(n, i) in flatBefore" :key="'b'+i" @click="pickNode(n)"
                                         :style="{ paddingLeft: (8 + n.depth * 8) + 'px', padding: '1px 4px', cursor: 'pointer', color: n.a ? '#ccc' : '#777' }">
                                        {{ n.n }} <span style="color: #666;">({{ n.x }},{{ n.y }})</span>
                                    </div>
                                </div>
                            </div>
                            <div style="flex: 1; min-width: 0;">
                                <div style="color: #aaa; margin-bottom: 4px;">后（{{ flatAfter.length }}{{ data.after && data.after.truncated ? ' *' : '' }}）</div>
                                <div style="max-height: 560px; overflow: auto; font-size: 11px;">
                                    <div v-for="(n, i) in flatAfter" :key="'a'+i" @click="pickNode(n)"
                                         :style="{ paddingLeft: (8 + n.depth * 8) + 'px', padding: '1px 4px', cursor: 'pointer', color: n.a ? '#ccc' : '#777' }">
                                        {{ n.n }} <span style="color: #666;">({{ n.x }},{{ n.y }})</span>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                    <div v-if="selectedNode" style="margin-top: 10px; background: #151515; border: 1px solid #333; border-radius: 4px; padding: 8px; font-size: 11px; color: #bbb;">
                        <div style="color: #aaa; margin-bottom: 4px;">{{ selectedNode.p }}</div>
                        <pre style="margin: 0; white-space: pre-wrap; color: #9ccc65;">{{ JSON.stringify(selectedNode.comps, null, 1) }}</pre>
                    </div>
                </div>

                <div v-if="tab === 'network'">
                    <div v-for="(p, i) in networkRows" :key="i" @click="pickPacket(p)"
                         style="font-size: 11px; padding: 3px 4px; border-bottom: 1px solid #242424; cursor: pointer; display: flex; gap: 10px;">
                        <span :style="{ color: p.dir === 'req' ? '#4fc3f7' : '#81c784' }">{{ p.dir === 'req' ? '↑' : '↓' }}</span>
                        <span style="color: #ffb74d; width: 50px;">#{{ p.c === undefined ? '?' : p.c }}</span>
                        <span style="color: #888; width: 70px;">{{ fmtTime(p.t) }}</span>
                        <span style="color: #aaa; width: 60px;">{{ fmtBytes(p.size) }}</span>
                        <span style="color: #9575cd; width: 70px;">{{ p.latency ? p.latency.toFixed(0) + 'ms' : '' }}</span>
                        <span style="flex: 1; color: #777; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">{{ p.payload }}</span>
                    </div>
                    <div v-if="selectedPacket" style="margin-top: 10px; background: #151515; border: 1px solid #333; border-radius: 4px; padding: 8px;">
                        <pre style="margin: 0; white-space: pre-wrap; font-size: 11px; color: #9ccc65;">{{ selectedPacket.payload }}</pre>
                    </div>
                    <div v-if="networkRows.length === 0" style="color: #888;">没有网络帧（若预览已有长连接，可能需要在录制开始前刷新预览）</div>
                </div>

                <div v-if="tab === 'shots'">
                    <div v-if="isCheckpoint" style="display: flex; gap: 12px;">
                        <div style="flex: 1;">
                            <div style="color: #aaa; margin-bottom: 4px;">前（点击前最近一帧）</div>
                            <img v-if="shots.before" :src="shots.before" style="max-width: 100%; border: 1px solid #333;" />
                        </div>
                        <div style="flex: 1;">
                            <div style="color: #aaa; margin-bottom: 4px;">后</div>
                            <img v-if="shots.after" :src="shots.after" style="max-width: 100%; border: 1px solid #333;" />
                        </div>
                    </div>
                    <div v-else style="display: flex; flex-wrap: wrap; gap: 8px;">
                        <img v-for="(s, i) in shotList" :key="i" :src="s" style="width: 240px; border: 1px solid #333;" />
                        <div v-if="shotList.length === 0" style="color: #888;">没有关键帧截图</div>
                    </div>
                </div>

                <div v-if="tab === 'events'">
                    <div v-for="(ev, i) in events" :key="'ev'+i" style="font-size: 11px; padding: 3px 4px; border-bottom: 1px solid #242424; color: #bbb;">
                        <span style="color: #888; width: 70px; display: inline-block;">{{ fmtTime(ev.t) }}</span>
                        <span style="color: #90caf9;">{{ ev.kind }}</span>
                        <span v-if="ev.phase" style="color: #666;"> / {{ ev.phase }}</span>
                        <span v-if="ev.x !== undefined" style="color: #777;"> ({{ ev.x }}, {{ ev.y }})</span>
                        <span v-if="ev.key" style="color: #777;"> {{ ev.key }}</span>
                        <span v-if="ev.targetUuid" style="color: #555;"> → {{ ev.targetUuid }}</span>
                    </div>
                    <div v-if="events.length === 0" style="color: #888;">没有交互事件</div>
                </div>

                <div v-if="tab === 'metrics'">
                    <div v-for="(m, i) in metrics" :key="i" style="font-size: 11px; padding: 2px 4px; border-bottom: 1px solid #242424; color: #bbb;">
                        {{ fmtTime(m.t) }} · fps {{ m.fps }} · dc {{ m.drawCall }} · logic {{ m.logicTime }} · render {{ m.renderTime }} · mem {{ fmtBytes(m.totalMemory) }}
                    </div>
                    <div v-if="metrics.length === 0" style="color: #888;">没有指标数据</div>
                </div>

                <div v-if="tab === 'changes'">
                    <div v-for="(c, i) in changes" :key="i" style="font-size: 11px; padding: 4px; border-bottom: 1px solid #242424;">
                        <div style="color: #90caf9;">{{ fmtTime(c.t) }} · 位置/状态变化 {{ (c.l1 || []).length }} · 属性变化 {{ (c.l2 || []).length }}</div>
                        <div v-for="(n, j) in (c.l2 || []).slice(0, 6)" :key="'l2'+j" style="color: #777; padding-left: 8px;">
                            {{ n.n }} @ {{ n.p }}
                        </div>
                    </div>
                    <div v-if="changes.length === 0" style="color: #888;">没有变化流数据</div>
                </div>
            </div>
        </div>
    </div>
    `,
};
