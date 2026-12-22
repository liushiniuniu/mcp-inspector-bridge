const { computed, ref, onMounted, onUnmounted, watch } = require('vue');
const { globalState } = require('../store');
const client = require('../recorder-client');
const { RecordingDetail } = require('./RecordingDetail');
const { RecordingCompare } = require('./RecordingCompare');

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

function fmtDuration(ms: number): string {
    if (!ms || ms < 0) return '0s';
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + 's';
    return Math.floor(s / 60) + 'm' + pad2(s % 60) + 's';
}

const TYPE_ICON: any = { click: '🖱', timeline: '⏱', network: '🌐' };
const TYPE_NAME: any = { click: '点击', timeline: '时间', network: '网络' };
const TAB_LABEL: any = { overview: '概览', tree: '调用树', diff: '状态差异', network: '网络', shots: '截图', metrics: '指标', changes: '变化流' };

export const RecorderPanel = {
    components: {
        'recording-detail': RecordingDetail,
        'recording-compare': RecordingCompare,
    },
    setup() {
        const r = globalState.recorder;
        const tick = ref(Date.now());
        let timer: any = null;
        let toastTimer: any = null;

        onMounted(() => {
            client.refreshList();
            timer = setInterval(() => { tick.value = Date.now(); }, 500);
        });

        watch(() => r.toast, (v: any) => {
            if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
            if (v) toastTimer = setTimeout(() => { r.toast = null; }, 4500);
        });
        onUnmounted(() => {
            if (timer) clearInterval(timer);
            if (toastTimer) clearTimeout(toastTimer);
        });

        const filtered = computed(() => {
            const list = r.sessions || [];
            let out = r.filter === 'all' ? list.slice() : list.filter((s: any) => s.type === r.filter);
            out.sort((a: any, b: any) => (b.createdAt || 0) - (a.createdAt || 0));
            return out;
        });

        const isEmpty = computed(() => filtered.value.length === 0);
        const selectedCount = computed(() => (r.selected || []).length);
        const totalBytes = computed(() => (r.sessions || []).reduce((n: number, s: any) => n + (s.sizeGzBytes || s.sizeRawBytes || 0), 0));
        const elapsed = computed(() => {
            if (!r.active) return '00:00';
            const ms = Math.max(0, tick.value - (r.active.startedAt || tick.value));
            const s = Math.floor(ms / 1000);
            return pad2(Math.floor(s / 60)) + ':' + pad2(s % 60);
        });
        const isRecording = computed(() => r.status !== 'idle');
        const armed = computed(() => !!(r.active && r.active.armed));
        const heapText = computed(() => {
            const h = r.active && r.active.heapPeak;
            return h ? fmtBytes(h) : '—';
        });

        function start(type: string): void { client.start(type as any); }
        function stop(): void { client.stop(); }
        function toggleExpand(id: string): void {
            r.expanded[id] = !r.expanded[id];
        }
        function isExpanded(id: string): boolean { return !!r.expanded[id]; }
        function onSelect(item: any, ev: any): void {
            if (ev) ev.stopPropagation();
            client.toggleSelect(item);
        }
        function selected(item: any): boolean { return client.isSelected(item); }
        function onOpen(s: any): void { client.openDetail(s.id); }
        function onOpenCheckpoint(s: any, c: any, ev: any): void {
            if (ev) ev.stopPropagation();
            client.openDetail(s.id, c.id);
        }
        function askDelete(s: any, cp: any, ev: any): void {
            if (ev) ev.stopPropagation();
            r.modal = { kind: 'delete', id: s.id, cpId: cp ? cp.id : undefined, label: (cp ? '检查点 #' + cp.index : '会话 ' + fmtTime(s.createdAt)) };
        }
        function confirmDelete(): void {
            const m = r.modal;
            r.modal = null;
            if (m && m.kind === 'delete') client.removeSession(m.id, m.cpId);
        }
        function askClear(): void {
            r.modal = { kind: 'clear', type: r.filter };
        }
        function confirmClear(): void {
            const m = r.modal;
            r.modal = null;
            if (!m) return;
            const targets = (r.sessions || []).filter((s: any) => m.type === 'all' || s.type === m.type);
            (async () => {
                for (let i = 0; i < targets.length; i++) {
                    await client.removeSession(targets[i].id);
                }
            })();
        }
        function closeModal(): void { client.cancelModal(); }
        function onCloseDetail(): void { client.closeDetail(); }
        function onCloseCompare(): void { client.closeCompare(); }
        function onCompare(): void { client.compareSelected(); }
        function onOpenDir(): void { client.openDir(); }
        function clearToast(): void { client.clearToast(); }

        function sessionSize(s: any): string { return fmtBytes(s.sizeGzBytes || s.sizeRawBytes || 0); }
        function sessionHeap(s: any): string {
            const h = s.heap || {};
            if (h.after && h.before) {
                const d = h.after - h.before;
                return (d >= 0 ? '+' : '') + fmtBytes(Math.abs(d));
            }
            return '—';
        }
        function cpCoverage(c: any): string {
            return c.beforeCoverage === 'partial' ? '局部' : (c.beforeCoverage === 'none' ? '无' : '完整');
        }

        return {
            r, tick, filtered, isEmpty, selectedCount, totalBytes, elapsed, isRecording, armed, heapText,
            start, stop, toggleExpand, isExpanded, onSelect, selected, onOpen, onOpenCheckpoint,
            askDelete, confirmDelete, askClear, confirmClear, closeModal, onCloseDetail, onCloseCompare,
            onCompare, onOpenDir, clearToast, confirmTakeover: client.confirmTakeover,
            sessionSize, sessionHeap, cpCoverage,
            fmtBytes, fmtTime, fmtDuration, TYPE_ICON, TYPE_NAME, TAB_LABEL,
        };
    },
    template: `
    <div style="height: 100%; display: flex; flex-direction: column; color: #eee; background: #1a1a1a; font-family: sans-serif; font-size: 12px; overflow: hidden;">
        <div style="display: flex; gap: 6px; padding: 10px 10px 4px 10px;">
            <button v-for="t in ['click','timeline','network']" :key="t"
                @click="start(t)" :disabled="isRecording || r.busy"
                :style="{ flex: 1, padding: '8px 4px', borderRadius: '4px', border: '1px solid ' + (r.filter === t ? '#4fc3f7' : '#444'),
                          background: r.filter === t ? '#1b3a4a' : '#2a2a2a', color: '#e0e0e0', cursor: isRecording ? 'not-allowed' : 'pointer',
                          opacity: isRecording && !r.active ? 0.5 : 1 }">
                <div style="font-size: 16px;">{{ TYPE_ICON[t] }}</div>
                <div style="font-size: 11px; margin-top: 2px;">{{ TYPE_NAME[t] }}录制</div>
            </button>
        </div>

        <div style="padding: 4px 10px; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; border-bottom: 1px solid #2c2c2c;">
            <label style="display: flex; gap: 4px; align-items: center; color: #aaa;">
                协议 id
                <input v-model="r.options.protocolFilter" placeholder="* / 101,205-210 / req:101"
                       style="width: 150px; background: #111; color: #eee; border: 1px solid #444; border-radius: 3px; padding: 2px 4px; font-size: 11px;" />
            </label>
            <label style="display: flex; gap: 4px; align-items: center; color: #aaa;">
                <input type="checkbox" v-model="r.options.recordChanges" /> 记录状态变化
            </label>
            <label style="display: flex; gap: 4px; align-items: center; color: #aaa;" title="默认不录截图，只采数据与调用链">
                <input type="checkbox" v-model="r.options.captureShots" /> 记录截图
            </label>
            <label style="display: flex; gap: 4px; align-items: center; color: #aaa;" title="只记录由界面点击触发的调用链；后台定时器/其它功能不记录（默认开启）">
                <input type="checkbox" v-model="r.options.clickOnly" /> 只记点击
            </label>
            <label style="display: flex; gap: 4px; align-items: center; color: #aaa;" title="连 update/lateUpdate 等每帧方法也记录（会明显变重）">
                <input type="checkbox" v-model="r.options.includeHot" /> 含热方法
            </label>
            <label style="display: flex; gap: 4px; align-items: center; color: #aaa; flex: 1; min-width: 140px;" title="只包装包含该子串的工程模块，留空=全部">
                模块过滤
                <input v-model="r.options.moduleFilter" placeholder="如 Game/ 或 subpack/"
                       style="flex: 1; min-width: 90px; background: #111; color: #eee; border: 1px solid #444; border-radius: 3px; padding: 2px 4px; font-size: 11px;" />
            </label>
            <label style="display: flex; gap: 4px; align-items: center; color: #aaa;">
                属性
                <select v-model="r.options.l2Mode" style="background: #111; color: #eee; border: 1px solid #444; border-radius: 3px; padding: 2px; font-size: 11px;">
                    <option value="standard">标准</option>
                    <option value="full">完整</option>
                    <option value="off">关闭</option>
                </select>
            </label>
        </div>

        <div style="padding: 8px 10px; border-bottom: 1px solid #2c2c2c; background: #202020;">
            <div v-if="!isRecording" style="color: #888;">空闲。选择上方类型开始录制；结果落盘在「打开录制目录」里。</div>
            <div v-else>
                <div style="display: flex; align-items: center; gap: 8px;">
                    <span style="width: 8px; height: 8px; border-radius: 50%; background: #f44336; display: inline-block; animation: none;"></span>
                    <span style="color: #ff8a80; font-weight: bold;">{{ r.active && TYPE_NAME[r.active.type] }}录制中 {{ elapsed }}</span>
                    <span v-if="r.active && r.active.type === 'click'" style="color: #ffd180;">持续记录中：在预览里操作，结束后点停止</span>
                    <span v-else-if="armed" style="color: #ffd180;">等待点击…（在预览里点一下）</span>
                    <button @click="stop" style="margin-left: auto; padding: 4px 10px; background: #b71c1c; color: #fff; border: 0; border-radius: 3px; cursor: pointer;">停止录制</button>
                </div>
                <div style="margin-top: 6px; color: #aaa; display: flex; gap: 12px; flex-wrap: wrap;">
                    <span v-if="r.active && r.active.type === 'click'" style="color: #81c784;">函数 {{ r.active.calls || 0 }} · 表查询 {{ r.active.tables || 0 }} · 网络 {{ r.active.netbiz || 0 }}</span>
                    <span v-else style="color: #81c784;">调用链：整场采集</span>
                    <span v-if="r.active && r.active.type !== 'click'">检查点 {{ r.active.checkpoints || 0 }}</span>
                    <span v-if="r.active && r.active.type !== 'click'">网络 {{ r.active.packets || 0 }} 帧</span>
                    <span>体积 {{ r.active ? fmtBytes(r.active.bytes) : '0B' }}</span>
                    <span>堆峰值 {{ heapText }}</span>
                </div>
            </div>
        </div>

        <div style="display: flex; gap: 4px; padding: 6px 10px; align-items: center; border-bottom: 1px solid #2c2c2c;">
            <span style="color: #888;">结果</span>
            <select v-model="r.filter" style="background: #111; color: #eee; border: 1px solid #444; border-radius: 3px; padding: 2px; font-size: 11px;">
                <option value="all">全部类型</option>
                <option value="click">点击</option>
                <option value="timeline">时间</option>
                <option value="network">网络</option>
            </select>
            <button @click="onCompare" :disabled="selectedCount !== 2"
                :style="{ marginLeft: 'auto', padding: '3px 8px', borderRadius: '3px', border: '1px solid #444', cursor: selectedCount === 2 ? 'pointer' : 'not-allowed',
                          background: selectedCount === 2 ? '#1565c0' : '#333', color: '#fff' }">对比 ({{ selectedCount }}/2)</button>
            <button @click="onOpenDir" style="padding: 3px 8px; background: #333; color: #ddd; border: 1px solid #444; border-radius: 3px; cursor: pointer;">打开目录</button>
        </div>

        <div style="flex: 1; overflow-y: auto; padding: 4px 6px 10px 6px;">
            <div v-if="isEmpty" style="color: #666; text-align: center; padding: 24px 8px;">还没有录制结果</div>
            <div v-for="s in filtered" :key="s.id" style="margin-bottom: 6px; border: 1px solid #2f2f2f; border-radius: 4px; background: #222;">
                <div @click="onOpen(s)" style="display: flex; align-items: center; gap: 6px; padding: 6px 8px; cursor: pointer;">
                    <input type="checkbox" :checked="selected(s)" @click="onSelect(s, $event)" style="cursor: pointer;" />
                    <span v-if="s.type === 'click' && s.checkpoints && s.checkpoints.length" @click.stop="toggleExpand(s.id)" style="cursor: pointer; width: 12px; color: #888;">{{ isExpanded(s.id) ? '▾' : '▸' }}</span>
                    <span>{{ TYPE_ICON[s.type] }}</span>
                    <span style="color: #ddd;">{{ TYPE_NAME[s.type] }}</span>
                    <span style="color: #888;">{{ fmtTime(s.createdAt) }}</span>
                    <span style="color: #aaa;">{{ fmtDuration(s.durationMs) }}</span>
                    <span style="color: #81c784; margin-left: auto;">{{ sessionSize(s) }}</span>
                    <span style="color: #9575cd;">堆 {{ sessionHeap(s) }}</span>
                    <span v-if="s.type === 'click' && s.counts" style="color: #888;">{{ s.counts.calls || 0 }} 函数 · {{ s.counts.tables || 0 }} 表 · {{ s.counts.netbiz || 0 }} 网络</span>
                    <span v-if="s.status !== 'done'" style="color: #ffb74d;">{{ s.status }}</span>
                    <button @click="askDelete(s, null, $event)" style="background: transparent; border: 0; color: #ef9a9a; cursor: pointer;">🗑</button>
                </div>
                <div v-if="s.type === 'click' && isExpanded(s.id)" style="border-top: 1px solid #2f2f2f;">
                    <div v-for="c in (s.checkpoints || [])" :key="c.id" @click="onOpenCheckpoint(s, c, $event)"
                         style="display: flex; align-items: center; gap: 6px; padding: 4px 8px 4px 34px; cursor: pointer; color: #bbb; border-bottom: 1px dashed #2a2a2a;">
                        <input type="checkbox" :checked="selected({ id: s.id, cpId: c.id })" @click="onSelect({ id: s.id, cpId: c.id }, $event)" />
                        <span>#{{ c.index }}</span>
                        <span style="color: #888;">{{ fmtTime(c.createdAt) }}</span>
                        <span>{{ fmtDuration(c.chainMs) }}</span>
                        <span style="color: #81c784;">{{ fmtBytes(c.sizeGzBytes || c.sizeRawBytes) }}</span>
                        <span style="color: #ffb74d;">快照 {{ c.snapshotCostMs ? c.snapshotCostMs.before : 0 }}ms/{{ cpCoverage(c) }}</span>
                        <span v-if="c.settleReason !== 'quiet'" style="color: #ff8a65;">{{ c.settleReason }}</span>
                        <button @click="askDelete(s, c, $event)" style="margin-left: auto; background: transparent; border: 0; color: #ef9a9a; cursor: pointer;">🗑</button>
                    </div>
                    <div v-if="!s.checkpoints || s.checkpoints.length === 0" style="padding: 4px 34px; color: #666;">暂无检查点</div>
                </div>
            </div>
        </div>

        <div style="padding: 6px 10px; border-top: 1px solid #2c2c2c; color: #777; display: flex; gap: 10px; flex-wrap: wrap;">
            <span>共 {{ (r.sessions || []).length }} 条</span>
            <span>占用 {{ fmtBytes(totalBytes) }}</span>
            <span style="flex: 1;"></span>
            <span @click="askClear" style="cursor: pointer; color: #ef9a9a;">清空本类型</span>
        </div>

        <div v-if="r.toast" @click="clearToast"
             :style="{ position: 'absolute', left: '12px', right: '12px', bottom: '44px', padding: '8px 10px', borderRadius: '4px',
                       background: r.toast.kind === 'err' ? '#b71c1c' : (r.toast.kind === 'warn' ? '#e65100' : '#1b5e20'),
                       color: '#fff', cursor: 'pointer', zIndex: 30 }">{{ r.toast.text }}</div>

        <div v-if="r.modal" style="position: fixed; inset: 0; background: rgba(0,0,0,0.65); z-index: 20000; display: flex; align-items: center; justify-content: center;">
            <div style="width: 380px; background: #252525; border: 1px solid #444; border-radius: 6px; padding: 16px; color: #eee;">
                <div v-if="r.modal.kind === 'takeover'">
                    <div style="font-weight: bold; margin-bottom: 8px;">VSCode 正在占用预览的调试通道（CDP）</div>
                    <div style="color: #bbb; line-height: 1.6;">继续录制需要先断开 VSCode 的调试连接（当前 {{ r.modal.clients || 1 }} 个客户端）；录制结束后请在 VSCode 里重新 F5 attach。</div>
                    <div style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px;">
                        <button @click="closeModal" style="padding: 5px 14px; background: #333; color: #ddd; border: 1px solid #555; border-radius: 3px; cursor: pointer;">取消</button>
                        <button @click="confirmTakeover" style="padding: 5px 14px; background: #c62828; color: #fff; border: 1px solid #c62828; border-radius: 3px; cursor: pointer;">断开并继续</button>
                    </div>
                </div>
                <div v-else-if="r.modal.kind === 'delete'">
                    <div style="font-weight: bold; margin-bottom: 8px;">删除录制结果</div>
                    <div style="color: #bbb;">确定删除「{{ r.modal.label }}」？磁盘上的文件会一起删掉。</div>
                    <div style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px;">
                        <button @click="r.modal = null" style="padding: 5px 14px; background: #333; color: #ddd; border: 1px solid #555; border-radius: 3px; cursor: pointer;">取消</button>
                        <button @click="confirmDelete" style="padding: 5px 14px; background: #c62828; color: #fff; border: 0; border-radius: 3px; cursor: pointer;">删除</button>
                    </div>
                </div>
                <div v-else-if="r.modal.kind === 'clear'">
                    <div style="font-weight: bold; margin-bottom: 8px;">清空录制结果</div>
                    <div style="color: #bbb;">确定清空「{{ r.modal.type === 'all' ? '全部类型' : TYPE_NAME[r.modal.type] }}」的所有录制？该操作不可撤销。</div>
                    <div style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px;">
                        <button @click="r.modal = null" style="padding: 5px 14px; background: #333; color: #ddd; border: 1px solid #555; border-radius: 3px; cursor: pointer;">取消</button>
                        <button @click="confirmClear" style="padding: 5px 14px; background: #c62828; color: #fff; border: 0; border-radius: 3px; cursor: pointer;">清空</button>
                    </div>
                </div>
            </div>
        </div>

        <recording-detail v-if="r.detail" :data="r.detail" @close="onCloseDetail"></recording-detail>
        <recording-compare v-if="r.compare" :data="r.compare" @close="onCloseCompare"></recording-compare>
    </div>
    `,
};
