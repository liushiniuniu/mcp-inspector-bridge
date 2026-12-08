#!/usr/bin/env node
/**
 * cdp-doctor —— 3 秒内判定「VSCode 点调试能不能连上」，连不上就说清是哪一环。
 *
 * 检查链：
 *   编辑器 CDP(9222)  →  CDP 代理(9223)  →  可见 target(游戏画面)  →  预览页(7457)
 *
 * 用法：
 *   npm run bridge:doctor
 *   CDP_SOURCE_PORT=9222 CDP_BRIDGE_PORT=9223 node scripts/cdp-doctor.js
 * ------------------------------------------------------------------
 */
'use strict';

const http = require('http');
const { execFileSync } = require('child_process');

const EDITOR_PORT = Number(process.env.CDP_SOURCE_PORT || 9222);
const BRIDGE_PORT = Number(process.env.CDP_BRIDGE_PORT || 9223);
const PREVIEW_PORT = Number(process.env.PREVIEW_PORT || 7457);
const SERVICE_LABEL = 'com.projects.giv.cdp-bridge';

function get(port, path, timeout = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, timeout }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch (e) { /* 非 JSON 也算可达 */ }
        resolve({ status: res.statusCode, body, json: parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function run(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (e) {
    return '';
  }
}

function listening(port) {
  const out = run('lsof', ['-nP', '-iTCP:' + port, '-sTCP:LISTEN']);
  return out.split('\n').slice(1).filter(Boolean);
}

function establishedOn(port) {
  const out = run('lsof', ['-nP', '-iTCP:' + port]);
  return out.split('\n').filter((l) => l.includes('ESTABLISHED')).length;
}

(async () => {
  const out = [];
  const ok = (m) => out.push('  ✅ ' + m);
  const bad = (m) => out.push('  ❌ ' + m);
  const warn = (m) => out.push('  ⚠️  ' + m);

  console.log('=== CDP 链路体检 ===\n');

  // ---------------------------------------------------------------- 1. 编辑器 CDP
  let editorTargets = [];
  let editorVersion = '';
  let editorOk = false;
  try {
    const v = await get(EDITOR_PORT, '/json/version');
    editorVersion = (v.json && v.json.Browser) || '';
    const l = await get(EDITOR_PORT, '/json/list');
    editorTargets = Array.isArray(l.json) ? l.json : [];
    editorOk = true;
    ok('编辑器 CDP ' + EDITOR_PORT + ' 可达' + (editorVersion ? '（' + editorVersion + '）' : '') + '，target ' + editorTargets.length + ' 个');
  } catch (e) {
    bad('编辑器 CDP ' + EDITOR_PORT + ' 不可达（' + e.message + '）');
    out.push('     → 这是「连不上 / 等很久」的头号原因：代理没有任何 target 可暴露，js-debug 只能挂起等超时。');
    out.push('     → 完全退出 Cocos Creator（⌘Q）后重启，且启动参数要带 --remote-debugging-port：');
    out.push('       /Applications/Cocos/Creator/2.4.15/CocosCreator.app/Contents/MacOS/CocosCreator \\');
    out.push('         --path "/Users/jltech/Documents/_projects/ProjectSlgIV/ProjectSlgIV" \\');
    out.push('         --remote-debugging-port=' + EDITOR_PORT + ' --inspect=5858');
    out.push('     → 也去 Dashboard 的「启动选项」里把这两个参数持久化，避免每次手敲。');
    out.push('     → 若进程参数里确实带了该端口却仍不在听：多半是启动那一刻 9222 被占用');
    out.push('       （上一个编辑器实例没退干净 / 别的进程占着），Chromium 会静默失败且不重试。');
    out.push('       修法：⌘Q 退出编辑器 → 确认 lsof -nP -iTCP:' + EDITOR_PORT + ' 为空 → 再启动。');
  }

  // ---------------------------------------------------------------- 2. 游戏画面 target
  let gameTarget = null;
  if (editorOk) {
    gameTarget = editorTargets.find((t) => String(t.url || '').includes(':' + PREVIEW_PORT)) || null;
    if (gameTarget) {
      ok('找到游戏画面 target：' + gameTarget.type + ' | ' + gameTarget.url.slice(0, 60));
      if (gameTarget.type !== 'page') {
        out.push('     （type=' + gameTarget.type + ' 由代理改写成 page 后 js-debug 才能 attach，正常）');
      }
    } else {
      warn('编辑器里没有指向 127.0.0.1:' + PREVIEW_PORT + ' 的 target：预览面板还没打开游戏画面？');
      out.push('     → 打开「⚔︎ 预览面板」并等游戏画面加载完，再点调试。');
    }
  }

  // ---------------------------------------------------------------- 3. 代理
  let bridgeOk = false;
  let bridgeJson = null;
  try {
    const v = await get(BRIDGE_PORT, '/json/version');
    bridgeJson = v.json;
    const l = await get(BRIDGE_PORT, '/json/list');
    const visible = Array.isArray(l.json) ? l.json : [];
    bridgeOk = true;
    ok('代理 ' + BRIDGE_PORT + ' 可达，对外暴露 target ' + visible.length + ' 个' +
      (bridgeJson && bridgeJson['bridge.editorReachable'] === false ? '（编辑器侧仍不可达）' : ''));
  } catch (e) {
    bad('代理 ' + BRIDGE_PORT + ' 不可达（' + e.message + '）');
    out.push('     → 常驻服务没装/没跑：cd packages/mcp-inspector-bridge && npm run bridge:install');
  }

  const bridgeBound = listening(BRIDGE_PORT).length > 0;
  const editorBound = listening(EDITOR_PORT).length > 0;
  if (bridgeOk && !bridgeBound) warn('代理端口没有监听者（异常）');
  if (editorOk && !editorBound) warn('编辑器端口没有监听者（异常）');

  // ---------------------------------------------------------------- 4. 常驻服务
  const svc = run('launchctl', ['list']).split('\n').filter((l) => l.includes(SERVICE_LABEL));
  if (svc.length) {
    ok('launchd 常驻服务已加载：' + svc[0].trim());
  } else {
    warn('未安装 launchd 常驻服务（' + SERVICE_LABEL + '）—— 每次 F5 都得靠任务拉起，容易卡就绪/弹「仍要调试」');
    out.push('     → 一次装好：cd packages/mcp-inspector-bridge && npm run bridge:install');
  }

  // ---------------------------------------------------------------- 5. 预览页 & 客户端
  try {
    await get(PREVIEW_PORT, '/', 1500);
    ok('预览服务 ' + PREVIEW_PORT + ' 有响应');
  } catch (e) {
    warn('预览服务 ' + PREVIEW_PORT + ' 无响应（编辑器没起预览/端口不同）');
  }
  const clients = establishedOn(BRIDGE_PORT);
  if (clients >= 2) out.push('  ℹ️  ' + BRIDGE_PORT + ' 上有 ' + clients + ' 条 ESTABLISHED（调试客户端约 ' + Math.floor(clients / 2) + ' 个）');
  else if (bridgeOk) out.push('  ℹ️  当前没有 VSCode 调试客户端连着代理（正常，点了 F5 才连）');

  // ---------------------------------------------------------------- 结论
  console.log(out.join('\n'));

  console.log('\n=== 结论 ===');
  if (!editorOk) {
    console.log('❌ 现在一定连不上：编辑器没有开 ' + EDITOR_PORT + '。按上面的命令/启动选项重启编辑器后再试。');
    process.exitCode = 1;
  } else if (!bridgeOk) {
    console.log('❌ 现在一定连不上：代理没跑。执行 npm run bridge:install。');
    process.exitCode = 1;
  } else if (!gameTarget) {
    console.log('⚠️  链路通了但没目标：打开预览面板让游戏画面加载后再 F5。');
  } else {
    console.log('✅ 链路就绪：现在点「Cocos 插件 · 游戏画面 7457」应在 1 秒内 attach 成功。');
  }
})();
