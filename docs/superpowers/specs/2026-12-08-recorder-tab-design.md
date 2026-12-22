# 设计规范：预览面板「录制」分页 —— 操作录制（点击 / 时间 / 网络）

> 状态：待批准（未开始编码）
> 范围：`packages/mcp-inspector-bridge`（本仓库自成一个 git 仓库，分支 `local/custom`）
> 已确认决策：
> 1. 调用链要「完整」，但**不得修改业务运行行为**；需要 CDP 而 CDP 被 VSCode 占用时，弹窗确认（确认=断开 VSCode 抢回 CDP；取消=放弃本次录制）。
> 2. 检查点状态重建 = **只读回看**（不写回运行中的引擎）。
> 3. 网络录制的「变量变化」= **通用采集 + 可选工程适配器**（默认不依赖工程改动）。
> 4. 「执行前」状态 = **点击时同步拍完整快照**（接受点击瞬间的卡顿，换取"真·点击前"状态）。
> 5. 录制结果落盘到 **`~/Documents/mcp-inspector-recordings/`**（用户可发现、跨工程、不进 git）。

> **2026-12-08 五次调整（需求方确认）**
> - 默认只采集"用户点击触发"的调用：无 `trigger` 的根调用整段不记录（表查询/网络同样），后台调用不进入数据；参数区「只记点击」可关闭。
>
> **2026-12-08 四次调整（需求方确认）**
> - 调用链默认只显示"界面点击触发"的链：pointerdown/up 记 clickId + ~150ms 归属窗口，窗口内根调用及后补链继承 trigger；按点击分组展示，后台调用可切换查看。
> - `setTimeout` / `setInterval` 调度时记录调用帧，回调内的项目调用挂回调度者并继承 trigger；同一对象 3s 内的异步回调（tween 等）挂回上一条调用。
> - Cocos `Scheduler` 的 `schedule / scheduleOnce` 同样补链；`unschedule` 做原回调→包装回调映射，取消语义不变。
>
> **2026-12-08 三次调整（需求方确认）**
> - 调用链必须是**连起来的树**：同步调用连父子；`UIManager.OpenUI` 异步打开界面时把该界面的首个根调用挂回 OpenUI；`NET.send` 与 `NetReciver.onMessage` 按协议 id 跨时间补链（请求 → 回包 → 回包处理）。
> - 同一组件/单例 3s 内的异步回调（tween/定时器）挂回该对象上一条调用；同名方法跳过，避免连续点击串链。
> - 过滤/搜索保留祖先链与下游分支，因此可按界面名搜出"从点击入口到网络处理"的完整链。
>
> **2026-12-08 二次调整（需求方确认，覆盖"点击录制"原设计）**
> - 「点击录制」改为**持续操作录制**：开始 → 操作 → 停止；不做点击检查点/截图/CPU 采样。
> - 调用链改为**函数仪表**：包装工程模块的类方法（透明代理），记录调用链与每个方法的入参/返回值/耗时/异常；只含项目代码，引擎帧不参与。
> - 结果详情为三列：调用链（可过滤/搜索/按点击标记过滤）、配置表查询（表名/条件/结果）、网络收发（协议 id + 数据）。
> - 仪表依赖 quick-compiler 模块表（预览环境），发布包不适用；热方法默认跳过；有事件量上限。
>
> **2026-12-08 实现调整（需求方确认）**
> - 调用链**只保留项目代码函数**：引擎帧（cocos2d/boot/engine/渲染循环）全部剔除并折叠，项目函数链上的 self/inclusive/触发次数按采样归属；整栈无项目帧的时间单列「引擎独占」。
：截图不再作为默认产物（`captureShots` 默认关闭），录制重点转为"整场数据 + 调用链"：
> - 三类录制都持续采 CPU，按 5s 分段合并成整场调用树，会话详情可回看；点击检查点另保留各自裁剪后的精确调用树。
> - 时间/网络录制保留每段 top 函数作为「分段调用链」时间轴。
> - 详情页签按数据可用性动态显示；截图页签仅在显式开启时出现。

---

## 1. 目标与非目标

### 1.1 目标

在面板右侧 Tab 栏「渲染诊断」与「Cocos信息」之间新增一个 **「录制」** 分页（icon 🎬），提供三种操作录制：

| 类型 | 触发方式 | 采集内容 |
|---|---|---|
| 🖱 点击录制 | 点击开始后**待触发（armed）**；用户在预览里每次点击生成一个**检查点**，直到手动停止 | 点击坐标/命中节点、调用链、前后快照与截图、期间网络包、异常 |
| ⏱ 时间录制 | 点击即开始，直到手动停止或触顶 | 指标曲线、交互事件、节点/属性变化流、周期关键帧截图、（可选）视频 |
| 🌐 网络录制 | 点击即开始，直到手动停止或触顶；可指定协议 id | WS/HTTP 请求、协议 id、收发时延、payload、与包关联的状态变化、可选适配器解析后的模型字段 |

公共能力：
- 每条录制（会话/检查点）标注**数据体积**与**录制期间 JS 堆增量**；
- 结果落盘到 `~/Documents/mcp-inspector-recordings/`，列表展示、单条/按会话**删除**、打开录制目录；
- **同类型两条结果可对比**（并排 diff；点击录制按检查点对比）；
- 录制全程只读观测，不 patch 引擎/业务原型、不改帧率与时间缩放。唯一例外是已确认的"点击时同步快照"（§6.6），它会让该次点击延后 10~300ms，UI 必须展示实测耗时。

### 1.2 非目标

- 不做输入回放/自动化回归（检查点是"看"，不是"重放点击"）。
- 不写回引擎：不提供"恢复到检查点"的写入能力。
- 不默认录视频：视频仍走现有浮动录屏按钮 📹；时间录制在 P3 提供"同时录屏"可选项。
- 不把录制结果做成 MCP 工具（P4 视需要再加 `list_recordings` 等）。

---

## 2. 现状与约束（已核实）

### 2.1 面板与 Tab

