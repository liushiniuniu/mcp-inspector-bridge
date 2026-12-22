#!/usr/bin/env node
/**
 * 录制功能离线自检：只测纯函数（dist/recorder/diff.js）。
 * 运行前先 `npm run build`（脚本本身也会提示）。
 *
 *   node scripts/check-recorder.js
 */
const path = require('path');
const assert = require('assert');

let diff;
try {
    diff = require(path.join(__dirname, '..', 'dist', 'recorder', 'diff.js'));
} catch (e) {
    console.error('[check-recorder] 需要先构建：npm run build');
    process.exit(1);
}

let passed = 0;
const fails = [];
function test(name, fn) {
    try { fn(); passed++; }
    catch (e) { fails.push({ name, error: e }); }
}

// ---------------------------------------------------------------- 快照差
const before = {
    v: 1, scene: 'S', frame: 1, paused: false, ts: 1,
    nodes: [
        { p: 'S#1', n: 'S', a: 1, x: 0, y: 0, o: 255, comps: [] },
        { p: 'S#1/Btn#2', n: 'Btn', a: 1, x: 10, y: 20, o: 255, comps: [{ k: 'cc.Label', v: { string: 'A' } }] },
        { p: 'S#1/Old#4', n: 'Old', a: 1, x: 0, y: 0, o: 255, comps: [] },
    ],
};
const after = {
    v: 1, scene: 'S', frame: 2, paused: false, ts: 2,
    nodes: [
        { p: 'S#1', n: 'S', a: 1, x: 0, y: 0, o: 255, comps: [] },
        { p: 'S#1/Btn#2', n: 'Btn', a: 0, x: 12, y: 20, o: 200, comps: [{ k: 'cc.Label', v: { string: 'B' } }] },
        { p: 'S#1/New#3', n: 'New', a: 1, x: 5, y: 5, o: 255, comps: [] },
    ],
};

test('diffSnapshots: added/removed/changed', () => {
    const d = diff.diffSnapshots(before, after);
    assert.deepStrictEqual(d.added, ['S#1/New#3']);
    assert.deepStrictEqual(d.removed, ['S#1/Old#4']);
    const keys = d.changed.map((c) => c.k).sort();
    assert.ok(keys.indexOf('x') >= 0, 'x changed');
    assert.ok(keys.indexOf('a') >= 0, 'active changed');
    assert.ok(keys.indexOf('o') >= 0, 'opacity changed');
    assert.ok(keys.indexOf('comp:cc.Label.string') >= 0, 'label string changed');
});

test('diffSnapshots: null 输入标记 truncated', () => {
    const d = diff.diffSnapshots(null, after);
    assert.strictEqual(d.truncated, true);
    assert.strictEqual(d.changed.length, 0);
});

// ---------------------------------------------------------------- profile
const profile = {
    nodes: [
        { id: 1, callFrame: { functionName: 'mainLoop', url: 'http://localhost:7456/engine.js', lineNumber: 0 }, children: [2] },
        { id: 2, callFrame: { functionName: 'onClick', url: 'http://localhost:7456/preview-scripts/x.js', lineNumber: 10 }, children: [3] },
        { id: 3, callFrame: { functionName: 'foo', url: 'http://localhost:7456/preview-scripts/x.js', lineNumber: 20 }, children: [4] },
        { id: 4, callFrame: { functionName: 'cc.bar', url: 'http://localhost:7456/cocos2d-js.js', lineNumber: 0 }, children: [] },
    ],
    startTime: 0,
    endTime: 400,
    samples: [1, 2, 3, 4],
    timeDeltas: [100, 100, 100, 100],
};

test('trimProfile: 只保留区间内采样', () => {
    const t = diff.trimProfile(profile, 100, 300);
    assert.deepStrictEqual(t.samples, [1, 2, 3]);
    assert.strictEqual(t.timeDeltas.length, 3);
    assert.strictEqual(t.timeDeltas[0], 0);
    assert.strictEqual(t.timeDeltas[1] + t.timeDeltas[2], 200);
});

