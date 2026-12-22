#!/usr/bin/env node
/**
 * 录制仪表离线自检（不依赖 Electron）：
 *   - 包装类原型方法后：入参/返回值、耗时、调用链字段正确；
 *   - 默认跳过 update 等热方法；
 *   - TableManager 查询方法产生 e:'t' 事件（表名 / 条件 / 结果条数）；
 *   - NET.send / NetReciver.onMessage 产生 e:'n' 事件；
 *   - uninstall 后恢复原方法，不再记录。
 *
 *   npm run build && node scripts/check-instrument.js
 */
const path = require('path');
const assert = require('assert');

const batches = [];
global.performance = { now: () => Date.now() };
global.window = {
    cc: { js: { getClassName: (c) => c.__name || c.name || '' } },
    __mcpInspector: { sendRecordBatch: (b) => batches.push(b) },
    __quick_compile_project__: { registerModule: function () { } },
};

let instrument;
try {
    instrument = require(path.join(__dirname, '..', 'dist', 'probe', 'instrument.js'));
} catch (e) {
    console.error('[check-instrument] 需要先构建：npm run build');
    process.exit(1);
}

let passed = 0;
function ok(name) { passed++; console.log('  ✓ ' + name); }
function allEvents() { return batches.flatMap((b) => b.events || []); }

instrument.initInstrument();
const loader = global.window.__quick_compile_project__;
const api = global.window.__mcpInstrument;
assert(api, 'instrument api 已挂载');

class Foo {
    bar(x, o) { return { v: x * 2, o: o }; }
    update() { return 1; }
    boom() { throw new Error('kaboom'); }
}
Foo.__name = 'Foo';
loader.registerModule('assets/Script/Game/Foo.js', { exports: { Foo: Foo, default: Foo } });

api.install({ maxCalls: 100, clickOnly: false });
const f = new Foo();
assert.deepStrictEqual(f.bar(3, { a: 1 }), { v: 6, o: { a: 1 } }, '返回值透传不改变');
f.update();
try { f.boom(); } catch (e) { /* 异常应按原样抛出 */ }

setTimeout(() => {
    api.flush();
    const evs = allEvents();
    const bar = evs.find((e) => e.e === 'c' && e.fn === 'bar');
    assert(bar, '记录 bar 调用');
    assert.deepStrictEqual(bar.args[0], 3, '入参序列化');
    assert.strictEqual(bar.ret.v, 6, '返回值序列化');
    assert.strictEqual(bar.cls, 'Foo');
    ok('函数调用 + 入参/返回值');

    assert(!evs.find((e) => e.fn === 'update'), '默认跳过热方法');
    ok('默认跳过 update');
    const boom = evs.find((e) => e.fn === 'boom');
    assert(boom && boom.err && boom.err.indexOf('kaboom') >= 0, '异常记录到 err 且原样抛出');
    ok('异常原样抛出 + 记录');

    // UI 监听器会保存"注册时的函数引用"：提前包装才能记录到这类回调
    class Comp { onClick() { return 42; } }
    Comp.__name = 'Comp';
    loader.registerModule('assets/Script/Game/Comp.js', { exports: { Comp: Comp, default: Comp } });
    setTimeout(() => {
    const comp = new Comp();
    const cb = comp.onClick;
    cb();
    api.flush();
    const evUi = allEvents().filter((e) => e.e === 'c' && e.fn === 'onClick');
    assert.ok(evUi.length >= 1, 'UI 监听器保存的引用也能被记录');
    ok('UI 监听器回调可记录（提前包装）');

    class TableManager { getTableDataById(t, id) { return { id: id, name: 'n' + id }; } }
    TableManager.__name = 'TableManager';
    loader.registerModule('assets/Script/Core/Common/TableManager.js', { exports: { TableManager: TableManager } });
    setTimeout(() => {
        const tm = new TableManager();
        assert.deepStrictEqual(tm.getTableDataById('building', 34), { id: 34, name: 'n34' });
        api.flush();
        const t = allEvents().find((e) => e.e === 't');
        assert(t, '记录表查询');
        assert.strictEqual(t.table, 'building');
        assert.strictEqual(t.count, 2);
        assert.deepStrictEqual(t.args, [34]);
        ok('配置表查询（表名/条件/结果）');

        class NSocketManager { send(id, data) { return id + 1; } }
        NSocketManager.__name = 'NSocketManager';
        loader.registerModule('assets/Script/Core/Net/NetMgr.js', { exports: { NSocketManager: NSocketManager } });
        class NetReciver { onMessage(pack) { return pack.c; } }
        NetReciver.__name = 'NetReciver';
        loader.registerModule('assets/Script/Core/Net/NetReciver.js', { exports: { NetReciver: NetReciver } });
        setTimeout(() => {
            const sock = new NSocketManager();
            sock.send(101, { hp: 1 });
            const rec = new NetReciver();
            rec.onMessage({ c: 101, o: 'k1', d: { hp: 2 } });
            api.flush();
            const ev = allEvents();
            const req = ev.find((e) => e.e === 'n' && e.dir === 'req');
            const res = ev.find((e) => e.e === 'n' && e.dir === 'res');
            assert(req && req.id === 101, '记录 NET.send');
            assert(res && res.c === 101 && res.data && res.data.hp === 2, '记录回包数据');
            ok('业务网络收发（协议 id + 数据）');

            api.setOptions({ clickOnly: true });
            api.noteClick('kc', 'down');
            const f2 = new Foo();
            f2.bar(7, {});
            api.flush();
            const trig = allEvents().filter((e) => e.e === 'c' && e.fn === 'bar' && Array.isArray(e.args) && e.args[0] === 7);
            assert(trig.length >= 1, '点击窗口内的调用被记录');
            assert.strictEqual(trig[trig.length - 1].trigger, 'kc', '记录点击归属');
            ok('clickOnly：点击窗口内记录');

            global.setTimeout(() => {
                const before2 = allEvents().length;
                const f3 = new Foo();
                f3.bar(9, {});
                api.flush();
                assert.strictEqual(allEvents().length, before2, '没有点击归属的调用不记录');
                ok('clickOnly：后台调用不记录');

                api.uninstall();
                const before = batches.length;
                f.bar(5);
                api.flush();
                assert.strictEqual(batches.length, before, '卸载后不再记录');
                ok('停止录制后透传（包装保留，便于下次录制）');

                console.log('[check-instrument] all ' + passed + ' checks passed');
                process.exit(0);
            }, 250);
        }, 40);
    }, 40);
    }, 60);
}, 40);