- Tab 清单：`src/panel/composables/useTabs.ts:4-12`，当前 id 为 `0 节点树 / 1 开发者工具 / 4 性能分析 / 5 渲染诊断 / 2 Cocos信息 / 3 扩展 / 6 设置`。
- 内容区按 `activeTab === N` 在 `src/panel/index.html` 里 `v-show` 切换（渲染诊断在 `:1795` 附近）。
- Tab 顺序可拖拽并存入 `localStorage['mcp-inspector-tabs-order']`；`loadTabsOrder()` 对**新增但不在存档里的 id 只会追加到末尾**（`useTabs.ts:14-38`）。→ 新分页必须带一次排序迁移，否则老用户看不到它出现在指定位置。
- 面板整体挂在 Cocos 扩展的 Shadow DOM 里，**`document.querySelector` 穿不透**，新增 UI 一律走 Vue ref / 组件内查询（参考 `docs/superpowers/specs/2026-10-13-node-picker-locate-fix-design.md` 的教训）。
- 右栏默认 400px 且可拖拽（`useLayout.ts:46`），小屏空间有限；详情类界面沿用现有全屏遮罩模式（`index.html:1586` 脚本编辑器）。

### 2.2 面板 ↔ 游戏页 通道

- 面板 → 页面：`webview.send(channel, args)` → `preload.ts` 的 `ipcRenderer.on(...)`（如 `record-command`，`preload.ts:290`）。
- 页面 → 面板：`window.__mcpInspector.*` → `ipcRenderer.sendToHost(...)` → 面板 `ipc-message`（`preload.ts:108-151`，`useGameView.ts:761+`）。
- **页面 → 主进程（新增，低延迟）**：`<webview>` 的 preload 里 `ipcRenderer.send('mcp-inspector-bridge:record-event', payload)` → 主进程 `ipcMain.on(...)`。点击标记必须走这条路（页→面板→主会多一次 Vue 事件处理，约 10-20ms）。若 `ipcMain` 在该宿主不可用，降级为页→面板→主并在结果里标注 `eventLatency: 'panel'`。
- 主进程 → 面板：`Editor.Ipc.sendToPanel('mcp-inspector-bridge', channel, payload)`；主进程 → 页面：`webContents.executeJavaScript(...)`。
- 探针 `src/probe/*` 由 preload 注入页面（`preload.ts:101-152`），已有 crawler（节点树/属性枚举）、picker（命中测试，`picker.ts:143`）、profiler（指标）、render-debugger 等能力可复用。

### 2.3 CDP 现状

- 主进程 `src/cdp-log-listener.ts:190+` 长期 `webContents.debugger.attach('1.3')` + `Runtime.enable` 收日志；attach 失败时降级为 `executeJavaScript` 注入。
- `<webview>` 的 CDP target 类型是 `webview`，VSCode js-debug 通过 `scripts/cdp-webview-bridge.js`（127.0.0.1:9223，现网已在跑）伪装成 `page` 才能 attach。
- 面板内嵌 DevTools 是第二个 CDP 客户端，与 VSCode 冲突，已有「调试让位」（`useDevTools.ts`，`globalState.debugYield`）机制：让位 = 关掉内嵌 DevTools。
- 结论：**同一 webview 同一时刻只能有一个 CDP 客户端**（这是"让位"存在的根本原因）。录制要用 Profiler/Network 域，就必须独占这个通道，因此需要"抢占/让位"处理。

### 2.4 游戏网络与协议 id

- 游戏用 WebSocket 长连接：`assets/Script/Core/Net/Socket.ts`；包体 JSON 字段见 `SocketCore.ts:72-87`：
  - `c` = 协议 id（请求参考 `RequestId`，推送参考 `ResponseId`）
  - `o` = 应答索引、`d` = 回包数据、`p` = 请求数据（`p == 1` 时 `d` 为 gzip+base64）
- 因此"只录指定协议 id"只需解析帧文本里的 `c`，**无需工程改动**。
- 工程已有 `window.jl`（模块导出挂到预览页，见知识库《window.jl 预览导出对象同步》）可作为**可选适配器**拿到 `DATA`/`NetMgr` 等单例，用于解析后的模型字段变化。

### 2.5 构建与验证

- `npm run build` = `tsc` + 两次 esbuild（`package.json`），`dist/` 不入库；面板模板运行时读取 `src/panel/index.html`，改模板**不需要**重新打包，改 TS 需要。
- 版本号 `0.1.7`；`UPDATE_LOG.md` 按现有小节格式记录。
- 仓库已有离线自检脚本先例（`scripts/check-account-login.js`、`check-locate-open.js`），纯逻辑可用 node 直跑。

---

## 3. 方案选型

| 方案 | 做法 | 否决/采纳理由 |
|---|---|---|
| A 纯页面探针 | hook 输入/emit/属性 diff + 快照 | 调用链要 patch `cc.Node.emit` 等引擎原型，违背"不修改业务运行行为"；且只能到事件粒度 |
| B 全量函数插桩 | 给组件/单例方法逐个包一层 | 直接改运行行为、开销大，明确排除 |
| C 纯 CDP Tracing | `Tracing.start` 全量 trace | 数据几十~上百 MB、解析重，且与 VSCode 强冲突；拿不到场景状态 |
| **D 混合（采纳）** | **主进程 CDP 负责 Profiler（调用树）/Network（网络帧）/截图；页面探针只做只读序列化与被动监听；状态差分在主进程算** | 满足"完整调用链 + 零业务侵入"；数据量可控；三类录制共用一套条目模型 |

补充原则（写进实现规范）：
1. 页面侧**只读**：只加 `{capture:true, passive:true}` 的监听，不调 `preventDefault/stopPropagation`，不包引擎/业务原型，异常全部 try/catch。
2. 页面侧开销自适应：活动轮询在帧时超阈值时自动降频（见 §6.5）。
3. 数据**流式落盘**（§7.3），面板只持有元数据；"内存消耗"标注的是数据体积 + 游戏堆增量。

---

## 4. 总体架构

