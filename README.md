# MCP Inspector Bridge

> 专为 **Cocos Creator 2.4.x** 打造的现代化运行时节点审查与 DevTools 桥接插件。

基于 Vue 3 + Electron BrowserView 架构，提供双分栏沉浸式调试体验：左侧游戏预览、右侧节点树/属性检查/DevTools/性能分析，彻底解决原版内嵌 Chromium DevTools 的挂起死锁问题。

---

## 🚀 快速开始

### 环境要求

- Cocos Creator **2.4.x** （广泛兼容官方原版以及魔改升级至 Electron 14+ 的特殊高版本环境）
- Node.js ≥ 14

### 安装

将本项目克隆或复制到 Cocos Creator 的插件目录中：

```bash
# 全局插件目录
~/.CocosCreator/packages/mcp-inspector-bridge/

# 或项目级插件目录
your-project/packages/mcp-inspector-bridge/
```

### 构建

```bash
# 安装依赖（包含 esbuild）
npm install

# 编译 TypeScript + 打包探针模块与 MCP 客户端
npm run build
```

### 使用

1. 在 Cocos Creator 中打开任意场景
2. 菜单栏 → **MCP 桥接器** → **开启运行时面板**
3. 点击 **预览运行** 按钮，插件面板将自动捕获游戏预览并加载节点树

---

## ✨ 核心特性

### 🖥️ 双分栏工作流

采用 Vue 3 构建主面板，左侧 Webview 渲染游戏视口，右侧集成多功能调试标签页，实现"边玩边审"的沉浸式体验。

### ⚡ 运行时探针与节点树

基于预加载脚本 (`preload.ts`) 无侵入注入探针至游戏运行时，实时截获完整节点树结构。

- **多关键词穿透搜索**：支持空格分词的 AND 逻辑匹配，可穿透至组件类名层级搜索（如输入 `Animation` 定位所有挂载该组件的节点）
- **严格路径过滤**：搜索结果仅展示命中节点及其直系祖先，自动隐藏无关分支
- **空白区域取消选中**：点击空白即可清除所有焦点，联动属性面板归零与高亮退场

### 🎯 节点高亮与屏幕拾取

- **包围盒高亮**：鼠标悬停/选中节点时，游戏画面实时渲染精准的贴边多边形轮廓，零宽高节点自动降级为十字准星
- **屏幕拾取器**：直接在游戏画面中点击选取节点，基于多摄像机阵列扫描 + CullingMask 分组继承 + 面积权重透层算法，完美适配多镜头、多分组、Fit 缩放等复杂场景
- **拾取即定位**：选中后自动切回节点树并展开祖先、高亮平滑滚动居中；运行时动态创建的节点会在节点树刷新后自动补定位，搜索过滤状态下自动清空搜索确保目标可见

### 🤖 AI MCP 集成桥 (Multi-Instance Ready)

为 LLM (大模型如 Claude/Cursor) 提供双端通信与跨进程的游戏引擎交互视界。
- **多实例动态寻址 (Multi-Instance Support)**：内置 `EADDRINUSE` 冲突递增机制，支持同时开启多个编辑器实例，实现不同项目端口的自动隔离（默认 4456）。
- **基于项目身份的握手协议**：心跳回执注入 `projectName` 与 `projectPath`，允许 AI 快速识别目标平行宇宙。
- **多端全平台自动配置**：支持向 22 款主流 AI 客户端（如 Claude Desktop、Cursor 等）进行自动探测与免配桥接。
- **MCP 路由工具扩展**：提供 `get_active_instances` 扫描活跃端口、`set_active_instance` 绑定指定项目端口、以及 `refresh_preview` 主动刷新游戏预览窗口。
- **环境安全异常零漏截获 (Eager Log Capture)**：针对 Webview 预览采用 CDP `Runtime.consoleAPICalled` 零注入被动监听（非侵入式，完美保留 DevTools 源归属）；针对 BrowserView 采用原生 `console-message` 事件。双重防御配合每秒后台激进式探测定时器，在游戏初始化第一帧即接管日志，彻底杜绝早期生命周期错误丢失。CDP 不可用时自动降级至注入方案。
- **超保真渲染验证实况图**：直接为大语言模型一键注入运行时截图，打破次元壁。
- **可视化 MCP 通信降维打击 (Debug Console)**：在偏好设置面板内置专属通信日志流，实时抓取前后端请求细节与返回结构；更具备极致的数据防爆护城河（自动截断长字符串与双峰队首淘汰流控机制），轻松排查大语言建模幻觉与传输丢包。