test('buildProfileTree: total/self 与默认根', () => {
    const tree = diff.buildProfileTree(profile);
    assert.strictEqual(tree.totalUs, 400);
    const root = tree.rows.find((r) => r.id === tree.rootId);
    assert.ok(root, 'root exists');
    assert.strictEqual(root.name, 'onClick', '默认根应是最上层游戏函数');
    const leaf = tree.rows.find((r) => r.id === 4);
    assert.strictEqual(leaf.selfUs, 100);
    assert.strictEqual(leaf.totalUs, 100);
    const top = tree.rows.find((r) => r.id === 1);
    assert.strictEqual(top.totalUs, 400);
    assert.strictEqual(top.isGame, false);
});

test('isProjectFrame: 只认工程脚本，不认引擎', () => {
    assert.strictEqual(diff.isProjectFrame('onClick', 'http://localhost:7456/preview-scripts/__qc_bundle__.js'), true);
    assert.strictEqual(diff.isProjectFrame('mainLoop', 'http://localhost:7456/app/engine/bin/cocos2d-js.js'), false);
    assert.strictEqual(diff.isProjectFrame('boot', 'http://localhost:7456/boot.js'), false);
    assert.strictEqual(diff.isProjectFrame('x', 'http://localhost:7456/preview-scripts/__quick_compile__.js'), false);
});