```
┌──────────── 面板（Vue3, Cocos 扩展渲染进程）────────────┐
│ RecorderPanel（Tab7） / RecordingDetail / Compare       │
│ useRecorder：预检、弹窗、状态、列表、删除、对比选择      │
│ globalState.recorder：{status, sessions[], activeId,...}│
└───────▲──────────────────────────────┬─────────────────┘
        │ Editor.Ipc.sendToMain         │ Editor.Ipc.sendToPanel
        │ (recorder-*)                  │ (recorder-state / need-takeover / toast)
┌───────┴──────────────────────────────▼─────────────────┐
│ 主进程 recorder/（新）                                   │
│  manager：录制状态机（会话 → 检查点）+ 采集编排           │
│  writer：流式 append → 停止时异步 gzip                   │
│  store：目录/索引/删除/体积统计                           │
│  takeover：抢占 VSCode 的 CDP（bridge 控制端点 / 兜底）    │
│  cdp-session：webContents.debugger 单例（与日志监听共用）  │
└───────▲──────────────────────────────┬─────────────────┘
        │ Profiler / Network / Page.captureScreenshot
        │ debugger.sendCommand            │ executeJavaScript（只读序列化 / 指标轮询）
┌───────┴──────────────────────────────▼─────────────────┐
│ 预览 webview（游戏页）                                   │
│  __mcpRecord（新）：被动监听 / 同步快照 / 活动签名 / 命中  │
│  __mcpCrawler / __mcpNodePicker / __mcpProfiler（复用）   │
└────────────────────────────────────────────────────────┘
        ▲ ipcRenderer.send（点击标记，直连主进程，低延迟）
```

命令与事件清单（实现时照此命名）：

| 方向 | 名称 | 载荷 |
|---|---|---|
| 面板→主 | `mcp-inspector-bridge:recorder-preflight` | `{type}` → `{ok}` / `{needTakeover, clients}` / `{error}` |
| 面板→主 | `recorder-start` / `recorder-stop` / `recorder-cancel` | `{type, options}` / `{reason}` |
| 面板→主 | `recorder-list` / `recorder-detail` / `recorder-delete` / `recorder-open-dir` | `{id, sessionId?}` |
| 面板→主 | `recorder-takeover-confirm` | `{proceed:boolean}` |
| 主→面板 | `recorder-state` | 全量/增量状态（status、sessions、当前进度、实时体积） |
| 主→面板 | `recorder-need-takeover` / `recorder-toast` / `recorder-close-devtools` | 见 §5 |
| 面板→页 | `wv.send('record-cmd', {action})` | `arm` / `disarm` / `install` / `uninstall` / `ping` |
| **页→主** | `ipcRenderer.send('mcp-inspector-bridge:record-event')` | `{kind:'pointer'|'key', x,y, t, perfNow, targetUuid?, beforeSnapshotCostMs?}` |
| 页→面板 | `record-event`（同一事件的镜像，供 UI 展示） / `record-status` | 同上 / `{armed, installed, version}` |

> 大块数据**不经过面板**：主进程用 `executeJavaScript` 分片拉取（`__mcpRecord.readChunk(offset,size)`）后交给 writer 直接写盘。

---

## 5. CDP 会话与冲突处理

### 5.1 会话管理器

新增 `src/cdp-session.ts`：对"预览 webContent"的 `webContents.debugger` 做单例封装。

- `findTarget()`：复用 `cdp-log-listener` 的匹配规则（URL 含 localhost/127.0.0.1，排除 inspector/chrome-extension/about:blank）。
- `ensureAttached()`：未 attach 则 `attach('1.3')`；已 attach（我们自己持有）直接复用。
- `send(method, params)`、`on(method, cb)`、`refCount`。
- `enableDomain(name)` 引用计数式启用（`Runtime` 一直开；`Profiler`/`Network` 按录制开关）。
- 把 `cdp-log-listener` 重构为使用它（保持现有行为与注入降级路径不变，作为回归项）。

### 5.2 录制前预检（主进程）

按顺序：
1. 找预览 target；找不到 → `{error:'NO_PREVIEW'}`（提示先打开预览）。
2. `debugger.isAttached()` 为真且持有者是我们 → 直接成功（复用日志会话）。
3. 尝试 `attach` + `Runtime.enable` + `Profiler.enable` + `Network.enable`。
4. 失败时判断原因：
   - 内嵌 DevTools 开着（`isDevToolsOpened()`）：主进程发 `recorder-close-devtools` 给面板，由 `useDevTools.detachDevTools()` 关闭（不能只 `removeBrowserView`），随后重试一次；
   - 仍失败且 `http://127.0.0.1:9223/json/version` 可达、`bridge.clients > 0` → 返回 `{needTakeover:true, clients:n}`；
   - 其它失败 → `{error:'ATTACH_FAILED', message}`（例如 VSCode 直连 9222，不经过代理，只能提示用户断开）。

### 5.3 抢占确认（面板弹窗）

面板收到 `needTakeover` 后弹**自绘模态**（沿用脚本编辑器遮罩样式，确认/取消两个按钮）：

> **VSCode 正在占用预览的调试通道（CDP）**
> 继续录制需要先断开 VSCode 的调试连接；录制结束后请在 VSCode 里重新 F5 attach。
> `[取消]` `[断开并继续]`

- **取消** → `recorder-cancel`，不启动录制，状态回到空闲（明确记为"用户取消"，不产生空条目）。
- **确认** → `recorder-takeover-confirm {proceed:true}`。

### 5.4 断开 VSCode 的链路

- 首选：`scripts/cdp-webview-bridge.js` 新增两个路由（同版本里加，向后兼容）：
  - `GET /control/status` → `{clients, sessions, editorReachable}`；
  - `POST /control/detach-clients` → 关闭所有下游客户端 ws 及其上游 session，返回 `{closed:n}`。
- 次选（运行中的桥是老版本、路由 404）：`lsof -ti tcp:9223` 取 PID → `SIGTERM`；桥若由 launchd/VSCode 任务托管会自行重启（`KeepAlive`/`runOn:folderOpen`），300ms 后再探测端口。
- 抢占后轮询 attach，最多 2s；成功即开始录制，失败回 `ATTACH_FAILED` 并提示"请在 VSCode 里停止调试后重试"。
- 录制结束**不自动恢复** VSCode 连接（无法代连），toast 提示一次："录制结束，VSCode 需要重新 F5 attach"。
- 录制期间若收到 `detach` 事件（用户开了 DevTools/VSCode 又来抢）→ 立即结束录制、保存已有数据、状态标 `aborted` 并 toast。

### 5.5 与「调试让位」的关系

