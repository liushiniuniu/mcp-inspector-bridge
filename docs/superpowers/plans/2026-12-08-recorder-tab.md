# 录制分页（点击 / 时间 / 网络）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 mcp-inspector-bridge 面板新增「录制」分页，支持点击检查点录制、时间录制、网络录制，落盘、体积标注、删除、同类对比。

**Architecture:** 主进程持 CDP (`webContents.debugger`) 做 CPU 采样/网络帧/截图与流式落盘；预览页探针只做只读快照与被动监听；面板 Vue 组件负责交互与展示，数据经 `Editor.Ipc` 往返，点击标记走页面→主进程直连。

**Tech Stack:** Electron 13 / Cocos Creator 2.4.15 扩展、Vue 3（无构建模板）、TypeScript（tsc → dist）、esbuild（probe 打包）、CDP、zlib 流式 gzip。

**Spec:** `docs/superpowers/specs/2026-12-08-recorder-tab-design.md`

## Global Constraints

- 版本 `0.1.7 → 0.2.0`；`npm run build` 必须通过（tsc 无新增错误）。
- 面板 UI 一律 Vue 模板（`src/panel/index.html` 运行时读取），禁止 `document.querySelector` 穿透 Shadow DOM。
- 页面侧只读：被动监听 `{capture:true, passive:true}`，不 patch 引擎/业务原型。
- 大数据不做 `gzipSync`；录制中流式写 `.part`，停止后异步 gzip。
- 录制数据根目录 `app.getPath('documents')/mcp-inspector-recordings/`。
- 所有 TODO 才用红线占位；本计划不产生 TODO。

## Review Focus

- 点击时同步快照已把页面主线程阻塞 10–300ms：预算内必须照常进入 handler，超预算必须降级为局部快照并上报耗时。
- `ipcMain` 在 Cocos 主进程不可用时，点击事件必须仍能经面板转发到达主进程。
- CDP 已被 VSCode 占用时，取消必须不产生任何条目，确认必须真正断开后 attach 成功。
- 预览刷新/面板关闭导致的中断必须落 `aborted` 且 `.part` 可修复。
- Network 域对已建立 WS 的帧捕获率；漏帧时结果需明确标注而不是静默为空。

---

### Task 1: CDP 会话单例

**Files:** Create `src/cdp-session.ts`; Modify `src/cdp-log-listener.ts:190-300`

**Interfaces:**
- Produces: `findPreviewTarget(): any|null`, `ensureAttached(): boolean`, `send(method, params?): Promise<any>`, `on(method, cb): void`, `enableDomain(name, on): Promise<void>`, `isAttached(): boolean`, `detach(): void`, `getTarget(): any`

- [ ] 写 `cdp-session.ts`（attach 幂等、事件多播、域引用计数、detach 清理）
- [ ] `cdp-log-listener` 改用 session（保留注入降级与 detach 处理）
- [ ] `npx tsc --noEmit` 通过

### Task 2: 流式写入与存储

**Files:** Create `src/recorder/writer.ts`, `src/recorder/store.ts`

**Interfaces:**
- `class StreamWriter { constructor(fileBase: string); append(obj: any): void; bytes(): number; finalize(): Promise<string>; abort(): void }`
- `class BinaryWriter { constructor(dir: string); save(name: string, buf: Buffer): string }`
- `ensureRoot(): string`, `readIndex(): RecordingIndex`, `writeIndex(idx)`, `deleteSession(id)`, `deleteCheckpoint(sessionId, cpId)`, `openRoot()`

### Task 3: 纯函数（差分/裁剪/重挂根/协议过滤）+ 离线自检

**Files:** Create `src/recorder/diff.ts`, `scripts/check-recorder.js`

**Interfaces:**
- `diffSnapshots(before, after): {added, removed, changed}`
- `trimProfile(profile, startUs, endUs): {profile, startTime, endTime}`
- `rerootProfile(profile): {rows: Array<{depth,name,url,selfUs,totalUs,samples}>, rootName}`
- `parsePacket(payloadText): {c, o} | null`、`matchProtocolFilter(c, dir, filter): boolean`
- `diffFunctionTables(a, b)`、`diffPacketSequences(a, b)`

### Task 4: 抢占 VSCode 的 CDP

**Files:** Create `src/recorder/takeover.ts`

**Interfaces:** `detachExternalClients(): Promise<{closed:number, via:'control'|'kill'|'none'}>`

### Task 5: 页面探针 `__mcpRecord`

**Files:** Create `src/probe/record.ts`; Modify `src/probe/index.ts`, `src/preload.ts`

**Interfaces:**
- `window.__mcpRecord`: `install(opts)`, `uninstall()`, `snapshot(mode)`, `activity(level)`, `diffSince(kind)`, `readChunk(off,size)`, `state()`
- preload: `ipcRenderer.send('mcp-inspector-bridge:record-event', payload)` + `sendToHost('record-event', payload)`；`record-cmd` → `__mcpRecord.handleCommand`

### Task 6: 主进程录制管理器

**Files:** Create `src/recorder/manager.ts`

**Interfaces:**
- `preflight(type): Promise<{ok}|{needTakeover}|{error}>`
- `start({type, options}): Promise<{sessionId}>`、`stop(reason)`、`cancel()`
- `onPageEvent(payload)`（点击标记 → 检查点流程）
- `list()`, `detail(id, sessionId?)`, `compare(a,b)`, `remove(id, sessionId?)`

### Task 7: 主进程 IPC 接线

**Files:** Modify `src/main.ts`（messages: `recorder-*`；`load()` 里注册 `ipcMain` 直连）

### Task 8: 面板状态与交互

**Files:** Create `src/panel/composables/useRecorder.ts`, `src/panel/components/RecorderPanel.ts`, `RecordingDetail.ts`, `RecordingCompare.ts`; Modify `src/panel/store.ts`

**Interfaces:** `useRecorder(globalState, gameView, activeTab)` → `{status, sessions, options, modal, actions}`

### Task 9: Tab 注册与迁移

**Files:** Modify `src/panel/composables/useTabs.ts`, `src/panel/index.html`, `src/panel/index.ts`

### Task 10: 版本、文档、构建

**Files:** Modify `package.json`, `UPDATE_LOG.md`, `README.md`; Run `npm run build`, `node scripts/check-recorder.js`