### 🔍 属性检查器

**遵循现代化卡片化 UI 设计规范 (Modern Card-based UI)**，选中节点后实时展示结构清晰、分栏合理的组件属性库：

- **双向属性同步与编辑**：`number` / `string` / `boolean` 以及现代化多行下潜渲染的 `array`、`Anchor`、`Color`、`Opacity`、`Group` 等全景属性双向实时更新；`string` 属性支持多行文本编辑 (textarea 替代 input，Enter 键插入换行)；并且内置 0.5 秒高频属性轮询挂载鼠标与焦点双重意图拦截保护，在节点产生自动动画、物理位移时实现完美的数据追平，而在用户试图编辑时自动停止刷新以防光标跳跃。
- **纯运行时注入**：所有修改直接操作内存实例，不脏化编辑器 Scene 数据，无"是否保存"弹窗
- **组件启停控制**：统一的的复选开关 `enabled`，一键休眠/唤醒指定组件
- **引用追踪定位 🎯**：节点级引用、资源字典、预制体地址均可无痛一键跳转定位归属并闪烁对焦
- **智能枚举下拉**：基于运行时原型的强反射抓取，自动兼容多达 40 种官方内置枚举（诸如 `Sprite.type`) 以及业务测自定义枚举列表，拒绝盲填查字典的痛苦
- **组件 JSON 免签分发**：点击组件 🖨️ 图标，将规避循环污染后的数据一键打印直出控制台绿幕，并自动顺时写入系统安全剪贴板
- **节点对象直连控制台**：点击节点基础属性区右上角的 🖨️ 图标，将整个实例对象剥离序列化负担，直接交由 DevTools 原生审查，突破隐藏私有字段盲区


### 📉 内存剖析器

按 Bundle 分域聚合的资源内存排行榜：

- **极值水位追踪**：实时记录每个 Bundle 的历史最高/最低内存，趋势箭头（↑↓）即时预警
- **UUID 逆向解码**：自动将混淆的 UUID 还原为 `db://assets/textures/...` 可读路径
- **一键资源定位 / 打开 🎯**：点击在编辑器资源管理器中高亮对应文件；预制体会顺带在编辑器里**自动打开**（进入预制体编辑模式），通道 `asset-db/open-asset` → `scene/enter-prefab-edit-mode` 逐级降级，Creator 控制台会打印实际命中的通道
- **宏观内存汇总**：榜单头部实时聚合由底层探针累加的总体内存消耗

### 🩺 渲染调试器

运行时 DrawCall 合批断流诊断：

- **静默拦截**：AOP 劫持渲染管线，零控制台污染
- **频次聚合**：Hash 去重 + 触发次数徽章，60FPS 连环断流也不卡
- **帧快照三栏分析**：渲染命令树 / 单步回绘画布 / 管线参数明细
- **逆向节点定位 📌**：从 DrawCall 直接跳转至游戏节点

### 📊 实时性能叠加框

在游戏预览区左上角渲染半透明 Vue 性能数据面板，彻底解决引擎内置 `cc.debug.setDisplayStats()` 在高分辨率/移动端预览下完全无法辨认的问题：

- **帧率全维度**: 瞬时 FPS、平均帧率、1% Low、0.1% Low FPS，基于 600 帧环形缓冲区逐帧统计百分位
- **渲染指标**: 绘制调用 (DrawCall)、逻辑耗时、渲染耗时
- **管线指标**: 着色器切换次数、纹理绑定次数、顶点数、三角面数（基于 WebGL API Hook 精确统计，不依赖引擎暴露内部字段）
- **物理耗时**: Hook `PhysicsManager.step()` 独立计量；未启用物理系统时以灰色「未启用」占位
- **内存概况**: 资源内存占用、JS 堆已用/总量、场景节点总数
- **智能轮询**: 性能数据 200ms、内存 1s、节点计数 2s 三档独立速率，节点 O(n) 遍历开销可控
- **全指标颜色分级**: 每项指标按预设阈值独立着色（绿/橙/红），阈值逐项调优（如逻辑耗时 <5ms 绿、<15ms 橙、≥15ms 红）