- `debugYield` 为真时内嵌 DevTools 已关，VSCode 可能已 attach → 走抢占流程。
- 录制**不修改** `debugYield` 的持久化值；只在本次录制内要求独占。录制结束后用户可在设置里恢复。

---

## 6. 三类录制规格

### 6.1 数据模型：会话（Session）与检查点（Checkpoint）

点击录制是「一次 armed 会话 → 多个检查点」；时间/网络录制是「一次会话 → 无检查点」。

```ts
type RecorderType = 'click' | 'timeline' | 'network';

interface SessionMeta {
  id: string;                 // s-<ts>-<rand>
  type: RecorderType;
  schemaVersion: 1;
  bridgeVersion: string;
  engineVersion?: string;
  previewUrl?: string;
  createdAt: number;          // 墙钟 ms
  durationMs: number;
  status: 'recording' | 'done' | 'aborted' | 'truncated' | 'cancelled';
  sizeRawBytes: number;       // 已写盘原始字节（实时累计）
  sizeGzBytes: number;        // 收尾后回填
  heap: { before?: number; after?: number; peak?: number }; // JSHeapUsedSize
  counts: { checkpoints: number; packets: number; events: number; changes: number; shots: number };
  options: Record<string, any>; // 采样间隔、静默阈值、协议过滤、快照模式…
  note?: string;
  checkpoints?: CheckpointMeta[];  // 仅 click；列表展开用，索引里也存一份摘要
}

interface CheckpointMeta {
  id: string;                 // c-<ts>-<n>
  sessionId: string;
  index: number;
  createdAt: number;
  click: { x: number; y: number; nodeUuid?: string; nodePath?: string };
  chainMs: number;
  settleReason: 'quiet' | 'timeout' | 'manual';
  beforeCoverage: 'full' | 'partial' | 'none'; // 同步快照的覆盖率（超预算降级）
  snapshotCostMs: { before: number; after: number };
  heapDelta?: number;
  sizeRawBytes: number; sizeGzBytes: number;
  counts: { network: number; changes: number; events: number };
  timingAccuracy: 'exact' | 'coarse';
}

interface RecordingIndex { schemaVersion: 1; sessions: SessionMeta[] }
```

**列表/删除/对比的单位**：
- 列表行 = 会话；点击录制行可展开显示检查点。
- 删除会话 = 连同其全部检查点；删除检查点 = 只删该检查点并更新会话体积。
- 对比：点击录制按**检查点**两两对比；时间/网络按**会话**两两对比。

### 6.2 🖱 点击录制（检查点式）

**触发**：点「点击录制」→ 预检 →（必要时抢占）→ 进入 **待触发（armed）**。armed 期间：
- 页面装 `__mcpRecord` 被动监听（`pointerdown/pointerup/click/wheel/keydown`，capture+passive）；
- 主进程**立即开始 CPU 采样**（`Profiler.setSamplingInterval(250)` + `Profiler.start`），armed 期间开销 <1%；
- 主进程每 500ms 抓一帧截图并只保留最近 2 张（"点击前画面"环），同时采样一次堆作为基线。

**每次点击 → 一个检查点**：

1. 页面 `pointerdown` 的 capture 监听器里**同步**执行（§6.6、§6.7）：
   - 记 `{x, y, t=Date.now(), perfNow=performance.now(), targetUuid = __mcpNodePicker.hitTest(clientX, clientY)}`；
   - **同步拍"前"完整快照**（阻塞到拍完），记录 `snapshotCostMs`；
   - `console.debug('[mcp-recorder] mark')` 作为 CDP 时间锚点（§6.5）；
   - 通过 `ipcRenderer.send` 直发主进程（按钮事件同时镜像给面板）。
2. 主进程收到后：
   - 取 armed 环里最近的一帧作为"前画面"；`Profiler` 继续采样；
   - 启动**活动检测**（§6.5）并监听 `Network` 帧；
   - 结束判定：连续 `quietMs`（默认 500ms）L1 活动签名不变 **且** L2 属性签名不变 **且** 无网络帧 → `settled`；硬上限 `maxChainMs`（默认 10s）；用户点「停止」也可立即收尾。
3. 收尾：
   - `Profiler.stop`；抓"后"截图；
   - 页面 `__mcpRecord.snapshot()` 生成"后"完整快照（非点击路径，可在空闲时慢慢拍）；
   - 主进程算前后差异 + 期间网络帧，写入检查点目录。
4. 一个 armed 会话可连续产生多个检查点，直到用户点「停止录制」（或 armed 超时 10 分钟自动解除）。
   若上一次的同步快照还没拍完又来了点击：该点击**排队**并标注 `queued: true`（不丢事件）。

**检查点产物**：前/后截图、前/后快照、状态差异、调用树（裁剪后的 profile）、期间网络帧、点击坐标与命中节点、同步快照耗时、耗时与堆增量。

**"重建执行前后的状态"（只读）**：详情页把 `state-before.json` / `state-after.json` 还原成可浏览的节点树 + 属性面板（复用 NodeTree/NodeInspector 的渲染逻辑，数据源改为快照），支持搜索、展开、跳到差异项；对仍在场景里的节点提供 📌 定位（走现有 `locateAndExpandNode`），已销毁节点标注"快照中已不存在"。

### 6.3 ⏱ 时间录制

- 开始即录制，直到手动停止或触顶（默认 10 分钟 / 500MB）。
- 采集（**由主进程驱动**，面板只展示；`useProfiler` 现有轮询不参与）：
  - **指标**（500ms）：主进程 `executeJavaScript('window.__mcpProfilerTick()')` 取 fps/drawCall/逻辑渲染耗时/内存/节点数；
  - **交互事件**：与点击录制同一套被动监听；
  - **变化流**（L1 150ms / L2 500ms，自适应）：签名变化的节点才序列化细节，形成带时间戳的变更批次（模式见 §6.5）；
  - **网络帧**：CDP Network 全收（可关）；
  - **关键帧截图**：每 2s 一张，最多 60 张（可关）；
  - **可选视频**（P3）：复用现有 `record-command` MediaRecorder，录制条目里记视频文件路径并做时间轴对齐。
- 产物：时间轴（指标曲线 + 事件/变化标记）、变更批次列表、截图序列、可选视频。

### 6.4 🌐 网络录制