test('buildProjectTree: 丢掉引擎帧、保留项目函数调用链', () => {
    const projProfile = {
        nodes: [
            { id: 1, callFrame: { functionName: 'mainLoop', url: 'http://localhost:7456/app/engine/bin/cocos2d-js.js', lineNumber: 0 }, children: [2] },
            { id: 2, callFrame: { functionName: 'onClick', url: 'http://localhost:7456/preview-scripts/__qc_bundle__.js', lineNumber: 10 }, children: [3] },
            { id: 3, callFrame: { functionName: 'cc.tween', url: 'http://localhost:7456/app/engine/bin/cocos2d-js.js', lineNumber: 0 }, children: [4] },
            { id: 4, callFrame: { functionName: 'foo', url: 'http://localhost:7456/preview-scripts/__qc_bundle__.js', lineNumber: 20 }, children: [] },
        ],
        startTime: 0, endTime: 400, samples: [1, 2, 3, 4], timeDeltas: [100, 100, 100, 100],
    };
    const pt = diff.buildProjectTree(projProfile);
    const onClick = pt.rows.find((r) => r.name === 'onClick');
    const foo = pt.rows.find((r) => r.name === 'foo');
    assert.ok(onClick && foo, '两个项目函数都在');
    assert.ok(!pt.rows.some((r) => /cocos2d|engine\//.test(r.url)), '树里没有引擎帧');
    assert.strictEqual(pt.engineUs, 100, '仅引擎的采样计入 engineUs');
    assert.strictEqual(onClick.totalUs, 300, 'onClick inclusive 含引擎与子项目函数时间');
    assert.strictEqual(onClick.selfUs, 200, '引擎内部时间算在 onClick 自身');
    assert.strictEqual(onClick.entries, 1);
    assert.strictEqual(foo.totalUs, 100);
    assert.strictEqual(foo.entries, 1);
    assert.strictEqual(foo.parentKey, onClick.key, 'foo 挂在 onClick 下');
    assert.strictEqual(pt.totalUs, 300);
});

test('ProfileMerger: 多段合并成整场调用树', () => {
    const t1 = diff.buildProfileTree(profile);
    const t2 = diff.buildProfileTree({ nodes: profile.nodes, startTime: 0, endTime: 100, samples: [1, 2], timeDeltas: [50, 50] });
    const mg = new diff.ProfileMerger();
    mg.add(t1.rows);
    mg.add(t2.rows);
    const out = mg.finish();
    const byName = {};
    out.rows.forEach((r) => { byName[r.name] = r; });
    assert.ok(byName.mainLoop.depth === 0, 'root depth 0');
    assert.strictEqual(byName.mainLoop.totalUs, 500);
    assert.strictEqual(byName.onClick.totalUs, 350);
    assert.strictEqual(byName.foo.totalUs, 200);
    assert.strictEqual(byName['cc.bar'].totalUs, 100);
    assert.strictEqual(byName['cc.bar'].selfUs, 100);
    assert.strictEqual(out.totalUs, 500);
});

test('functionTable: 按 totalUs 排序', () => {
    const tree = diff.buildProfileTree(profile);
    const fn = diff.functionTable(tree.rows);
    assert.ok(fn.length >= 3);
    for (let i = 1; i < fn.length; i++) assert.ok(fn[i - 1].totalUs >= fn[i].totalUs);
});

test('diffFunctionTables: 仅 A / 仅 B / 差值', () => {
    const a = [{ name: 'f1', url: 'u', line: 1, totalUs: 100 }, { name: 'f2', url: 'u', line: 2, totalUs: 50 }];
    const b = [{ name: 'f1', url: 'u', line: 1, totalUs: 130 }, { name: 'f3', url: 'u', line: 3, totalUs: 10 }];
    const d = diff.diffFunctionTables(a, b);
    const f1 = d.find((x) => x.name === 'f1');
    const f2 = d.find((x) => x.name === 'f2');
    const f3 = d.find((x) => x.name === 'f3');
    assert.strictEqual(f1.deltaUs, 30);
    assert.strictEqual(f2.bUs, null);
    assert.strictEqual(f3.aUs, null);
});

// ---------------------------------------------------------------- 网络
test('parsePacket: JSON c/o 与截断兜底', () => {
    assert.deepStrictEqual(diff.parsePacket('{"c":101,"o":"k1"}').c, 101);
    assert.strictEqual(diff.parsePacket('{"c":205,"d":"xxx').c, 205);
    assert.strictEqual(diff.parsePacket('hello'), null);
});

test('matchProtocolFilter: 通配/精确/区间/方向', () => {
    assert.strictEqual(diff.matchProtocolFilter(101, 'req', '*'), true);
    assert.strictEqual(diff.matchProtocolFilter(101, 'req', '101'), true);
    assert.strictEqual(diff.matchProtocolFilter(101, 'req', '102'), false);
    assert.strictEqual(diff.matchProtocolFilter(206, 'res', '205-210'), true);
    assert.strictEqual(diff.matchProtocolFilter(101, 'res', 'req:101'), false);
    assert.strictEqual(diff.matchProtocolFilter(101, 'req', 'req:101'), true);
});

const pk = [
    { t: 1, dir: 'req', c: 101, size: 100, latency: 20 },
    { t: 2, dir: 'res', c: 101, size: 200, latency: 20 },
    { t: 3, dir: 'req', c: 101, size: 100, latency: 10 },
    { t: 4, dir: 'req', c: 205, size: 50 },
];
test('summarizePackets: 按协议聚合', () => {
    const s = diff.summarizePackets(pk);
    const c101 = s.find((x) => x.c === 101);
    assert.strictEqual(c101.count, 3);
    assert.strictEqual(c101.bytes, 400);
    assert.strictEqual(Math.round(c101.avgLatency * 100) / 100, 16.67);
});

test('diffPacketSets: 仅 A / 仅 B / 共有', () => {
    const b = [{ t: 1, dir: 'req', c: 101, size: 1 }, { t: 2, dir: 'req', c: 101, size: 1 }, { t: 3, dir: 'res', c: 300, size: 1 }];
    const d = diff.diffPacketSets(pk, b);
    assert.ok(!d.aOnly.find((x) => x.c === 101));
    assert.ok(d.aOnly.find((x) => x.c === 205));
    assert.ok(d.bOnly.find((x) => x.c === 300));
    const both = d.both.find((x) => x.c === 101);
    assert.strictEqual(both.countA, 3);
    assert.strictEqual(both.countB, 2);
});

// ---------------------------------------------------------------- 汇总
if (fails.length) {
    for (const f of fails) {
        console.error('✗ ' + f.name);
        console.error('  ' + (f.error && f.error.message || f.error));
    }
    console.error(`\n[check-recorder] ${passed} passed, ${fails.length} failed`);
    process.exit(1);
}
console.log(`[check-recorder] all ${passed} checks passed`);