### 📈 性能分析面板

「💡 性能分析」标签页提供三个深度分析模块，整页支持垂直滚动：

**帧时间波形图**

- Canvas 2D 绘制 600 帧滑动窗口的帧时间曲线，60fps/30fps 参考线常驻
- 卡顿帧（>33ms）红色圆点高亮，肉眼即可定位抖动位置
- 统计栏实时给出样本数、平均帧时间、最快/最慢帧、95 分位、99 分位与卡顿帧计数
- Y 轴自适应缩放，高分屏按 devicePixelRatio 渲染

**内存时间轴与泄漏检测**

- JS 堆已用/总量、资源内存三线并行绘制，150 样本环形缓冲（2s 采样，≈5 分钟历史）
- 内置线性回归泄漏检测：输出增长斜率（KB/样本）、趋势方向与 R² 拟合度，斜率与拟合度双超阈值时告警
- 汇总当前值、峰值与采样数，支持一键重置检测基线

**着色器与纹理绑定详情**

- 通过 Hook `gl.useProgram` / `gl.bindTexture` / `gl.drawArrays` / `gl.drawElements` 逐帧统计真实渲染状态切换
- 分别列出高频着色器切换与纹理绑定明细（次数、纹理尺寸、最近使用时间），次数条形图横向对比
- 纹理自动关联到 Cocos 资源（Texture2D / SpriteFrame），命中时显示资源名并提供 🎯 一键跳转资源管理器
- 着色器名称从源码自动解析（识别 `#define` 标识、Vertex/Fragment 类型）
- 内置优化提示：材质排序、图集合并、连续批次渲染等针对性建议

### 🩺 MCP 性能诊断工具

为大模型提供结构化性能数据与诊断工作流，支持自然语言性能问诊：

- **`analyze_performance`**：一次性汇总帧率、渲染、内存、帧时间四维数据，自动生成健康度评估、瓶颈归因（逻辑 vs 渲染占比）与优先级排序的优化建议
- **`get_frame_timeline`** / **`get_memory_timeline`**：导出帧时间与内存历史序列，供离线分析
- **`get_memory_leak_report`**：返回泄漏趋势、增长率、拟合度与细节结论
- **`reset_performance_baseline`**：重置性能基线，用于优化前后对比测量
- **配套提示词**：`analyze_performance`、`diagnose_frame_drop`、`memory_leak_analysis`、`optimization_suggestions`，引导 LLM 按标准化流程逐步诊断

### ⏭️ 引擎控制

- 暂停/恢复游戏引擎
- 单帧步进
- **FPS 叠加框开关** (替代引擎内置 FPS，控制插件叠加框显隐)
- 全局静音

### ⌨️ 预览区按 R 刷新

点一下预览区的空白底板（游戏容器外围的深灰区域）让面板获得焦点，然后按 `R` 或 `r`，即可重载**正在调试的游戏页面** —— 与点刷新按钮完全同一条链路（`refreshGame()`：按运行模式重算 URL、重置节点树缓存），不会重载整个编辑器窗口。

- **不抢游戏输入**：只认「空白底板有焦点」这一种情况。焦点在游戏画布内时 `R` 照旧交给游戏；点击画布也不会把焦点抢到面板。
- **防连刷**：500ms 内重复按只刷一次（webview 重建开销大）。
- **组合键不动**：`Cmd/Ctrl+R`、`Alt+R` 不做处理，保持原行为。

### 📐 自定义预览分辨率

在偏好设置面板（⚙️ 设置标签页）中管理全局自定义分辨率预设，出现在预览窗口下拉菜单的「自定义」分组中：

- **添加 / 编辑 / 删除**：自定义分辨率名称（选填，未填显示 `自定义分辨率（W×H）`）与宽高
- **全局持久化**：基于 `Editor.Profile` 全局存储，一次配置多项目共享
- **即时同步**：修改后下拉菜单实时刷新，正在使用的分辨率被删除时自动回退为「自动充满」

### 📸 游戏截图

在游戏预览区右上角提供半透明截图按钮（📷），与 FPS 叠加框风格一致，一键截取当前游戏画面。