- 开始即录制，直到手动停止或触顶（默认 20 万帧 / 500MB）。
- 采集（CDP `Network` 域）：
  - `webSocketCreated` / `webSocketFrameSent` / `webSocketFrameReceived` / `webSocketClosed`；
  - HTTP（`requestWillBeSent` / `responseReceived` / `loadingFailed`）默认只收游戏服务器域，可关。
- 每帧记录：方向、时间戳、opcode、payload（默认截断 32KB，可配）、**解析出的协议 id**（JSON 的 `c`）、应答索引 `o`、帧大小、请求→应答时延（按 `o` 配对）。
- **协议 id 过滤**：输入框支持 `*`、逗号分隔、区间（如 `101,205,301-320`）、`req:`/`res:` 前缀；过滤在**记录时**生效（不占体积），也可在详情页二次过滤。
- **变量变化**：默认开启 L2 属性扫描（§6.5），每个包展示其后 0~200ms 内变化的节点/属性；若检测到工程适配器（§6.7），额外记录解析后的模型字段前后值。
- 产物：包列表（可按时延/协议 id/方向排序）、按协议聚合的统计（次数/平均时延/最大包）、关联变化、可选适配器字段 diff。

### 6.5 活动签名、属性覆盖与结束判定

两级签名（页面侧，只读）：

- **L1 轻签名（150ms）**：遍历场景，累加 `node._id + activeInHierarchy + 子节点数 + x/y(取整) + angle + scaleX/Y + opacity`。覆盖绝大多数表现变化，成本约 1-3ms/千节点。
- **L2 属性签名（500ms）**：对组件的声明属性做哈希。两档：
  - `standard`（默认）：只扫白名单 —— `cc.Label.string` / `cc.RichText.string` / `cc.UIOpacity.opacity` / `cc.Sprite.spriteFrame(uuid)` / `cc.ProgressBar.progress` / `cc.Slider.progress` / `cc.Sprite.color`，外加 `__props__` 里原始类型的字段（string/number/boolean）；
  - `full`：扫全部 `__props__`（含嵌套 ≤2 层），成本约 5-15ms/千组件，帧时 >40ms 时自动退避到 1s 并标注。
- 结束判定：`L1` 连续 `quietMs` 不变 **且** 最近两次 `L2` 相同 **且** 无网络帧。任一不满足就继续录（受 `maxChainMs` 约束）。
- 时间/网络录制的变化流以此为准；`standard` 模式覆盖不到的属性（如自定义组件里的对象字段）在结果里明示"仅 L1 覆盖"。

**时间锚点（用于裁剪 profile）**：
- V8 profile 的 `startTime`/`timeDeltas` 与 `Runtime.consoleAPICalled.timestamp` 同属 `base::TimeTicks`；
- 点击监听器里的 `console.debug('[mcp-recorder] mark')` → 主进程从日志 CDP 事件拿到该行时间戳（秒），换算 µs 后与 `startTime + ΣtimeDeltas` 对齐，得到"点击发生在第几个采样"；
- 裁剪规则：保留 `[点击锚点 - 1 个采样间隔, settledTime]` 的采样；前缀截断误差 ≤ 1 个间隔（250µs）。
- 兜底：拿不到 console 事件时，用 armed 时刻锚点 + 100ms 余量，结果标注 `timingAccuracy: 'coarse'`。

### 6.6 快照与差分

- **点击时同步快照（已确认方案）**：在 `pointerdown` capture 监听器里同步跑 `__mcpRecord.snapshot('full')`，拿到真正的"点击前"状态。
  - 预算：单次 ≤ `snapshotBudgetMs`（默认 150ms）。超预算则本次仍返回已有结果，并自动把本会话后续检查点切到 `partial` 模式（只序列化点击命中节点的祖先链 + 同层可见分支 + 顶层弹窗层），标注 `beforeCoverage` 与 `snapshotCostMs`；
  - 用户可在参数区强制 `full`（会持续卡顿，UI 需显著提示）；
  - 每次点击后把实测耗时推到 UI（"本次点击延后 87ms"）。
- 页面侧 `__mcpRecord.snapshot(mode)`：
  - 节点：`uuid/name/父路径/active/activeInHierarchy/x/y/angle/scale/width/height/anchor/color/opacity/skew/group/prefabUuid`；
  - 组件：类名 + 声明属性（复用 `crawler.ts:173-320` 的 `__props__` + `cc.Class.attr` 可见性过滤），值规则：原始类型直接存、资产取 `_uuid`、节点引用取 uuid、数组/对象深度 ≤2 且按 20 项截断、字符串 ≤256；
  - 场景级：引擎版本、场景名、节点总数、当前帧、`isPaused`、时间。
- 分片拉取：快照先存 `window.__mcpRecord._buf`，主进程用 `readChunk(offset,size)` 以 1MB 分片取回，避免 `executeJavaScript` 单次返回超大字符串。
- 差分在主进程做（纯函数，可离线单测）：`diffSnapshots(before, after)` → `{added[], removed[], changed[{path, key, before, after}]}`。
- 体积上限：单快照 >50MB 或节点 >3 万时降级为"只序列化变化分支 + 头部摘要"，标注 `truncated`。

### 6.7 可选工程适配器（默认关闭）

- 若页面存在 `window.jl`（工程用户脚本）或用户显式注册的 `window.__mcpRecordAdapter`，录制器调用：
  - `adapter.resolvePacket(frame)` → `{c, o, body, modelDiff?}`（把原始帧解析成可读包体）；
  - `adapter.modelFields` → 可读取的对象路径列表（如 `DATA.UserData`），在每个相关包前后各取一次浅 diff（深度 ≤2）。
- 适配器**只读**、必须幂等、异常一律吞掉并计入"适配器错误"计数；未装适配器时相关 UI 显示"未启用适配器"。
- 该能力以工程侧脚本形式提供（`extensions/*.user.js`），不进入 bridge 的强依赖。

---

## 7. 存储、内存标记与删除

### 7.1 目录（`~/Documents/mcp-inspector-recordings/`）

> 用 `app.getPath('documents')` 拼接（macOS 即 `~/Documents`），跨工程共用、不进 git。P4 可在设置里改为"工程 temp/"。

