function fmtBytes(n: number): string {
    if (!n || n < 0) return '0B';
    if (n < 1024) return n + 'B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + 'KB';
    return (n / 1024 / 1024).toFixed(1) + 'MB';
}

const KIND_LABEL: any = { click: '点击检查点', network: '网络录制', timeline: '时间录制' };

function fmtMs(us: number): string {
    if (!us) return '—';
    if (us < 1000) return us + 'µs';
    return (us / 1000).toFixed(1) + 'ms';
}

export const RecordingCompare = {
    props: {
        data: { type: Object, required: true },
    },
    emits: ['close'],
    setup(props: any) {
        function fnColor(row: any): string {
            if (row.aUs === null) return '#81c784';
            if (row.bUs === null) return '#ef5350';
            return (row.deltaUs || 0) > 0 ? '#ffb74d' : '#4fc3f7';
        }
        function fnLabel(row: any): string {
            if (row.aUs === null) return '仅 B ' + fmtMs(row.bUs);
            if (row.bUs === null) return '仅 A ' + fmtMs(row.aUs);
            const d = (row.deltaUs || 0) / 1000;
            return (d >= 0 ? '+' : '') + d.toFixed(1) + 'ms';
        }
        function pktLabel(p: any): string {
            return '#' + (p.c === -1 || p.c === undefined ? '?' : p.c);
        }
        return { fmtBytes, fmtMs, fnColor, fnLabel, pktLabel, KIND_LABEL };
    },
    template: `
    <div style="position: fixed; inset: 0; z-index: 21500; background: rgba(0,0,0,0.85); display: flex; align-items: center; justify-content: center;">
        <div style="width: min(1100px, 94vw); height: min(760px, 92vh); background: #1b1b1b; border: 1px solid #3a3a3a; border-radius: 8px; display: flex; flex-direction: column; color: #eee; overflow: hidden;">
            <div style="display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-bottom: 1px solid #2f2f2f; background: #222;">
                <div style="font-weight: bold;">对比 · {{ KIND_LABEL[data.kind] || '' }}</div>
                <div style="color: #999; font-size: 12px;">{{ data.a && data.a.session ? data.a.session.id : (data.a ? data.a.id : 'A') }} ↔ {{ data.b && data.b.session ? data.b.session.id : (data.b ? data.b.id : 'B') }}</div>
                <button @click="$emit('close')" style="margin-left: auto; background: #333; color: #ddd; border: 1px solid #555; border-radius: 3px; padding: 4px 12px; cursor: pointer;">关闭</button>
            </div>
            <div style="flex: 1; overflow: auto; padding: 12px 14px;">

                <div v-if="data.kind === 'click'">
                    <div style="display: flex; gap: 20px; color: #bbb; font-size: 12px; margin-bottom: 10px;">
                        <span>A：{{ data.a.checkpoint ? ('#' + data.a.checkpoint.index + ' · ' + (data.a.checkpoint.chainMs/1000).toFixed(2) + 's') : '—' }}</span>
                        <span>B：{{ data.b.checkpoint ? ('#' + data.b.checkpoint.index + ' · ' + (data.b.checkpoint.chainMs/1000).toFixed(2) + 's') : '—' }}</span>
                        <span v-if="data.states">状态变化：A {{ data.states.a ? data.states.a.changed : '—' }} / B {{ data.states.b ? data.states.b.changed : '—' }}</span>
                    </div>
                    <div style="font-size: 11px; font-family: monospace;">
                        <div style="display: flex; color: #888; border-bottom: 1px solid #333; padding: 3px 4px;">
                            <span style="flex: 1;">函数</span><span style="width: 130px; text-align: right;">差值</span>
                        </div>
                        <div v-for="(row, i) in (data.functions || []).slice(0, 300)" :key="i"
                             style="display: flex; padding: 2px 4px; border-bottom: 1px solid #242424;">
                            <span style="flex: 1; color: #ccc; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">{{ row.name }} <span style="color: #555;">{{ row.url }}</span></span>
                            <span :style="{ width: '130px', textAlign: 'right', color: fnColor(row) }">{{ fnLabel(row) }}</span>
                        </div>
                    </div>
                </div>

                <div v-if="data.kind === 'network'">
                    <div style="display: flex; gap: 16px;">
                        <div style="flex: 1;">
                            <div style="color: #ef9a9a; margin-bottom: 6px;">仅 A（{{ (data.packets.aOnly || []).length }}）</div>
                            <div v-for="(p, i) in data.packets.aOnly" :key="i" style="font-size: 11px; color: #bbb;">{{ pktLabel(p) }} × {{ p.count }}</div>
                        </div>
                        <div style="flex: 1;">
                            <div style="color: #a5d6a7; margin-bottom: 6px;">仅 B（{{ (data.packets.bOnly || []).length }}）</div>
                            <div v-for="(p, i) in data.packets.bOnly" :key="i" style="font-size: 11px; color: #bbb;">{{ pktLabel(p) }} × {{ p.count }}</div>
                        </div>
                        <div style="flex: 1.4;">
                            <div style="color: #90caf9; margin-bottom: 6px;">共有（{{ (data.packets.both || []).length }}）</div>
                            <div v-for="(p, i) in data.packets.both" :key="i" style="font-size: 11px; color: #bbb;">
                                {{ pktLabel(p) }} · A {{ p.countA }} / B {{ p.countB }} · 平均时延 A {{ p.latA.toFixed(0) }}ms / B {{ p.latB.toFixed(0) }}ms
                            </div>
                        </div>
                    </div>
                </div>

                <div v-if="data.kind === 'timeline'">
                    <div style="color: #999; font-size: 12px; margin-bottom: 8px;">样本数 A {{ data.metrics.aCount }} / B {{ data.metrics.bCount }}</div>
                    <div v-for="(row, i) in data.metrics.rows" :key="i" style="display: flex; gap: 16px; font-size: 12px; padding: 3px 4px; border-bottom: 1px solid #242424;">
                        <span style="width: 100px; color: #90caf9;">{{ row.key }}</span>
                        <span style="width: 100px; color: #bbb;">A {{ row.a }}</span>
                        <span style="width: 100px; color: #bbb;">B {{ row.b }}</span>
                    </div>
                </div>

                <div v-if="data.error" style="color: #ef5350;">{{ data.error }}</div>
            </div>
        </div>
    </div>
    `,
};