- **Chromium 合成器级截图**：基于 `webContents.capturePage()` 精确捕获游戏渲染输出，不受 WebGL `preserveDrawingBuffer` 限制，无黑屏问题。
- **并行双通道输出**：点击即自动复制到系统剪贴板，同时弹出保存对话框（PNG 格式，默认时间戳文件名），互不阻塞。
- **设计分辨率感知**：运行时探针自动采集 `cc.view.getDesignResolutionSize()`，预留精确缩放能力。

### 🎥 游戏录屏

在截图按钮下方提供半透明录屏按钮（📹），支持一键录像并弹出系统保存文件对话框，并在“⚙️ 设置”面板提供专属配置。

- **动态帧率及分辨率缩放**：可在设置中调节录制帧率（15、24、30、60 FPS）和分辨率缩放（0.5x、1.0x、1.5x、2.0x）。支持离屏双缓冲 Canvas 后台渲染以规避 WebGL OOM 并输出高清视频。
- **播放器进度条与寻道自动修复 (EBML Duration Fix)**：自主重写 WebM EBML 二进制头部时长的注入，100% 解决 MediaRecorder 录屏视频在常规播放器里“无法拖拽、进度条不匹配”的问题。
- **游戏音轨旁路混音**：全局代理 `AudioNode.prototype.connect`。当发声源连接到扬声器时，自动静默双路连接至录制目标，实现音视频轨道在流级的纳秒级完美对齐。
- **MP4 转码与安全自愈降级**：支持保存为 `.webm` 或 `.mp4` 格式。保存 MP4 时优先检测插件根目录下 `<插件根目录>/bin/win32/ffmpeg.exe`（或其他系统环境变量中的 FFmpeg），智能使用 H.264 (libx264) 或内置 MPEG-4 编码器执行转码。若未检测到 FFmpeg，则自动弹窗警告并安全回退保存为已修复进度条的 `.webm` 格式。

### 🎬 录制（操作 / 时间 / 网络）

面板右侧新增「🎬 录制」分页（位于「渲染诊断」与「Cocos信息」之间）。

#### 🖱 点击录制 = 持续"操作录制"

点「点击录制」→ **立刻开始持续记录**，随便操作（例如点主城建筑 34 → 弹出 ProcessingFacilityPop → 刷新），到你点「停止录制」为止。停止后点结果行，看到的是一屏三列：

| 列 | 内容 |
|---|---|
| **左：调用链** | **默认只显示"由界面点击触发"的链**：每次点击一组，组头是 `🖱 点击 HH:mm:ss · N 条触发链`，组内从被点击的处理器（如 `BuildingItem.OnClick`）开始画调用树（`├─`/`└─`），可看每个方法的**入参 / 返回值 / 耗时 / 异常**。搜索/模块过滤同时保留**祖先链**和**下游分支**——例如搜 `ProcessingFacilityPop`，会从 `BuildingItem.OnClick` 一路显示到 `openMainBuildingUpgradePopAfterMove → UIManager.OpenUI → ProcessingFacilityPop.onShow`，再往下到网络请求与回包处理。取消「只看点击」可查看后台/定时器调用 |
| **中：配置表** | 期间所有 `TableManager` 查询：表名、查询接口、查询条件、结果条数、结果样例（点开看完整 JSON）；同时显示调用方 |
| **右：网络** | 期间 `NET.send` 发出的请求与 `NetReciver.onMessage` 收到的回包：协议 id、方向、调用方、完整收发数据；若业务层没打点到（非 NET 通道），回退显示 CDP 抓到的原始 WS 帧 |

实现方式（不是采样）：探针接管 quick-compiler 的模块表，把工程模块导出的**类原型方法 / 静态方法**包一层透明代理（只序列化入参、计时、序列化返回值，原样调用），并在 `TableManager` 查询方法、`NET.send`、`NetReciver.onMessage` 上单独打点。默认跳过 `update/lateUpdate` 等每帧热方法，参数/返回有长度上限。

**点击归属**：页面 `pointerdown/pointerup` 时记一个 `clickId` 并开一个 ~150ms 的归属窗口；窗口内的根调用（引擎回调进来的第一个工程方法）记为"该点击触发"，其同步/补链子调用继承同一 `clickId`。