```
~/Documents/mcp-inspector-recordings/
  index.json                              // RecordingIndex，面板启动时读
  s-20261208-143205-8f3/
    session.json                          // SessionMeta
    armed/arm-<ts>.png                    // armed 期间截图环（只留最近 2 张）
    checkpoints/c-...-1/
      meta.json                           // CheckpointMeta
      shot-before.png / shot-after.png
      state-before.json.gz / state-after.json.gz
      diff.json.gz
      profile.cpuprofile.gz               // 已裁剪，可导出到 Chrome DevTools
      network.json.gz / events.json.gz
    timeline/                             // 时间/网络会话
      metrics.json.gz changes.json.gz network.json.gz events.json.gz
      shots/kf-0001.png ...
      video.webm                          // 可选
```

- 索引 `index.json` 原子写（tmp + rename），损坏时扫描各 `session.json` 重建。
- 删除：删目录 + 更新索引；会话删除连带检查点。清空按类型/全部二次确认。

### 7.2 内存消耗标注

| 字段 | 来源 | 说明 |
|---|---|---|
| `sizeRawBytes` / `sizeGzBytes` | writer 实时累计 / 收尾 gzip 后回填 | 列表显示压缩后体积（如 `3.1MB`），详情两者都显示；录制中显示已写字节 |
| `heap.before/after` | `Performance.getMetrics.JSHeapUsedSize` | 会话开始/结束采样；默认不强制 GC（避免卡顿），标注"含噪声" |
| `heap.peak` | 录制中每 2s 采样 | 时间/网络录制展示 |
| 精确模式（可选开关） | `HeapProfiler.collectGarbage` 后采样 | 引入一次 ~50-150ms 卡顿，默认关闭 |
| 面板侧常驻 | 只有 `index.json` 元数据 | 约每条几百字节 |

列表底部："共 N 条 · 已占用 38.2MB / 上限 500MB · 面板常驻 ≈ 12KB"。

### 7.3 流式落盘（不阻塞编辑器主进程）

- 录制中：writer 打开 `.jsonl.part` / `.part` 追加写，**不压缩**；`sizeRawBytes` 即已写字节。
- 停止时：`zlib.createGzip()` 管道异步压缩到最终 `.json.gz`，完成后删 `.part`；**禁止对大数据调用 `gzipSync`**（会卡死主进程，直接违背"不改运行行为"）。
- 崩溃/中止：退化为"保留 .part + 标 aborted"，下次打开可"尝试修复"（直接读 .part）。
- 上限：写入层累计超 `maxSizeBytes`（默认 500MB）→ 停止写并标 `truncated`。

### 7.4 其它保护

- 单条 500MB 或时长触顶 → 停止并标 `truncated`。
- 总占用超 2GB 时提示清理（不自动删）。
- 页面重载/关闭 → 结束当前录制、保存已有数据、标 `aborted`。面板关闭会连带销毁 webview，因此录制期间面板不可关。

---

## 8. 面板 UI

### 8.1 Tab 内（400px 右栏）

```
┌ 🎬 录制 ────────────────────────────────┐
│ [🖱 点击录制] [⏱ 时间录制] [🌐 网络录制]  │
│  说明一行（随类型切换）                    │
│  ▸ 参数：协议 id [101,205-210 ▾]          │
│    [✓] 记录状态变化  [ ] 完整快照模式      │
│    [ ] 截断超长 payload                   │
│                                          │
│ ● 录制中 00:12 · 检查点 3 · 18.4MB · 堆+12MB│
│   [停止录制]  (armed 时：等待点击… Esc 取消)│
│                                          │
│ 结果（当前类型）        [对比] [全部类型 ▾]│
│ ▾ s-1432  点击  3 检查点  14.1MB       🗑 │
│    c-1  14:32:05  2.4s  3.1MB  138ms/快照 │
│    c-2  14:32:09  1.1s  2.0MB  92ms/快照  │
│    c-3  14:32:12  0.8s  1.4MB  96ms/快照  │
│ ▸ s-1430  网络  1240 包  45s  12MB     🗑 │
│ 共 2 条会话 · 26.1MB · 面板常驻 ≈ 1KB      │
│ [打开录制目录] [清空本类型]                │
└──────────────────────────────────────────┘
```

- 三选一互斥：任一录制进行中，其它按钮禁用；同一时刻只允许一个录制会话。
- 会话行点击 → 详情遮罩；点击录制行可展开检查点；勾选两条（会话或检查点）→ 「对比」可用（类型与层级必须一致）。
- 类型切换用右侧下拉或分段控件；默认展示"全部类型"混合列表（按类型分组）。

### 8.2 详情遮罩（全屏 fixed，参考脚本编辑器遮罩）

顶部：`关闭 | 会话/检查点标题 · 时间 · 时长 · 体积 · 堆 |
导出(.cpuprofile / .json)`
页签：**概览 | 调用树 | 状态差异 | 网络 | 截图 | 时间轴**（按类型显示可用页签）

- 调用树：默认从"点击命中链的首个游戏函数"展开（重挂根，见 §10），可切"显示完整引擎栈"；显示总耗时/自身耗时/采样数，支持搜索；
- 状态差异：左"前"右"后"两棵树 + 中间差异列表（新增/删除/改动），点击差异项在两棵树上同时高亮；顶部标注 `beforeCoverage` 与快照耗时；
- 网络：表格（时间、方向、协议 id、大小、时延、payload 预览）＋ 选中帧 JSON 查看；
- 截图：前后并排（"前"来自 armed 截图环，标题注明"点击前最近一帧"）；
- 时间轴（时间录制）：指标曲线 + 事件/变化标记 + 关键帧缩略图。

### 8.3 对比遮罩

- 只允许同类型、同层级（会话 vs 会话，检查点 vs 检查点）两条。
- 点击录制对比：函数表 diff（仅 A / 仅 B / 耗时差）、状态差异 diff、检查点耗时与快照耗时对比。
- 网络录制对比：包序列 LCS 对齐（多/少/改）、同协议平均时延对比、payload 字段级 diff。
- 时间录制对比：指标曲线叠加 + 事件序列对齐。

---

## 9. 模块与改动清单

### 9.1 新增

| 文件 | 职责 |
|---|---|
| `src/cdp-session.ts` | webContents.debugger 单例（attach/复用/域引用计数/事件分发/目标发现） |
| `src/recorder/manager.ts` | 状态机：预检 → 会话 → armed/recording → 检查点 settle → 收尾 |
| `src/recorder/writer.ts` | 流式 append、字节统计、异步 gzip、上限保护、abort 保留 |
| `src/recorder/store.ts` | 目录/索引（原子写、损坏重建）/删除/体积统计/打开目录 |
| `src/recorder/diff.ts` | `diffSnapshots`、profile 裁剪与重挂根、协议解析与过滤（纯函数，可单测） |
| `src/recorder/takeover.ts` | bridge 控制端点调用 + 进程兜底 + 重试 |
| `src/probe/record.ts` | `window.__mcpRecord`：被动监听、同步快照、activity、readChunk、命中测试 |
| `src/panel/composables/useRecorder.ts` | 面板侧编排、弹窗、状态订阅、列表/删除/对比选择 |
| `src/panel/components/RecorderPanel.ts` | Tab 内界面 |
| `src/panel/components/RecordingDetail.ts` | 详情遮罩 |
| `src/panel/components/RecordingCompare.ts` | 对比遮罩 |
| `scripts/check-recorder.js` | 离线自检：裁剪/重挂根/差分/过滤/存储（node 直跑，带 fixture） |
| `docs/superpowers/specs/2026-12-08-recorder-tab-design.md` | 本文档 |

### 9.2 修改

| 文件 | 改动 |
|---|---|
| `src/panel/composables/useTabs.ts` | 新增 `{id:7, name:'录制', icon:'🎬'}`，插在 5 与 2 之间；排序存档换 key 并做一次"缺 7 时插到 5 后面"的迁移 |
| `src/panel/index.html` | 新增 `activeTab === 7` 内容块；注册三个组件；Tab 图标/文案 |
| `src/panel/index.ts` | 引入 `useRecorder`，注册组件、挂载初始化、卸载清理 |
| `src/panel/store.ts` | 新增 `recorder` 状态切片（status/sessions/compare/options/modal） |
| `src/panel/composables/useGameView.ts` | `ipc-message` 增加 `record-event` / `record-status` 分支（镜像展示用） |
| `src/preload.ts` | `__mcpInspector` 增加 `sendRecordEvent/sendRecordStatus`；新增 `ipcRenderer.send('...:record-event')` 直连主进程；`ipcRenderer.on('record-cmd')` 转 `window.__mcpRecord` |
| `src/probe/index.ts` | `initRecord()`（幂等；默认待命，armed 时才装监听） |
| `src/main.ts` | 注册 `recorder-*` IPC 与 `ipcMain.on('...:record-event')`；录制/删除/打开目录；接管确认回执 |
| `src/cdp-log-listener.ts` | 改为复用 `cdp-session`（行为不变，回归项） |
| `scripts/cdp-webview-bridge.js` | 新增 `/control/status`、`/control/detach-clients`；`/json/version` 增加 `bridge.clients` |
| `package.json` | 版本 `0.1.7 → 0.2.0`；新增 `check:recorder` 脚本 |
| `UPDATE_LOG.md` | 新小节（按现有格式：问题/方案/验证） |
| `README.md` | 录制分页的使用说明与限制 |

---

## 10. 调用树呈现（重挂根）

1. 裁剪：保留 `[点击锚点, settled]` 的采样（§6.5）。
2. 找根：从"点击锚点后第一个采样"的栈自顶向下走，跳过引擎事件分发/主循环帧，取**第一个游戏代码帧**（URL 命中 `preview-scripts/` 或文件名在工程脚本集合内；兜底：名字不以 `cc.`/`_` 开头且 url 非空）作为默认根；它之上的引擎帧收进"上下文"。
3. 重建树：以默认根为根聚合样本（自身耗时 = 采样数 × 间隔），保留其上 3 层上下文供"显示完整引擎栈"时展开。
4. 提供：搜索函数名、按"仅游戏代码 / 含引擎"过滤、导出 `.cpuprofile`。
5. 验收口径：人工抽 3 个点击场景，树根应为该点击实际进入的第一个业务函数（如按钮回调/控制器方法）；重挂根算法用 fixture 单测覆盖。

---

## 11. 性能预算与降级

| 阶段 | 预算 | 降级 |
|---|---|---|
| armed（等点击） | 采样 <1% CPU；截图环每 500ms 一次（约 10-20ms） | armed 超时 10 分钟自动解除；可关截图环 |
| 点击同步快照 | ≤150ms/次（实测值上报） | 超预算 → 本会话后续 `partial`；可手动强制 `full` |
| 点击窗口（≤10s） | 采样 250µs + L1 150ms + L2 500ms | 帧时 >40ms → L1 降 500ms、L2 降 1s 并标注 |
| 时间录制 | 指标 500ms + L1 150ms + L2 500ms + 截图 2s | 关 L2 / 关截图 / 触顶停止 |
| 网络录制 | 帧解析（JSON.parse/帧）+ L2 500ms | 关状态关联；payload 截断；只收指定协议 |
| 快照 | 后快照 <300ms、单快照 <50MB | 超阈值转"变化分支 + 摘要"并标 `truncated` |
| 落盘 | 流式写 + 停止时异步 gzip | 超 200MB 单文件停止写并标 `truncated` |

---

## 12. 验收用例