**默认只记录点击触发的调用**（参数区「只记点击」默认勾选）：没有点击归属的调用**不采集**（录制期间后台定时器/其它功能既不进数据也不进 UI），所以结果里直接就是按点击分组的链。需要排查后台调用时取消该勾选再录，面板里的「只看点击」可再次过滤。

**链是怎么连起来的**：
- 同步调用：按调用栈父子关系直接连。
- **异步打开界面**：`UIManager.OpenUI` 会记下"打开了哪个界面 + 当前调用帧"，该界面自己的首个根调用（`onLoad/onShow/...`）会挂回 OpenUI 下面，所以弹窗链不会断。
- **网络**：`NET.send` 记下协议 id 与调用帧；回包 `NetReciver.onMessage` 按协议 id 找回对应请求，把"请求 → 回包 → 回包处理函数"连成一条链。
- **`setTimeout` / `setInterval`**：调度时记下当时的调用帧，回调里的项目调用直接挂回调度者；点击归属（trigger）也一起继承。
- **Cocos `Scheduler`**：`cc.director.getScheduler().schedule / scheduleOnce` 的回调同样挂回调度者；`unschedule` 做了"原回调 → 包装回调"的映射，按原回调取消依然有效。
- **同一对象的异步回调**：tween / 其它延迟回调里再调同一个组件或单例的方法时，会挂回该对象 3s 内上一条调用（同名方法不重复挂，避免连续点击串成一条）。

**限制（重要）**：
- 只包装**类方法**（含静态方法）。模块级独立函数如果在录制开始前就已被其它模块 `import` 取走引用，无法拦截（类方法走原型查找，不受此限）。
- 热方法默认不记录；需要时在参数区勾「含热方法」。
- 事件量有上限（默认 5 万次调用 / 每秒 4 千事件），超限会丢弃并在结果里体现。
- 「只记点击」默认开启：录制期间必须有点击才会产生调用数据；若只是想看后台调用，取消勾选。
- 通过事件系统/定时器/引擎回调派发、且中间没有任何工程帧的调用，会各自成为根链；`UIManager.OpenUI` 与 `NET.send/onMessage` 已做跨异步补链，其它异步桥（如自定义 tween 回调、定时器）暂不补。
- 过滤时保留祖先 + 下游分支，因此搜一个界面名会看到它从点击入口到后续网络处理的完整链。
- 本功能依赖预览页里的模块表（`__quick_compile_project__`），**发布包不适用**；录制前若页面早于探针启动，会提示「没有捕获到工程模块，请刷新预览」。
- 探针注入后会给工程类方法套一层"未录制时直接透传"的包装（为了让 UI 监听器提前保存的函数引用也能被记录），平时有极小的调用开销；只有录制时才做序列化。

#### ⏱ 时间录制

从开始到停止持续采 CPU（每 5s 一段合并成整场调用树），记录指标曲线、交互事件、节点/属性变化流、分段调用链；默认 10 分钟或 500MB 触顶。

#### 🌐 网络录制

持续记录 WebSocket 帧（CDP），解析协议 id（`c`）/应答索引（`o`），支持 `*` / `101,205` / `301-320` / `req:101` / `res:205` 过滤并按 `o` 配对时延；同时采 CPU 供回看。

#### 公共

- **CDP 冲突**：录制需要独占预览调试通道。VSCode 经 `cdp-webview-bridge`（9223）attach 时弹窗确认：取消不录；确认则调 `POST /control/detach-clients` 断开 VSCode（老桥退化为结束进程并重启）。录制结束不自动恢复，需重新 F5。
- **结果存放**：`~/Documents/mcp-inspector-recordings/`（流式写 `.part`，停止后异步 gzip），列表标注体积与堆增量，可删会话/检查点、打开目录、同类型对比。
- **验收清单**：
  1. 新分页出现在「渲染诊断」与「Cocos信息」之间（老存档用户同样）。
  2. 无预览时点录制提示先打开预览。
  3. 内嵌 DevTools 打开时点录制：自动关闭并开始。
  4. VSCode attach 时：取消不产生条目；确认后录制开始、VSCode 断线。
  5. **点击录制停止后**：左列能看到 `ProcessingFacilityPop` 相关调用链，选中方法能看到入参与返回值。
  6. 中列能看到 building 等配置表查询的条件与结果。
  7. 右列能看到点建筑期间 34/151/154 等协议的发送与回包数据。
  8. 模块过滤选 `ProcessingFacilityPop` 后左列只剩该模块的调用。
  9. 后台其它功能的调用也出现在列表里（不被自动丢掉）。
  10. 删除/打开目录、刷新预览中断、日志监听等回归正常。

### 🔭 全景环境探针
- **动态图集监测 (Dynamic Atlas)**：实时查阅框架层 Dynamic Atlas 的详细开关设置与贴图出血 (Bleeding) 策略。
- **动态图集高性能查看器 (High Performance Atlas Viewer)**：突破闭包壁垒实现 WebGL 显存级纹理直出。内置受控二维抛拽视口结构 (2D Transform Viewport)，支持超大缓冲纹理 (如 2048x2048) 的平移、无极中心滚轮缩放与首屏自适应显示，根除浏览器的 `zoom` 滚动条塌缩崩溃。
- **2D 物理与碰撞洞察**：可随时监测物理系统 (PhysicsManager) 的宏观步进设置与复杂的调试遮罩 (DrawFlags)，以及基础碰撞组件 (CollisionManager) 的轮廓标记渲染开关。
- **加载器快照追踪**：直接暴露底层环境下的 Downloader 核心池指标及并发状态。

### 🎛️ 响应式界面

- **分辨率模拟**：内建 32+ 款覆盖全生态的高精度设备分辨率预设（涵盖 iOS/iPadOS 新老阵营、安卓直板全档位、折叠屏全形态以及平板横向视口），完美支撑全场景安全区及越界适配检测，并支持一键横竖屏翻转。
- **预制体资源定位器 (Prefab Asset Locator 🎯)**：自动侦测组件所在预制体并提供跳转捷径。
- **响应式渲染诊断面板**：流体自适应的三列布局代替硬性百分比，并辅以无原生括号的极简说明文本。
- **UI 无极缩放与字号解耦**：右侧特设“⚙️ 设置”，支持分别操控全局缩放比例（Zoom）以统御框架，或调节基础字号（Base Font）打磨排版，根除 1080P 或低分辨率下的拥挤死锁。
- **检查器多维排版**：支持“横向/纵向”双模式切换，解除固有排版约束；节点树/属性面板尺寸任您拖动并自动持久保存。
- **拖拽排序标签页**：自定义标签顺序，重启保持
- **紧凑图标工具栏**：极窄面板下也不变形，悬浮提示补全信息
- **防溢出画面**：双层 CSS 注入锁死滚动条，横竖屏均无杂物

### 💾 偏好持久化

分辨率、FPS 叠加框开关、静音状态、面板宽度等设置自动保存至项目级 `settings/` 目录，重启即恢复。

### 🧼 零噪音调试

默认静默所有探针日志，控制台 100% 留给游戏业务。需要排障时设置 `window.__MCP_DEBUG__ = true` 即可开启底层追踪。

### 🧯 遮罩 (Mask) 异常排查

`cc.Mask` 依赖 WebGL 模板缓冲（stencil）。若面板中遮罩下的子节点整体消失、露出白色底，请在游戏 DevTools 控制台使用以下命令（诊断默认静默，只有手动调用时才输出）：

| 命令 | 作用 |
|------|------|
| `__mcpMaskDiag()` | 打印并返回完整遮罩诊断报告（上下文属性、`STENCIL_BITS`、每个 Mask 的类型/材质/贴图/嵌套层数、上一帧 stencil 调用序列） |
| `__mcpGLHookStatus()` | 查看 WebGL Hook 状态、上下文来源与真实属性 |
| `__mcpDisableGLHooks()` | 一键还原全部 WebGL Hook（A/B 排查：若还原后遮罩立即恢复，说明问题出在 WebGL 包装层） |

报告中的告警覆盖：上下文 `stencil=false`、`STENCIL_BITS=0`、有 Mask 但整帧无 stencil 调用、Mask 材质缺失、`IMAGE_STENCIL` 贴图未加载或与材质不一致、Mask 与渲染组件同节点、相机分组不可见等。
探针本身不会主动创建 WebGL 上下文，只复用引擎创建的上下文，避免抢占上下文属性导致模板缓冲丢失。需要查看探针底层日志时设置 `window.__MCP_DEBUG__ = true`。