| # | 用例 | 期望 |
|---|---|---|
| 1 | 新 Tab 位置 | 首次安装出现在「渲染诊断」与「Cocos信息」之间；老用户排序存档不被甩到末尾；可拖拽、可持久化 |
| 2 | 预检：无预览 | 点录制即提示"请先打开预览"，不产生条目 |
| 3 | 预检：DevTools 打开 | 自动关闭内嵌 DevTools 后继续（toast 说明），不弹抢占窗 |
| 4 | 预检：VSCode 占用 | 弹确认窗；取消 → 无录制、无条目；确认 → VSCode 会话断开、录制开始；录制结束 toast 提示需重新 F5 |
| 5 | 点击录制 | armed 提示正确；每次点击产生 1 个检查点；连锁结束自动收尾（L1+L2 静默 500ms）；连续快速点击排队不丢 |
| 6 | 调用链 | 默认根为该点击实际进入的首个业务函数；≥90% 链内函数可在树中找到（人工抽 3 例）；可导出 `.cpuprofile` 并在 DevTools 打开 |
| 7 | 前快照 | 点击时同步拍摄，UI 显示本次快照耗时；超预算自动 `partial` 并标注；前后 diff 与只读重建可用；已销毁节点有标注 |
| 8 | 时间录制 | 指标曲线、变化流（含 Label/opacity 等纯属性变化）、关键帧齐全；10 分钟自动收尾并标 `truncated` |
| 9 | 网络录制 | 协议 id 过滤只保留指定 `c`；`o` 配对时延正确；payload 与原始帧一致；状态变化按时间窗关联 |
| 10 | 内存标记 | 每条会话/检查点显示体积与堆增量；总数/总量与磁盘一致（±1%）；录制中体积实时增长 |
| 11 | 删除 | 删会话连带检查点目录；删单个检查点只删自身并更新会话体积；清空需二次确认 |
| 12 | 刷新/关闭预览 | 录制中止并保存部分数据（`.part` 保留可修复），状态 `aborted`，无残留 `recording` 条目 |
| 13 | 对比 | 同类型同层级可对比；其它禁止 |
| 14 | 回归 | 日志监听、节点树、截图、录屏、DevTools 让位行为与改动前一致 |
| 15 | 阻塞与稳定性 | 点击同步快照期间主线程阻塞有测量、有展示、有降级；连续 50 次点击不崩、不漏检查点 |

---

## 13. 分期实施

| 阶段 | 内容 | 估时 |
|---|---|---|
| **P0 地基** | CDP 独占性实测（30 分钟 spike）、`cdp-session` + 日志监听重构、tab/迁移、store/writer/列表/删除/体积统计、预检与抢占弹窗（含 bridge 控制端点） | 1.5d |
| **P1 网络录制** | Network 域采集、协议解析与过滤、包列表/统计、状态变化关联 | 1.5d |
| **P2 点击录制** | armed、被动监听、页面→主进程直连、同步快照与预算降级、CPU 采样与裁剪、L1/L2 活动签名与 settle、前后快照与差分、调用树（重挂根）+ 只读重建视图 | 3.5d |
| **P3 时间录制** | 指标（主进程轮询）/变化流/关键帧、时间轴、可选视频 | 2d |
| **P4 收尾** | 对比视图、导出、设置项（存储路径/快照模式）、`check-recorder.js`、README/UPDATE_LOG、（可选）MCP 工具 | 2d |

> P0 的第一件事是 spike：确认「`webContents.debugger` 与 VSCode 经 9223 的 attach 是否真互斥」「`Network.webSocketFrame*` 对已建立的连接是否漏帧」。若二者可共存，§5 的抢占流程整体降级为"仅在内嵌 DevTools 开着时关闭"，工作量减少。

---

## 14. 风险与待验证

1. **CDP 互斥假设**：若可共存，抢占流程需要重估（不影响其余设计）。→ P0 spike。
2. **`Network.webSocketFrame*` 对已建立的 WS 是否漏帧**：Chrome 91 需实测；漏帧则退化为"录制开始提示刷新预览重连"或改用可选适配器。
3. **profile 时间锚点**：依赖 `console.debug` 的 `Runtime.consoleAPICalled.timestamp` 与 V8 `TimeTicks` 同源；不符时用 armed 锚点兜底并标注。
4. **同步快照阻塞**（已确认接受）：大场景可能 100-300ms；靠预算降级 + 实测上报缓解，但仍会改变点击时序（例如按住/连点在快照期间被延后），验收 #15 专门覆盖。
5. **L2 属性扫描成本**：`standard` 白名单之外的属性看不到变化；`full` 模式开销需实测后定默认值。
6. **bridge 脚本升级**：控制端点要重启桥；老版本走 kill 兜底。
7. **扩展重载成本**：TS 改动需 `npm run build` 并在 Cocos 里重载扩展面板；模板改动只需重开面板。
8. **面板不可关闭**：录制期间关闭面板会销毁 webview，录制中止；需在 UI 与 README 说明。
9. **`ipcMain` 直连可用性**：若宿主不暴露 `ipcMain`，降级走面板转发并标 `eventLatency:'panel'`。

---

## 附录 A：文案

- 抢占弹窗标题：`VSCode 正在占用预览的调试通道（CDP）`
- 正文：`继续录制需要先断开 VSCode 的调试连接；录制结束后请在 VSCode 里重新 F5 attach。`
- 按钮：`取消` / `断开并继续`
- armed 提示：`等待点击…（在预览里点击开始记录；Esc 取消）`
- 结束 toast：`录制结束。VSCode 的连接已断开，需要时请重新 F5 attach。`
- 快照耗时：`本次点击因同步快照延后 87ms（完整）` / `已自动降级为局部快照（上次耗时 240ms > 预算 150ms）`
- 适配器未启用：`未启用工程适配器（可选）：只记录原始帧与场景属性变化。`

## 附录 B：常量默认值

| 常量 | 默认 | 可调范围 |
|---|---|---|
| `profileSampleInterval` | 250µs | 100 / 250 / 500 |
| `activityPollMs` (L1) | 150ms | 100–1000（自适应退避） |
| `propertyScanMs` (L2) | 500ms | 250–2000 |
| `propertyScanMode` | `standard` | standard / full / off |
| `quietMs` | 500ms | 300 / 500 / 1000 |
| `maxChainMs` | 10s | 5 / 10 / 30 |
| `armedTimeoutMs` | 10min | — |
| `armedShotMs` | 500ms | 0（关）–2000 |
| `snapshotBudgetMs` | 150ms | 50–500 |
| `snapshotMode` | `auto` | auto / full / partial |
| `timelineMaxMs` | 10min | 1–30min |
| `timelineSnapshotMs` | 2000ms | 1000–10000 |
| `maxShots` | 60 | 10–200 |
| `payloadTruncateBytes` | 32KB | 8–256KB |
| `maxSizeBytes` | 500MB | 100MB–2GB |
| `totalWarnBytes` | 2GB | — |
| `snapshotMaxBytes` | 50MB | — |
| `snapshotMaxNodes` | 30000 | — |