---

## 👤 账号自动登录（内嵌）

从 `Tools/AccountAutoLogin/accountAutoLogin.user.js`（油猴脚本）移植进来的开发登录助手，界面在**面板自己的 DOM** 里
（入口按钮在预览区右上角、录屏按钮的下方），所以不受预览 webview 设备帧 `transform: scale(k)` 和浏览器整页缩放影响，
字号永远是面板字号。

- **页面侧引擎**：`src/probe/account-login.ts` → 打进 `dist/probe.js`，在 webview 里暴露 `window.__mcpAccountLogin`；
  按脚本名采集 DevLoginOptions 面板、写入线路/服务器/Device ID、点登录、改 `devServerWXPay`、跑一键开新号。
  项目模块（`DevConfigController` / `NET` / `RequestId` / `GLOBAL` / `DATA` / `UIManager`）由探针自己挂钩
  `cc._RF.push` 按脚本名捕获 —— 预览页的项目脚本是 `boot.js` 在 `window.onload` 里加载的，探针在
  DOMContentLoaded 注入，足够早。**不要改到 preload 里做**：webview 的 preload 跑在隔离世界，
  它挂的 `window.cc` 页面看不到（这也是探针要用 `<script>` 注入的原因）。
- **面板侧 UI**：`src/panel/composables/useAccountLogin.ts` + `src/panel/index.html` 里的浮层，
  每秒轮询一次 `window.__mcpAccountLogin.state()`，指令用 `executeJavaScript` 下发，提示走
  `postMessage({__mcp_ipc_proxy:true, channel:'account-login:toast'})` 经 preload 转到面板。
- **账号数据**：存在 webview 页面的 localStorage（键 `devLoginAccounts`），换预览地址（origin）就是另一份。
- **自检**：`npm run check:account`（不需要 Creator，直接跑引擎与 composable）。

引擎部分是脚本化移植的，**不要手改 `src/probe/account-login.ts` 的引擎段**；改油猴脚本后重新生成即可。

## 🛡️ 稳定性保障

| 机制 | 说明 |
|------|------|
| **场景校验沙盒** | 以 IPC `isEditorSceneActive` 为唯一放行条件，未就绪时完全不访问预览服务器，根治 `stashScene` 崩溃 |
| **后台挂起复原** | `ResizeObserver` + `pendingRefresh` 标记，后台切回自动恢复画面 |
| **多实例端口适配** | 核心桥接器端口自动冲突探测并向上扫描，多开项目实例互不串台 |
| **IPC 降级容错** | 原生通道失联时自动切入 DOM 轮询，2 秒后静默警告 |
| **单向数据流** | 严格杜绝面板↔探针的 IPC 递归循环 |
| **Scene 节点只读** | 自动拦截 `cc.Scene` 属性访问，防止引擎报错 |
| **Electron 跨代容灾** | 针对移除了 `remote` 模块的高版本引警环境 (Electron 14+) 实施智能垫片防空回退，防止面板因强制解构陷入瘫痪白屏 |
| **IPC 克隆防御隔离** | 将对象结构化克隆(`structuredClone`)降级为跨沙盒的安全 JSON 序列化，杜绝探针在上传不可克隆引用（如原型函数/DOM）时导致整条通信链挂起崩溃 |

---

## 📦 项目结构

```text
mcp-inspector-bridge/
├── package.json               # 插件清单与脚本定义
├── main.js                    # Cocos 插件主进程入口
├── dist/                      # 编译产物目录
├── bin/
│   └── win32/ffmpeg.exe       # 录屏 MP4 转码用 FFmpeg (Windows)
├── src/
│   ├── main.ts                # 主进程逻辑 (IPC 注册、 BrowserView 管理)
│   ├── preload.ts             # Webview 预加载脚本 (IPC 桥接 + 探针注入)
│   ├── scene-script.ts        # 编辑器 Scene 进程脚本 (仅用于少量原生操作)
│   ├── ipc-router.ts          # 分发 IPC 与 WebContents 异步交互路由
│   ├── cdp-log-listener.ts    # CDP 日志监听器 (BrowserView 原生事件 / Webview CDP debugger / 注入降级)
│   ├── proxy-manager.ts       # Webview 独立网络代理管理 (Electron Session 隔离)
│   ├── panel/
│   │   ├── index.ts           # 面板入口，Vue 3 应用挂载
│   │   ├── index.html         # 面板 HTML 模板与样式
│   │   ├── store.ts           # 全局响应式状态
│   │   ├── composables/       # Vue Composable 模块
│   │   │   ├── useLayout.ts   # 分辨率/布局/拖拽
│   │   │   ├── useGameView.ts # 游戏视图生命周期
│   │   │   ├── useDevTools.ts # DevTools BrowserView 管理
│   │   │   ├── useNodeSystem.ts # 节点选择/属性系统
│   │   │   ├── useProfiler.ts # 性能数据采集
│   │   │   ├── useScriptSystem.ts # 用户脚本系统
│   │   │   └── useTabs.ts     # 标签页排序
│   │   └── components/        # Vue 组件
│   │       ├── NodeTree.ts    # 节点树组件
│   │       ├── NodeInspector.ts # 属性检查器
│   │       ├── RenderDebugger.ts # 渲染调试器
│   │       ├── ScriptManager.ts # 用户脚本管理器
│   │       ├── FrameTimeline.ts # 帧时间波形图 (Canvas)
│   │       ├── MemoryTimeline.ts # 内存时间轴与泄漏检测 (Canvas)
│   │       ├── ShaderTextureDetail.ts # 着色器/纹理绑定详情与资源定位
│   │       └── WidgetVisualizer.ts # Widget 可视化
│   ├── mcp-client/            # MCP 原生客户端与服务层
│   │   ├── index.ts           # MCP Stdio 服务器入口，处理多实例扫描与路由切换
│   │   ├── tools.ts           # MCP 工具集定义 (含 analyze_performance 等性能诊断工具)
│   │   ├── resources.ts       # MCP 资源订阅定义 (scene://hierarchy)
│   │   ├── prompts.ts         # MCP 提示词下发策略 (性能诊断工作流)
│   │   └── configurator.ts    # 22+ 款主流 AI 客户端配置自动注入器
│   └── probe/                 # 探针模块 (esbuild → dist/probe.js)
│       ├── index.ts           # 探针主入口与生命周期
│       ├── crawler.ts         # 节点树爬虫
│       ├── crawler-serialize.ts # 节点树序列化
│       ├── engine-helper.ts   # 引擎实例查找器
│       ├── highlighter.ts     # 高亮渲染层
│       ├── picker.ts          # 屏幕拾取器
│       ├── profiler.ts        # 帧率/耗时/WebGL 渲染统计/内存历史采集
│       ├── memory.ts          # 内存资源扫描
│       ├── render-debugger.ts # 渲染管线劫持
│       ├── console-hijacker.ts # 控制台劫持 (已废弃，日志由 CDP 接管)
│       └── logger.ts          # 调试日志门控
├── docs/                      # 项目文档
│   ├── ARCHITECTURE.md        # 架构决策与协议约定
│   ├── user-script-guide.md   # 用户脚本开发指南
│   └── superpowers/           # 功能设计规范与实施计划
├── memory/
│   └── constitution.md        # 项目章程文档
├── panel/
│   └── index.js               # 脚手架遗留面板占位 (未接入)
├── scratch/                   # 临时试验脚本
├── preview.html               # 预览调试页
├── DESIGN.md                  # MCP 脚本系统设计文档
├── PLAN.md                    # 任务排期与规约计划
└── UPDATE_LOG.md              # 更新日志
```

---

## 💡 开发说明

- **技术栈**：TypeScript + Vue 3 + Electron BrowserView + Cocos Creator 2.4.x Extension API
- **构建工具**：`tsc` (主面板) + `esbuild` (探针模块 IIFE 打包)
- **监听模式**：`npm run watch` 可同时启动 tsc 和 esbuild 的文件监听
- **调试开关**：在游戏预览的控制台中执行 `window.__MCP_DEBUG__ = true` 开启探针详细日志
- **详细更新记录**：参见 [UPDATE_LOG.md](./UPDATE_LOG.md)
