# ComfyUI 工作流集成说明

官方安装包、扩展目录和 Git 获取的超时加速见 [共用专项](./plans/2026-10-18-github-download-fallback.md)。Git 只重试 fetch，仓库 origin 保留官方地址；新扩展初始化停用目录后获取默认 HEAD，checkout 只执行一次，不自动安装依赖或运行 install.py。

> 本文档描述 AI Canvas 如何导入、管理和执行 ComfyUI 工作流，包括 IO 节点识别、内容与参数注入规则、结果取回和编辑回写链路。
> 最后更新：2026-11-02。范围、验证与回滚见[可靠性修复](./plans/2026-09-08-comfyui-reliability.md)、[助手多服务器支持](./plans/2026-09-08-comfyui-assistant-servers.md)、[打开与编辑体验](./plans/2026-09-08-comfyui-editor-experience.md)和[独立管理窗口](./plans/2026-10-11-comfyui-management.md)。

## 1. 概览

ComfyUI 在 AI Canvas 里是一种 **provider**：工作流导入后会出现在生成节点的模型下拉里，选中后该次生成的 `provider` 为 `comfyui`、`requestModel` 为 `comfyui/workflow`，并带上 `workflowId`。运行时不解释工作流的语义，只做四件事：

1. 把画布上的提示词、图片、视频、音频**注入**到工作流对应的节点；
2. 把节点面板上选的分辨率、比例、帧率、时长**注入**到工作流的参数节点；
3. 提交到 ComfyUI 的 `/prompt`，用 WebSocket 展示节点进度，用 `/history` 轮询确认结果；
4. 把产物地址取回来，下载保存进项目目录。

执行路径按分类分三条：

| 分类 | 入口 | 执行函数 |
|------|------|---------|
| `ai-image` | [generateImage.ts](../src/services/ai/generateImage.ts) | `executeComfyUIGenerate` |
| `ai-video` | [generateVideo.ts](../src/services/ai/generateVideo.ts) | `executeComfyUIVideoGenerate` |
| `ai-audio` | [generateAudio.ts](../src/services/ai/generateAudio.ts) | `executeComfyUIAudioGenerate` |

`ai-text` 分类只能导入和归类，**没有执行路径** —— 文本生成不会走 ComfyUI。

## 2. 配置与连接

桌面端的 ComfyUI 请求统一经原生读取：API／上传沿 `comfyFetch`，实时进度使用专用原生 WebSocket，图片使用 15 秒／32 MiB 的有界 Blob 展示，视频／音频经窗口私有的 `comfy-media` 分段通道播放，取帧、波形、转录、引用、历史及剪辑读取同样覆盖。只匹配默认本机或已配置服务器的精确 `/view?filename=...`，失败不回落裸链接或另一台服务；临时地址不进入项目、节点、历史或片段，正式生成仍先保存项目文件并显示本地 asset。大媒体预览要求合法 Range；原生另存为保留进度／取消并拒绝覆盖已有目标。原生授权、兼容范围、远程编辑页隔离及待用户执行的验收见[可靠性计划](./plans/2026-09-08-comfyui-reliability.md#2026-10-27-宿主媒体全链路原生读取)。本阶段未运行测试、编译或桌面验收。

设置 → ComfyUI 配置连接与本地安装目录：

- **服务地址**：默认 `http://127.0.0.1:8188`，存在 `config.comfyUIUrl`。未配置时执行会直接抛「未配置 ComfyUI 服务地址」。
- **额外服务器**：`config.comfyServers` 保存服务器名称和 URL；工作流通过 `serverId` 绑定。只有未绑定时使用默认地址；已绑定服务器被删除、地址为空或无效时，生成、编辑与批次预检要求重新选择，禁止把素材改发到默认服务器。可用性灯通过 `/system_stats` 探测。
- **本地安装目录**：通过主窗口原生选择器保存到用途专属的私有安装授权；`config.comfyUIPath` 仅作显示镜像。私有存储由 fs 插件之后注册的隐私插件在 `Builder::build` 初始化时隔离，早于配置窗口/Renderer 创建，初始隔离失败则终止应用启动；每次读写仍复核。启动与管理恢复原生记录，正常重启无需重新选址；旧配置首次使用可原生确认一次已有目录。取消或保存失败保留旧选择，更换前需关闭管理窗口；目录离线、链接替换或记录损坏时拒绝，不改用镜像授权。
- **官方一键安装**：主设置页目录旁的「安装」入口支持 Windows x64 / ARM64，选择新文件夹及 GPU / CPU 环境，下载内置清单固定的官方便携包，包含独立 Python、PyTorch 与前端依赖。连接或读取超时、网络阻断，以及 HTTP 200 的 HTML 拦截页或响应长度异常时回退一次国内加速源，使用同一官方 SHA-256 校验；摘要不符仍拒绝解压。通过解压与固定环境检测后记住安装目录，可接续既有启动与控制台。已存在的目录不覆盖，显卡驱动、模型和第三方节点按需准备。源码入口为 `ComfyInstallDialog.tsx`、`comfyInstallService.ts`、`media/comfyui/installer.rs` 与 `resources/comfyui-portable.json`；已实现，待用户桌面验收，范围、异常恢复和清单维护见[一键安装计划](./plans/2026-10-18-comfyui-installer.md)。
- **本地启动**：`launch_comfyui` 固定使用 `--listen 127.0.0.1 --enable-cors-header`。端口及常用参数由原生启动设置提供，按实际安装的 CLI 声明校验；通过设置页启动时，主窗口同步默认服务地址到该回环端口。源码只从所选根内的固定候选识别；Comfy Desktop 源码在 Electron 目录同级时应选包含源码的基目录。无根内源码的 Windows 安装仅支持固定启动器的默认启动兜底，不能越界进行源码/API 模式或版本管理。
- **独立管理窗口**：启动与打开页面之间的「设置」按钮打开单例 Tauri 管理窗口，提供内核标签/提交/分支、已装插件启停/更新/切换版本/可恢复卸载、官方 Git 节点目录与仓库 URL 安装，以及常用启动设置。主窗口先授权安装并由 Rust 绑定会话；窗口只获取精简外观信息，不读取全量配置或凭据。Git 节点下载后默认停用，依赖安装另经原生信任确认，不执行 `install.py`；非 Git 内核不支持版本写入。已实现，待用户验证，本次未运行测试；范围、限制与桌面验收见[专项计划](./plans/2026-10-11-comfyui-management.md)。
- **运行控制台**：管理窗口右上角可启动 ComfyUI，自动切换到实时输出页；主设置页启动也复用同一进程与输出。控制台支持跟随/暂停、清空显示、退出状态和停止自有服务；输出只在内存保留最近记录，不写普通日志或项目数据。关闭管理窗口继续运行，退出整个应用停止其直接托管的服务。外部启动的进程或固定启动器兜底明确提示无法读取终端输出，仍由原启动器停止。非默认启动端口由主窗口复核原生状态后同步默认服务地址。已实现，待用户桌面验证，验收与回滚见上述专项计划。
- **管理信息缓存**：同一次应用运行中，重开管理窗复用当前安装/插件信息及最近使用的版本列表，保留真实安装授权校验和当前主题/语言。手动刷新、管理写入或更换安装时失效；外部修改后请手动刷新，应用重启后的首次打开仍需读取。缓存只作展示，不作为 Git 或文件写入授权。已实现，待用户桌面验证。
- **依赖安装反馈**：内核及插件依赖安装显示等待确认、环境检查、解析、下载、构建与安装阶段，以及可识别的软件包名；输出仅解析为固定进度与错误分类，不传递原始 pip 行、路径或凭据。页面内可取消，等安全检查或安装进程实际退出后才解除忙碌；取消不会回滚已安装的软件包。原生信任确认、安装授权、全局操作锁和进程树回收继续生效，关闭管理窗口也会取消该会话操作。源码入口为 `management.rs` / `dependencies.rs`、`comfyManagementService.ts` 和 `ComfyDependencyProgress.tsx`；已实现，待桌面验收，详见[可靠性计划](./plans/2026-09-08-comfyui-reliability.md)。
- **显存与缓存**：设置页可按服务器读取 `/system_stats`，并手动调用 `/free` 的“卸载模型”或“完全释放”。默认策略为“保留智能缓存”；只有用户显式选择时，任务终态后才会在队列空闲时自动释放，而且自动策略仅作用于 `localhost`、`127.0.0.1` 和 `::1`，不会清理远程或共享服务器。
- **显存优化与 H3 预设**：常用设置提供动态显存、预留显存和异步卸载白名单启动项；重启后生效。H3 关闭／12GB 保守／自定义作用于下次生成副本，视频节点可覆盖，并在真实提交后显示固定选项回执。当前适配原生 H3 条件／采样／解码链，检查 KJNodes 与参考图仅缩小所需 Essentials 声明；缺失或复杂封装图提交前明确提示，不自动换模型、改输出尺寸或裁剪视频音频。Tiled VAE 的块大小仅为请求值，部分 H3 版本内部固定分块会忽略；全局仅继承给桌面本机服务，远端需节点显式选择。批次复核有效策略摘要；范围、依赖、回滚和待验收步骤见[管理计划](./plans/2026-10-11-comfyui-management.md#范围与状态)。

请求通过 [comfyPolling.ts](../src/services/comfyWorkflow/comfyPolling.ts) 的 `comfyFetch`，出口按环境分流：

- **Tauri 桌面**：走 `corsSafeFetch` → Rust `proxy_fetch`，不受浏览器同源限制；
- **浏览器开发模式**：本机 HTTP 8188 使用 Vite 代理路径 `/api/comfyui`，其他端口与服务器保留实际地址。

状态类短查询通过 `comfyQuery.ts` 限制响应头及响应体的完整读取时间：history、queue 和显存查询默认 15 秒，连通性探测保留 4 秒；超时中止本次读取，不自动重投生成任务。生成 POST、媒体上传与长流不套此短预算。2026-10-22 的交付保护、服务器绑定、去重页状态、角色编辑及安装回退优化统一记录于[可靠性计划](./plans/2026-09-08-comfyui-reliability.md)，本阶段待用户验收。

图片／音频及使用图片生成的动画、全景、批量入口同样区分“远端完成”和“已保存回填”：通过派生守卫并成功保存后，才按原 promptId 清理待续任务。保存失败或画布变化保留原任务，“继续保存”只续取结果；真实交付中阻止重复续取。交付活动仅在内存跟踪，应用重启后待保存任务保持可恢复，不将旧产物写入已切换的项目或新节点。

普通项目和新项目的视频节点在识别到原 ComfyUI 视频后自动取回，下载或落盘时显示「保存中」。保存中断后，可从原节点继续取件。两种项目都优先使用已登记的原服务和文件描述，缺少文件描述的旧回执按原 promptId 查询历史。新项目在开始下载前登记整批输出，只要原服务仍保留这些文件，清空历史后也能继续保存。

启用任务后显存释放时，新项目的图片、视频和音频任务在首次登记远端输出，或在原任务历史明确记录执行错误后，按当前设置后台释放本机空闲显存。队列仍有任务、队列状态不完整、服务位于远程主机、任务被中断或仅续存已登记文件时均跳过。视频保存与回写可在释放请求结束前完成。

桌面验收（本次未运行测试，待用户验收）：分别在普通和新项目用同一已绑定的视频工作流生成。ComfyUI 显示成功后，观察节点的「保存中」，确认保存后同一节点播放新视频且转圈消失。再用一条任务验证保存异常：在 ComfyUI 成功前让 AI Canvas 的项目目标盘暂不可写，待节点显示「继续保存」后恢复写入，点该按钮并确认原节点播放本次成片、ComfyUI 未新增任务。等待期间切换画布，确认视频不会回填到另一张画布。

## 3. 数据模型

### RefMod 角色参考包

资源库新增独立的角色参考包目录，复用 `comfyFetch` 从所选服务器的节点定义读取精确文件名；可选描述接口只摘取展示字段，丢弃本地路径。`comfyRefmodService.ts` 管理三类普通加载器 schema，`comfyRefmodWorkflow.ts` 校验并修改提交副本，`comfyRefmodNodeService.ts` 统一资源库与拖放的画布写入守卫。

提示词入口位于 `@ → ComfyUI`，分「工作流输入」与「ComfyUI 角色」；工作流输入可筛选图片、视频、音乐和文本。角色引用以 `@refmod` 胶囊随提示词保存，槽位与强度在紧凑设置中编辑，删除胶囊即取消该引用，提示词下方不再常驻大面板。资源库／拖入的手工绑定可从「已绑定」列表编辑；多加载器或没有安全空槽时，可逐包明确目标后统一校验写入。两类引用共同校验占槽，保持各自生命周期。目录只在角色选择或编辑时读取，手动刷新仅强制当前请求；核心加载器先返回，可选描述后台补齐，生成仅重读核心声明。视频提交前提取并移除标记，与节点上的手工绑定去重，冲突拒绝提交；普通图片、音频和文本入口拒绝未解析标记，不把模型引用当作普通素材上传。

| 加载器 | 绑定与强度 |
|---|---|
| 原版 `MiniMaxH3RefModsLoader` | 最多八槽，逐槽文件与强度按实际节点声明校验 |
| Francky `H3RefModLoader` | 单槽，使用插件声明的视觉／音频权重，不能把不同插件的同名文件混用 |
| Lab `H3RefModLabLoad` | 单槽、独立格式；组合权重沿用原工作流 Combine 节点，不伪造加载强度 |
| Fantastic `MiniMaxH3RefModStack` | 专有 JSON 暂不自动改写，在 ComfyUI 中完成选择 |

节点的 `comfyRefmods` 保存服务 ID、端点指纹、格式、相对文件名、加载节点及槽位；运行前重新读取目录，服务删除、地址变更、文件缺失、链接输入或槽位冲突均失败关闭，不沿用默认服务器。显式槽位选择才可替换原有普通值，拖入只分配空槽或同一文件槽；未选择时保留原工作流。角色卡关联去除槽位与覆盖授权，资源库只保存元数据、不复制模型文件。已补充回归测试源码，本次未运行测试，待 Tauri 桌面验收；完整范围与步骤见 [RefMod 接入计划](./plans/2026-10-22-comfyui-refmod-library.md)。

工作流定义见 [types/index.ts](../src/types/index.ts)：

| 字段 | 说明 |
|------|------|
| `id` | 手动导入是 `wf-<随机>`，内置工作流是固定的 `builtin-*` |
| `category` | `ai-text` / `ai-image` / `ai-video` / `ai-audio` |
| `fileName` | 原始文件名，列表里显示用 |
| `fileContent` | **API 格式** JSON 字符串，执行时解析的就是它 |
| `editableContent` | **界面格式** JSON，只用于在 ComfyUI 里打开时保住节点布局 |
| `ioNodes` | 识别出的输入/输出节点，`{ nodeId, title, type }` |
| `defaultNodes` | 各类型的默认 IO 节点，`type → nodeId` |
| `serverId` | 可选服务器绑定；恢复任务使用提交时保存的实际地址 |

两种 JSON 格式不能混用：

- **API 格式**（ComfyUI 里「导出 (API)」）形如 `{ "105:104": { class_type, inputs, _meta } }`，是提交给 `/prompt` 的格式；
- **界面格式**（「导出」）形如 `{ nodes: [...], links: [...] }`，带坐标和连线，只有它能在 ComfyUI 画布里还原布局。

两者都有 16 MiB 上限，前端 `validateSavePayload` 和 Rust `parse_workflow_save_payload` 各校验一次。

状态存在 [store.workflows.ts](../src/store/store.workflows.ts) 的 `workflows` 里，增删改都同步落 `fileService.saveWorkflow`（IndexedDB）。

### 3.1 本地工作流参数浮层（2026-11-01）

已实现，待用户验收。选择本地工作流后，节点对话框增加与云工作流同样的参数浮层；原尺寸、视频、语音及 H3 专用入口保留。RH 和本地参数标题旁统一显示 `C#节点号`，例如 `C#202`、`C#235`，与画布节点编号区分。同名参数按节点和字段分别编辑，常用尺寸、比例、时长、步数、数量、CFG、重绘、种子、采样器和调度器置顶；比例卡片、滑块、下拉、开关复用现有控件。

本地浮层从现有 API 图提取标量，只在打开时读取所绑定服务器的 `/object_info/{class}` 声明，类型、枚举和范围以目标节点为准；声明仅在内存短暂缓存，不进入工作流记录。桌面端复用 `comfyFetch` 原生代理及短查询超时，切换图或服务器忽略过期加载结果。连接失败可重试，不回落另一台服务。正面／默认正文及媒体继续由对话框注入，已识别的负面文本可独立配置；连线、复合输入、路径、凭据及 RefMod 专用输入不作为普通可写字段。

已识别为由单个原版 `ResolutionSelector` 控制宽高的 H3 视频工作流，会在参数浮层显示预计生成宽高。预览读取本次选定的比例、面板覆盖值和工作流对齐倍数。`9:16`、32 像素对齐的内置 H3 中，长边 `480` 和 `832` 分别显示 `288 × 480` 和 `480 × 864`。尺寸控制链无法确认时保留现有参数显示。成片尺寸以视频元数据为准。

本次修改值以 `comfy-param::编码节点ID::编码字段名` 保存于已有节点 `workflowInputs`，与原 `@` IO 赋值隔离，不增加数据库版本。除下述数字种子默认随机外，未修改字段继续沿用原工作流及现有通用设置；明确修改的字段在图片／视频通用参数注入后应用，音频沿同一入口应用，仅改本次提交副本。提交前重新读取已修改字段及默认随机种子所属类型的声明，拒绝失效字段、越界、非法枚举、非安全整数和与显式文本 `@` 的重复赋值；连线不覆盖。H3 显存专用预设仍保持其保护边界，冲突时提示恢复该字段或关闭相关专用设置，不静默撤销预设。失效覆盖可在浮层清理，单项可恢复默认。该入口不改变工作流内部批量和既有产物接收规则。

**种子模式（2026-11-02，已实现，待用户验收）**：本地 ComfyUI、RunningHub 工作流与声明式工作流 API 的数字 `seed`／`noise_seed`／`random_seed` 默认每次新生成随机；每个 `C#` 节点分别保存模式与固定值。已有明确填写的节点数值覆盖保留固定，包括 `0`；导入图中的原始种子不代表已选择固定。切到「固定」后可编辑数值，骰子按钮随机填入一个固定值，恢复默认回到随机。随机模式只保存标记，打开面板、切到随机和继续查询均不抽值；新请求在上传与提交前转为真实范围内的非负安全整数，兼容旧 `-1` 标记，不把标记或负数传给服务端。没有声明上限时随机采用非负 31 位子集（声明下限更高时使用该下限），已有更大的固定安全整数仍可使用。枚举、普通文本和连线沿原合同；本地被裁掉的空可选媒体分支不再应用其默认随机赋值。Qwen 专用语音面板已有的模式、固定值及抽卡继续由原入口管理，不再叠加通用默认随机；明确的通用数值覆盖仍保持优先。声明不可读或范围没有安全整数时提交前报错，不改原工作流，也不为续查重投任务。实现入口为 `workflowSeed.ts` 及三类工作流的既有参数与请求构造入口；未新增数据库字段。

显式修改尺寸相关字段后，图片结果优先通过原生代理读取产物文件头更新画布宽高，避免继续使用旧通用尺寸；读取失败保留原有尺寸估计，不重新提交任务。

发版前复核补齐 DynamicCombo（例如 `task.text`）的正文保护，RH 已绑定默认字符串正文不再重复显示为普通参数；本地未设默认时也不把已确认的负面／共用文本当作正面占位符。参数面板加载状态按请求身份派生，生成任务可取消的声明请求只在成功后共享结果，避免同步 Effect 级联更新和取消影响 UI 请求。新增参数标签、提示词用途及提示文案同步英／日／韩语言。

已确认的范围限制：本地 `batch_size` 等内部批量大于 1 时，现有接收与恢复仍只接收首份产物，浮层现已明确提示其余需在 ComfyUI 查看；完整多产物回填及恢复尚未实现。缺少连线或未支持节点的提示词用途仍为未判定；超过 JavaScript 安全整数范围的种子覆盖会拒绝，不静默损失精度。参数按节点分组及搜索可作为后续界面优化。

源码入口：[参数合同](../src/types/comfyWorkflow.ts)、[识别与覆盖](../src/services/comfyWorkflow/comfyWorkflowParameters.ts)、[执行](../src/services/comfyWorkflow/comfyWorkflowService.ts)、[共用浮层](../src/components/nodes/shared/CloudWorkflowParamSelector.tsx)、[本地字段](../src/components/nodes/shared/ComfyWorkflowParameterFields.tsx)。回归源码覆盖默认正文隐藏、语音子字段保护、负面与共用提示词保护、取消请求隔离和内部批量提示；最终前端门禁以推送钩子与对应 CI 的实际结果为准。桌面及真实 ComfyUI 验收待补。

桌面验收前置：准备已启动且已绑定的 ComfyUI，导入包含两个采样器及分辨率选择器的 API 图。打开本地图像／视频节点的参数入口，核对 `C#202` 与 `C#235` 各自的步数，按所选服务器实际声明显示比例、分辨率、采样器及调度器选项；默认正文和参考图不重复列出，负面文本按用途识别保留。分别修改两处步数、CFG=0、开关=false、尺寸或百万像素，重开应保留覆盖；生成后在服务端核对对应节点值及原图未变，恢复默认应清除该字段覆盖。检查原尺寸入口与新字段同时设置时新字段优先，音频自定义参数同样生效。异常回归：断开服务后重试、绑定服务器删除／换址、字段改成连线、删除节点、非法枚举／数值、显式 @ 冲突、H3 专用设置冲突、切换节点／项目、生成期间禁用及深浅主题。回滚可撤销本节源码改动并清理节点中该命名空间的覆盖，保留原有 IO 赋值。

种子桌面验收：在上述双采样器图及含数字种子的 RH／声明式工作流中，未设置覆盖时应显示「随机」。连续新生成两次，在服务端核对每个种子均独立落入真实范围；切固定为 `42`、`0`，重开面板及应用后应保留，连续生成仍使用固定值。点击骰子应填入固定值，再点当前「固定」不得复原数值；恢复默认应回到随机。停止本地查询后继续查询应只取回原任务，不能重新提交或抽种子；检查原工作流、枚举和连线不变。异常项包括超出安全整数、越界、小数、不可用范围、读取声明失败，以及空可选媒体分支裁剪。已补服务和组件回归源码；本次未运行测试，待用户验收。

## 4. 工作流从哪来

### 4.1 手动导入

工作流管理面板（设置 → ComfyUI → 管理工作流，或画布右键菜单）选 `.json` 文件，解析成功后即时识别 IO 节点并预览。**必须是 API 格式**，导入界面格式的文件会因为识别不到 `class_type` 而一个 IO 节点都认不出来。

已导入的 ComfyUI 工作流可通过卡片标题旁的「重命名」修改显示名称。输入后点击「保存」或按 Enter，按 Esc 可取消。已有画布引用和默认节点设置会继续关联同一个工作流。在已打开的 ComfyUI 标签页保存节点与布局时，工作流库会沿用当前名称。

### 4.2 内置工作流播种

[builtinWorkflows.ts](../src/services/builtinWorkflows.ts) 内置了 6 个 MiniMax H3 视频工作流（普通/Turbo 图生视频、3 个 PDD，以及 12GB 极速图生视频）、DLSS5 图片与视频材质增强各 1 项、2 个 AuK、3 个 Qwen3 和 2 个 Breeze TTS 2 音频工作流，共 15 项。每项可独立声明分类，未声明时保留视频分类。API JSON 位于 `src/assets/comfyWorkflows/`，界面格式放在同级 `ui/` 里；打包仅包含仍在内置目录中的资源。

**H3 旧模板退役（2026-11-03，已实现，待用户验收）**：按用户要求移除 MiniMax H3 文生视频、文生视频（Turbo 加速）、参考生视频、参考生视频（Turbo 加速）四项。它们不再播种或由“重置内置工作流”恢复；加载和重置复用既有退役清理机制，只按四个固定内置 ID 移除已有记录，用户手动导入的独立 ID 副本保留。旧 JSON 保留作兼容回归样本，已从内置资源打包中排除。

桌面验收：运行新版后重新打开工作流管理，确认四项消失，其他 H3 图生/PDD、图片与音频工作流以及同名手动导入副本仍保留；再次启动不应补回。可在临时数据环境点击“重置内置工作流”确认仍只有 15 项内置定义，避免覆盖日常已修改的模板。回归入口为 `tests/services/builtinWorkflows.test.ts` 和 `tests/store/workflowsPersistence.test.ts`；本次未运行测试，待用户验收。回滚撤销本次退役声明与注册变更；已清理的原内置定义需手动重置恢复，原记录的用户修改不由重置恢复。

**DLSS5 材质增强**

两项来自 `DLSS5_图片材质增强_工作流.json` 与 `DLSS5_视频材质增强_工作流.json`，分别注册为 `builtin-dlss5-image-enhance`（`ai-image`）和 `builtin-dlss5-video-enhance`（`ai-video`）。默认素材入口均为节点 1，无提示词入口；通过图片或视频引用提供待增强素材。图片模板的 `example.png` 清空，避免依赖示例文件。编辑图保留原布局、说明和增强参数；API 图移除说明节点、上传按钮与视频预览控件。

两项均采用 `DLSS5Settings → DLSS5EnhanceImages`，保留原始 1x、Natural、强度 1、结构强度 1.5、皮肤强度 2、自动蒙版和 M 档配置。图片通过 `SaveImage` 输出；视频采用 `VHS_LoadVideo → DLSS5EnhanceImages → CreateVideo → SaveVideo`，原音轨仍从加载节点连接到合成节点。默认整段加载、24fps、10-bit 合成，画布帧率控件沿既有规则覆盖合成帧率；应选择与源视频一致的帧率，避免变速与音画不同步。目标 ComfyUI 需提供 DLSS5 自定义节点及其运行环境、VideoHelperSuite 和图中的原生视频节点，内置模板不会安装这些依赖。

按固定 ID 增量播种，不覆盖已有工作流或恢复用户已删除项；可通过“重置内置工作流”手动恢复。验证入口为 `builtinWorkflows.test.ts`，覆盖增量播种、分类与默认输入、API/UI 连线、增强参数、素材注入和结果解析；真实增强效果与硬件兼容性仍需目标 ComfyUI 验收。回滚撤销本批注册、四份资源、测试和文档补丁；已播种的两条用户工作流记录可单独删除。

本次接入验证：内置工作流、默认输入、媒体路由、图像/视频参数、编辑打开、工作流持久化及模型选择器共 8 个测试文件、145 项通过；应用和测试类型检查、定向 ESLint、严格 UTF-8 与 JSON 检查通过。未启动 ComfyUI 或执行真实增强，未更新已安装应用。

| AuK 工作流 | 默认输入 | 输出 |
|---|---|---|
| 文生语音（`builtin-auk-tts`） | 输入朗读正文，提交时与面板声音描述组合到节点 4 的 `instruction` | FLAC |
| 参考音频与声音克隆（`builtin-auk-voice-cloning`） | 节点 10 的 `task.text`：要说的台词；节点 7 的 `audio`：通过 @ 或连线提供的参考音频 | MP3，V0 |

AuK 资源来自提供的 `AuK-文生语音.json` 和 `AuK-参考音频与声音克隆.json`；界面格式原样保留布局，执行图移除说明节点，并按节点声明转换控件和连线。依赖 ComfyUI-AuK 与 `SaveAudioAdvanced`，原模型选择为 `auk_flash_w4a8.safetensors`、`qwen_omni_w4a8.safetensors`、`auk_vae.safetensors`。模型和节点仍需在目标 ComfyUI 安装；内置工作流不会安装或启动它们。

资源保留原工作流 3 秒、种子 42 等参数。语音参数面板可覆盖本次生成时长；未设置时采用图中的时长。克隆前必须通过 @、连线或显式音频输入提供参考语音，缺少参考时在上传与提交前报错，不使用图内示例文件。`task.text` 与保存节点的 `format.quality` 使用 ComfyUI DynamicCombo 的点分隔输入格式。

验证入口：`builtinWorkflows.test.ts`、`audioSpeechSettings.test.ts`、`comfyWorkflowAudioIO.test.ts`、工作流编辑与保存回写测试。网络由测试替身模拟，未启动 ComfyUI 或执行真实生成。源码回滚撤销对应改动即可；已添加到用户工作流库的两条记录可由用户单独删除，既有视频工作流不变。

| Qwen3 工作流 | 默认输入 | 执行链路 |
|---|---|---|
| 01 原声1比1克隆（`builtin-qwen3-voice-clone`） | 节点 3 的 `target_text`：新台词；节点 1：参考音频 | ASR 转写参考语音，连接克隆节点的 `ref_text`，输出 FLAC |
| 02 文生语音抽卡（`builtin-qwen3-voice-design`） | 节点 1 的 `text`：新台词；`instruct` 保留图中的声音描述 | VoiceDesign 生成，输出 FLAC |
| 03 参考音频抽卡-支持方言（`builtin-qwen3-reference-voice-design`） | 节点 3 的 `target_text`：新台词；节点 1：参考音频 | ASR 与克隆生成源语音；节点 5 生成目标音色样本；SeedVC 转换后输出 FLAC |

三项均归 `ai-audio`，分别来自用户提供的 `Qwen3-TTS-01-原声1比1克隆.json`、`Qwen3-TTS-02-文生语音抽卡.json`、`Qwen3-TTS-03-参考音频抽卡-支持方言.json`。编辑图逐字节保留源文件，执行图按实际控件和连接转换，移除说明节点与 UI 专用控件。内置名称沿用原文件，不代表克隆相似度或方言效果已经验收。

运行依赖 [ComfyUI-Qwen-TTS](https://github.com/flybirdxx/ComfyUI-Qwen-TTS)；01、03 还依赖 [ComfyUI-QwenASR](https://github.com/1038lab/ComfyUI-QwenASR)，03 另需提供 `SeedVCVoiceConversion` 的节点包与模型。模型与插件由目标 ComfyUI 提供，内置不会安装它们。01、03 使用前须提供参考音频；原图的空输入不替换为机器上的示例文件。03 的目标音色样本正文和声音描述保留原值，默认台词只送入克隆节点，不同时改写音色样本。

Qwen 克隆台词使用精确字段 `target_text`，默认输入与显式 @ 均支持，保持 `ref_text` 转写连线。02、03 的声音设计节点在编辑图中设置了 `randomize`，默认每次提交换种子；01 的克隆种子、03 的克隆与 SeedVC 种子默认固定。语音面板可独立切换两条 TTS 链路的固定／抽卡模式。种子连线不被覆盖；无有效编辑图或旁路设置时默认固定，不改写持久化图。

Qwen 验证入口为 `builtinWorkflows.test.ts`、`audioSpeechSettings.test.ts` 和 `comfyWorkflowAudioIO.test.ts`，覆盖增量播种、API/UI 连线、参数映射、默认与显式引用、模拟音频结果、参数保存和抽卡种子；范围与回滚见[三项音频工作流接入](./plans/2026-09-15-qwen-audio-workflows.md)。未启动 ComfyUI 或进行真实生成；第 03 项 SeedVC 节点的安装、执行和听感仍需目标环境验收。

播种按 id **逐个记账**在 `localStorage` 的 `aicanvas.builtinWorkflows.seededIds`：

- 中途出错的那一批下次启动会重来；
- 用户删掉的不会自己长回来；
- 后续版本新增的会在下次启动自动补上。

### 4.3 从 ComfyUI 编辑后保存回来

见 [§11](#11-comfyui-编辑窗口与回写)。

### 4.4 语音参数面板

`AudioParamSelector.tsx` 复用现有弹层与主题控件；`services/ai/audioSpeechSettings.ts` 统一管理声音描述、引用状态和 AuK 参数注入。按可验证的单路 `AuKGenerateEdit → AuKInstructionEncode` 结构识别能力，支持直接指令或匹配模式的 `AuKInstructionBuilder`，不依赖内置工作流 ID。

- 纯文本：男声、女声、正太、萝莉、小女孩、小男孩。正太与萝莉使用动画风格描述，小男孩与小女孩使用自然儿童声音描述。
- 带参考语音：通过 @ 音频、@ 角色声音、连线或显式音频输入识别；隐藏声音类型，以参考音色为准。可添加、替换、移除引用，移除后恢复已保存的纯文本音色；本节点已有的生成结果不会自动成为参考。
- 参考语音工作流在模型选择器后显示「角色主声音」下拉，按本项目／全局角色分组，只列出有效主声音。列表使用统一主题的自定义弹层，每行可独立试听／停止，试听不改变选择；切换试听项、关闭列表或切换节点／工作流时释放播放器。选中后作为显式音频输入，编辑台词时保留；清空后恢复 @／连线参考。项目声音保留片段引用，全局声音使用持久化音频快照，之后更换角色主声音不会自动替换已选音频。
- 两种状态均提供五档语速描述与生成时长。AuK 没有合成速度倍率输入，滑块不承诺精确倍速；克隆调速描述写入编码指令，不写入朗读台词。时长范围为 1–3600 秒，滑块常用范围 1–60 秒，数值输入可设置更长时间。
- 不自动切换工作流。纯文本图遇到参考音频、克隆图缺少参考音频时提示切换或补充引用。显式音频输入优先，其次 @ 引用，再次连线；当前克隆图仅有一个参考音频入口。
- 节点保存 `audioSpeechSettings`，弹窗、快捷和批量生成均传入统一链路并记录输出历史。按已确认边界，继续沿用现有结构撤销语义，参数值不随画布撤销恢复。
- 普通厂商原生音色 ID、格式及倍率配置保持原语义；不把六类描述式声音伪装成厂商 voice ID。只改本次提交图，保留工作流库中的源图、采样配置和保存格式。

验证包括引用增删与失效、纯文本/参考面板结构、暗浅主题容器、参数序列化、快捷及批量传递、两类 AuK 请求与原图不变。主题结构检查不替代浏览器视觉验收，真实音色与语速需在目标 ComfyUI 试听。

本阶段验证：8 个定向测试文件共 114 项通过；前端类型、测试类型、定向 ESLint、差异与严格 UTF-8 检查通过。按确认结果保留现有画布结构撤销行为。

#### Qwen3 参数

三项 Qwen 工作流也复用该入口和参考管理。`qwenSpeechSettings.ts` 按实际节点与连接识别单路合成、ASR 克隆及 SeedVC 转换，不依赖内置 ID；`QwenSpeechControls.tsx` 渲染声明字段。默认值来自工作流，只有主动编辑才覆盖。

| 工作流 | 常用设置 | 折叠高级设置 |
|---|---|---|
| 01 原声克隆 | 参考音频、合成语言、固定／随机种子、生成 token 上限 | 克隆采样、仅提取音色特征、ASR 语言／提示词／规范化、模型运行选项 |
| 02 文生抽卡 | 六类声音预设、自定义音色描述、描述式语速、语言、抽卡／固定种子、token 上限 | 采样与模型运行选项 |
| 03 参考抽卡 | 参考音频、目标音色描述；克隆和目标音色分别设置语言、种子及 token 上限 | 两组采样、目标音色样本正文、ASR、SeedVC 转换和模型运行选项 |

- 采样包含 Temperature、Top P、Top K 和重复抑制；运行选项仅开放图中已有的模型、设备、精度、注意力实现及卸载设置。VoiceDesign 仅支持 1.7B，不提供无法加载的 0.6B。
- Qwen 不提供精确生成秒数，`max_new_tokens` 是长度上限，过低可能截断。02 的语速写入声音描述；03 只引导目标音色样本语速，最终时长另受 SeedVC 长度倍率影响。01 沿用参考声音，不展示无效的描述式语速。
- 03 的新台词仍写入克隆节点；面板样本正文只改目标音色样本，显式 @ 样本正文优先于面板保存值。参考转写保持 ASR 连线。
- SeedVC 提供原图已有的音色强度、步数、CFG、参考秒数、基频调整、移调、长度倍率、种子、增益和峰值保护。用户编辑的转换参数提交前读取目标服务节点声明；声明不可用或数值超范围时明确报错，不推断未知范围。
- 参数保存在 `audioSpeechSettings.qwen[workflowId]`，切换工作流互不覆盖；“恢复此工作流默认参数”只清除此项覆盖。AuK 参数和既有快捷、批量及历史传递链路保持兼容。
- 弹层限高并可滚动，高级组折叠，下拉使用现有 Portal。实际组件独立预览覆盖暗浅主题、参考增删、种子模式、描述预设、转换开关、滚动和恢复默认；不等同于完整桌面应用或真实模型验收。

## 5. IO 节点识别

`extractComfyUIIONodes`（[comfyUIWindowService.ts](../src/services/comfyUIWindowService.ts)）扫一遍 API JSON，按 `class_type` 归类：

| 类型 | 匹配的 class_type |
|------|------------------|
| `image` | `LoadImage*` |
| `video` | `LoadVideo*`、`VHS_LoadVideo*`、`VHS_LoadVideoPath*` |
| `audio` | `LoadAudio*`、`VHS_LoadAudio*`、`RecordAudio*` |
| `prompt` | `CLIPTextEncode`、`*TextEncode`、`StringLiteral`、`PrimitiveString`、`ShowText`/`pysssss` |

类型规则没命中时还有一层兜底：节点的 `inputs` 里只要有名字含 `text` / `prompt` / `writing`，或名为 `instruction`（包括点分隔子字段），且值是非空字符串的输入，就算作 `prompt` 类型。`showAnything`、`PreviewAny`、`DisplayText` 这类展示节点排除在外 —— 它们的 `text` 是给人看的结果，不是提示词入口。

识别结果只是**候选清单**，用来在提示词框里 `@` 和在面板上标默认节点，不影响参数注入。

## 6. 默认节点 defaultNodes

工作流管理面板里点节点徽章可以把它设为该类型的默认节点（徽章变 ★）。

- 提示词：未显式指定 prompt IO 时写默认提示词节点；显式填写 prompt IO 时保持原来的逐节点赋值规则。
- 图片、视频、音频：直接在提示词里 @ 素材即可。同类按引用先后依次填写上传型 IO；有默认节点时优先填默认节点，其余按 IO 列表顺序；无默认设置也会自动匹配。
- 显式赋值的媒体槽优先保留。同一素材也出现在普通引用时不重复分配；其余普通引用继续填未显式赋值的槽。
- 无上传型输入或引用数量超过剩余槽数时，在上传和提交前报错，不静默丢弃素材。仅接受主机路径或已连线的输入不占用引用次序。
- 三种输出工作流（图片、视频、音频）均传递三类参考。ComfyUI 直接 @ 的引用优先于连线及参考面板；图片工作流的项目风格母图追加在直接引用后，并写明实际编号。RunningHub 和 workflow-api 沿用各自协议。

在 ComfyUI 里改完结构存回来时，指向已不存在节点的默认设置会被 `pruneDefaultNodes` 丢掉。MCP 可通过 `workflow_create` / `workflow_update` 的 `defaultNodes` 设置默认输入，详见 [MCP控制模块](./MCP控制模块.md)。

## 7. 执行链路

以视频为例，`executeComfyUIVideoGenerate` 的完整顺序：

1. **预存待续任务** —— 在提交之前写 `savePendingTask`（`submitted: false`），拿到 `prompt_id` 后才具备续查条件；
2. **解析工作流** —— 从 store 取 `fileContent` 并 `JSON.parse`，得到可改的 `workflowObj`；
3. **注入提示词** → `injectPromptsIntoWorkflow`；
4. **规划三类媒体槽位** → `injectMediaIntoWorkflow`，验证显式引用、可用槽及溢出；
5. **上传并回填** → 显式槽优先、普通素材顺序分配，保留上传子目录；
6. **清理空可选参考支路**，保留必填用途和原模板；
7. **查节点声明** → `resolveVideoParamSpecs`，只为需要校验的字段问 `/object_info/{class}`；
8. **注入视频参数** → `injectVideoParamsIntoWorkflow`；
9. **提交** → `POST /prompt`，拿到 `prompt_id` 后回填待续任务（`submitted: true`）；
10. **轮询** → `/history/{promptId}`，取到产物地址后返回；
11. 上层把产物下载保存进项目目录，写回节点。

注意 `submitComfyUIWorkflow` 这个名字有点误导：它只负责**构建** `workflowObj` 并返回，真正提交的是 `promptComfyUIWorkflow`。参数注入夹在这两步之间。

## 8. 注入规则

### 8.1 提示词

`injectPromptsIntoWorkflow` 分三种情况：

| 情况 | 行为 |
|------|------|
| 指定了默认提示词节点，且没 `@` 过提示词节点 | 只写这一个节点，写它第一个存在且是字符串的键（`text` → `target_text` → `prompt` → `string` → `value` → `instruction`）；无直接字段时查找同名的点分隔子字段 |
| 没有任何 `@` 赋值，也没默认节点 | 兜底猜测：遍历所有 `text`/`prompt` 输入，**只替换看起来像占位符的值**（长度 < 10 且不含空格，例如 `t-1`） |
| 有 `@` 赋值 | 只写被 `@` 命中且在 `ioNodes` 里的节点，其余保持原值 |

显式赋值仅处理 `prompt` 类型 IO，与默认输入共用 `text → target_text → prompt → string → value → instruction` 字段顺序；没有直接字段时，按输入顺序取第一个匹配上述名称的点分隔子字段（例如 `task.text`）。只写已有的字符串字段，保留连线。显式赋值无法找到可写字段时在提交前报错，不静默使用旧文本。

### 8.2 图片 / 音频 / 视频

媒体统一先上传到 ComfyUI 的 `/upload/image`（ComfyUI 只有 `/upload/image` 和 `/upload/mask` 两个上传路由，前者不校验扩展名，音频视频同样走它），再把返回的文件名写进节点：

| 类型 | 写入的输入键 |
|------|-------------|
| 图片 | `image`（并同步 `upload` 字段） |
| 视频 | `video`，没有就试 `file`（核心 `LoadVideo` 用的是 `file`） |
| 音频 | `audio`（并同步 `upload` 字段） |

上传输入支持已有的字符串或 null/undefined 空值，保留连线。显式引用未解析或指定不可上传输入时先报错；主机路径加载节点在自动分配时跳过。三类媒体统一保留上传返回的子目录。

用户带来普通参考媒体时，`injectMediaIntoWorkflow` 会返回分配后仍空缺的上传槽。提交前沿这些槽的下游连接检查，只在终点均为可选输入时摘掉支路，避免误用模板旧素材。纯显式赋值保持其余非空输入，完全不传素材时也保留模板已配置的文件。

提交前还会统一检查图片、视频和音频上传节点。导入工作流把未选择文件保存为 `null` 或空字符串时，若该节点只连接到 autogrow 槽或 `/object_info` 声明的 `optional` 输入，会自动移除空连接与无用支路；必填连接、独立终点和无法确认的结构保持不变，避免为了绕过空素材而破坏工作流主体。这项清理适用于所有本地 ComfyUI 工作流，不依赖特定自定义节点名称。

### 8.3 图片尺寸

`injectDimensionsIntoWorkflow`：`mapImageDimensions(imageSize, aspectRatio)` 把画质档位当**短边**（`720p`=720 / `1K`=1024 / `2K`=2048 / `4K`=4096）按比例算另一边，然后写进所有 `width`、`height` 都是数字的节点，外加 ResolutionSelector 类节点的 `aspect_ratio` + `megapixels`。

### 8.4 视频参数

`injectVideoParamsIntoWorkflow`（[comfyWorkflowService.ts](../src/services/comfyWorkflow/comfyWorkflowService.ts)）按**输入名**匹配，不按 IO 节点过滤 —— 分辨率、帧率、帧数都在 latent / 合成节点上，用户不会去 `@` 它们。

认的字段是照着 ComfyUI 核心（`comfy_extras`、`comfy_api_nodes`）和常用插件的节点定义列的：

| 参数 | 输入名 | 典型来源 |
|------|--------|---------|
| 帧数 | `length` | Wan / Hunyuan / Mochi / LTXV 的 latent 节点（要求同节点有数字 `width`/`height`） |
| | `num_frames` | WanVideoWrapper 全家、`WanTrackToVideo` |
| | `video_frames` | `SVD_img2vid_Conditioning` |
| | `frame_count`、`frames` | VHS 等 |
| 帧率 | `fps` | `CreateVideo`、`SaveWEBM`、SVD |
| | `frame_rate` | `LTXVConditioning`、`VHS_VideoCombine` |
| 时长 | `duration`、`duration_seconds` | MiniMax、Kling、Vidu、Pixverse、Sora、Veo 等 API 节点 |
| 尺寸 | `width` + `height` | 任意同时是数字的节点 |
| | `aspect_ratio` + `megapixels` | `ResolutionSelector` |
| | `aspect_ratio`（纯 `16:9`） | API 节点 |
| | `resolution`（`720p` / `1920x1080`） | API 节点 |

几条关键规则：

- **只写数字**。连线过来的值是 `["3", 0]` 这样的数组，跳过 —— 写进去会把连接冲掉。
- **秒数节点优先**。先扫一遍 `PrimitiveFloat` / `PrimitiveInt` 且标题匹配 `duration|时长|秒` 的节点，写秒数。一旦命中，**帧率就不再注入** —— 这类工作流自己按秒算帧，帧率是算式里的常量，再去改它只会让时长对不上。内置的 MiniMax H3 工作流正是这种结构，所以在它们上面调帧率是不生效的。
- **显示与提交使用相同的默认时长**。未保存秒数和帧数时均为 5 秒；显式选择 3 秒就提交 3 秒。旧节点已有帧数时继续兼容换算，界面不再凭空补 77 帧显示成 3 秒。
- **分辨率是长边**。`mapVideoDimensions` 把分辨率数值当长边（和图片的短边语义相反），按比例算另一边并对齐到 8 —— ComfyUI latent 和多数视频模型都要求边长是 8 的倍数。
- **`length` 要同节点有 `width`/`height`** 才写，避免误伤其他节点上同名的 `length` 参数。

刻意**不碰**的字段：

- `LoadVideo` 系列的 `custom_width` / `custom_height` / `force_rate` / `frame_load_cap` —— 那是处理输入素材的参数，写进去会把用户传的视频改掉（按 class_type 整个节点跳过）；
- 裁剪类节点（class_type 含 `slice`/`trim`/`cut`/`crop`）的 `duration` —— 那是截取长度，不是出片时长；
- `target_width` / `final_width` 这类图像拼接工具节点的尺寸参数 —— 语义太杂。

### 8.5 combo 字段的可选值校验

节点参数与 RefMod 目录统一使用 `comfyInputSpecs.ts` 解析官方旧式 `[选项数组, 配置]` 和显式 `["COMBO", { "options": [...] }]`。不读取声明中的任意远程路由、不展开动态分支；具体字段继续检查枚举值类型、目录上限和文件名合法性。

`aspect_ratio`、`resolution`、`duration` 大多是 combo，各节点的可选值都不一样（Kling 只给 `720p`/`1080p`，Vidu 给 `360p`/`540p`/`720p`/`1080p`；时长有的是 `[5, 10]` 有的是 `["5s", "10s"]`）。写一个节点不认识的值，ComfyUI 会判整个任务非法直接拒掉 —— 那比「设置不生效」更糟。

所以这几个字段先问 `GET /object_info/{class_type}`（单节点查询，不是拉几 MB 的全量表）拿到可选值再写：

| 字段 | 挑法 |
|------|------|
| `aspect_ratio` | 找 `16:9` 或 `16:9 (…)` 开头的那一项 |
| `resolution` | 按长边像素挑最接近的一档；`1920x1080` 这种写法还要求朝向一致 |
| `duration` | 挑最接近的可选值（选 9 秒而节点只给 5/10 → 退到 10）；纯数字型的按声明的 `min`/`max` 收边 |

结果按 `baseUrl + class_type` 缓存 30 秒，一个工作流通常只命中一两个节点。**问不到就一律不写**，退回原来的行为 —— ComfyUI 没连上不会导致把任务写崩。

### 8.6 未填充的可选媒体分支

提交副本中，`pruneUnfilledOptionalMediaBranches` 检查识别出的图片/视频/音频上传节点：文件值为 null、undefined 或空白时，只清理能够确认属于可选输入的分支。可选关系来自节点声明或支持的可选槽结构，不按用户提示词猜测。

必填连接、独立终点、非空文件名和无法识别的结构保留，让服务端给出真实错误；不会删除保存的工作流定义，也不能把缺失模型或必填素材问题变成成功。该逻辑与默认 ★ 输入、显式 @ 注入配合，详细步骤见[说明书 13.10](../site/manual.html#comfy-progress)。

## 9. 结果取回

音频实时生成与断点续查只接受音频或既有兼容的视频容器，不再将封面、波形等图片当作音频交付；只有图片结果时保留原任务并提示缺少可识别输出，不重投生成，也不新增音轨提取。

`/history/{promptId}` 的 `outputs` 结构各节点并不统一，[comfyOutputs.ts](../src/services/comfyWorkflow/comfyOutputs.ts) 两层兜底：

1. **按已知键名**：图片 `images`/`image`，视频 `videos`/`video`/`gifs`，音频 `audio`/`audios`；
2. **按扩展名**：键名认不出时扫描其余键，按 `.mp4`/`.png`/`.mp3` 这类扩展名认领。

找到后拼成 `{baseUrl}/view?filename=…&subfolder=…&type=…`，缺省类型按 `output` 处理。视频只认视频扩展名，`videos` / `video` / `gifs` 也必须逐项匹配；PNG、WebP 和 GIF 预览不能当成成片。`SaveWEBM`/`SaveVideo` 即使把 `.mp4` / `.webm` 挂在 `images` 下也能识别，但不会被图片流程认领；图片和音频已知键排除明确跨媒体的文件，保留无扩展名及未知扩展名的旧兼容。图片、视频和音频统一先选显式正式 `output`，再兼容缺省类型的旧结果，最后才接受 `temp` / `input` 预览。仍保留调用方指定的媒体类型优先级与单结果交付，实时生成和任务恢复共用相同规则。

文件描述只保留经过清洗的 `filename/subfolder/type`，拒绝空文件名、绝对路径、目录穿越、控制字符和无效字段；目录类型只允许 `output/temp/input`。自定义节点将相对目录写进 filename 而未提供 subfolder 字段时，拆为目录与文件名；显式 subfolder 优先，空目录仍表示根目录，避免重复拼接或猜错原生取件位置。路径先规范化前置 `./` 再检查盘符或协议；无效首项不会阻塞后面的有效文件。保留原服务的反代前缀、官方目录注解和 BLAKE3 资源标识。格式识别不代表 WebView 支持解码 AVIF、EXR 或某种视频编码。

取得文件后立即把清洗后的描述与 `save_pending` 保存到原任务；“继续保存”优先从任务原地址重建 `/view` 续取，不要求 ComfyUI 历史仍在。旧记录没有有效文件描述时仍查询 history。下载失败保留原任务和脱敏原因（如 HTTP 状态、目录权限），节点与提示词窗口复用恢复提示，保留终止入口；重试不提交 `/prompt`。文件被删除、覆盖、临时目录清理或原服务被替换后，文件位置不能保证原内容仍可恢复，失败也不自动换取其他输出节点。

2026-10-18 远端视频交付修正已实现，待用户桌面验收：项目视频通过原生流式下载，并在临时文件发布前读取有界容器头，拒绝空文件、错误页和图片预览；完整长度仍由传输层核对，不要求本机解码器支持。普通原生完整下载拒绝未请求的 HTTP 206 分段响应。下载失败保留原任务 ID，暂停卡片持续展示固定分类后的落盘原因，不保存原始异常、路径、正文或凭据；重试只取回原结果。

本次未运行测试。后续用户反馈将现场原因定位为目标 Mac 播放器不支持 AV1 编码，更换输出格式后恢复；该结论来自用户反馈，未在助手环境复现，不能归因为下载失败。播放错误分类见[画布与项目模块](./画布与项目模块.md)。验收以 Mac Tauri 连接 Windows ComfyUI 为主：准备有效项目保存目录和远端视频工作流，完成生成后确认 Mac 项目目录有非空视频、节点可播放且重启后保留；含图片/临时视频预览与正式视频时应取正式成片。下载中断、空内容、HTTP 200 错误页或未请求的 206 应保留重试入口并显示原因，恢复后重试不得新增 `/prompt`。回归项目切换、原本地 Windows 生成及图片/音频下载。回归入口：`comfyOutputs.test.ts`、`comfyTaskRecovery.test.ts`、`fileServiceDownload.test.ts`、`videoTaskStatus.test.tsx` 和 `file_transfer::tests`。Rust 检查由用户在 `src-tauri/` 执行 `cargo test file_transfer::tests`、`cargo check`；回滚撤销本段及对应源码/测试补丁，无数据库或权限迁移。

轮询节奏：**3 秒一次，最多 1200 次（1 小时）**。当 history 带 `status` 时，必须等到 `completed=true` 或 `status_str=success` 才交付输出；明确 `completed=false` 时仍等待。没有 `status` 的旧兼容服务仍按已有输出判断。失败信息从 `status.messages` 里倒着找 `exception_message` / `error` / `message`，找不到就报「ComfyUI 执行失败」。明确成功但取不到目标媒体标为 `output_unavailable`，保留回执并说明检查输出类型和文件输出节点；不会冒充远端执行失败而解除重复生成保护。仅通过 WebSocket 发送二进制图片、未返回文件的工作流不在 history→view 取件范围，需要添加 SaveImage、PreviewImage 等文件输出节点；不把任意进度预览当最终结果。

本次依据：[官方服务接口](https://docs.comfy.org/development/comfyui-server/comms_routes)、[官方 API 取件示例](https://github.com/Comfy-Org/ComfyUI/blob/master/script_examples/websockets_api_example.py)、[服务端文件读取](https://github.com/Comfy-Org/ComfyUI/blob/master/server.py)、[目录注解](https://github.com/Comfy-Org/ComfyUI/blob/master/folder_paths.py)和[纯 WebSocket 输出示例](https://github.com/Comfy-Org/ComfyUI/blob/master/custom_nodes/websocket_image_save.py)。[子目录问题 #12437](https://github.com/Comfy-Org/ComfyUI_frontend/issues/12437)与[历史持久化请求 #15965](https://github.com/Comfy-Org/ComfyUI/issues/15965)提供相关个案，不能据此认定用户现场根因或声称官方已经修复。

2026-11-04 回填兼容改动已实现，自动检查结果见本版发布计划；真实模型及桌面验收仍待用户验证。验收前准备可写项目目录、带子目录的文件输出工作流及旧的待保存任务：生成后应回填正确媒体，保存失败应显示脱敏原因；保留输出文件但清空服务历史后继续保存，应仍从原服务取件且不新增生成任务。再验证 temp 输出、403/404、下载取消、项目切换、画布修改、新尝试替代旧尝试及旧任务无文件描述的历史查询。纯 WebSocket 工作流应明确提示并保留原回执；同一节点只显示一套恢复控件且仍可终止。回归源码入口：`comfyOutputs.test.ts`、`comfyTaskRecovery.test.ts`、`nodeCriticalInteractions.test.tsx`、`mediaTaskStatus.test.tsx`、`generationServiceReplicaLease.test.ts`。无数据库或权限迁移，回滚撤销本批源码与文档补丁；新增文件描述字段可由旧逻辑忽略。

### 9.1 显存释放边界

- `/history` 记录清理与 GPU 显存释放是两回事；本项目不会通过删除 history 来“清显存”。
- “卸载模型”发送 `{ unload_models: true, free_memory: false }`；“完全释放”发送 `{ unload_models: true, free_memory: true }`。后者还会清执行缓存，下次生成需要重新加载模型。
- 自动释放前会查询 `/queue`；只要存在运行中或等待中的任务就跳过，避免一项任务结束时影响同一服务上的其他任务。
- 手动释放是整台 ComfyUI 服务级操作，允许用户针对已配置服务器主动执行；共享服务器上使用前须确认不会影响其他调用方。
- 常规连续生成建议保持默认智能缓存。只有显存需让给其他应用、工作流切换后长期占用或特定节点确有缓存异常时，才考虑卸载或完全释放；这不是每次 API 调用的必要步骤。

## 10. 断点续查

`savePendingTask` 在提交前落盘，`taskId` 留空、`submitted: false`；真正发送 POST 前标记提交结果待确认，拿到 `prompt_id` 后先按原尝试保存 ID 和实际服务器地址，再处理本地中止。明确拒绝可以结束本轮；连接中断、超时、5xx 或中止本地等待不能证明远端未接收，复用 `submit_unknown` 和人工确认解除入口保留防重记录。只有已记录 ID 的任务才能由 [pollManager.ts](../src/services/pollManager.ts) 继续查询；没有收到 ID 的请求仍不能自动找回，也不会自动重新提交。

终止入口区分“远端已结束”和“只停止本地等待”。优先使用原子的 job cancel API，并核对队列；旧服务只允许按 ID 删除排队项并再次核对，不调用可能忽略 `prompt_id` 的全局 `/interrupt`。目标仍运行、排队或无法确认时保留记录，不显示远端已终止。旧版运行任务需在 ComfyUI 原页面终止，随后继续查询或核对结束后解除本地限制。

- history 请求连续失败或查询达到一小时上限：保留任务并标记 `comfyRecoveryState=disconnected`。图片/音频沿用 `ComfyPendingError` 和“继续查询”；视频复用暂停状态与“重试”入口，续查复用原 ID，不再次生成。
- history / queue 返回 HTTP 401 或 403 时，首次即暂停并显示固定的鉴权或访问权限原因；不消耗普通断线的重试轮次，不读取上游错误正文。待续记录只保存归一化的 `comfyQueryHttpStatus`，重开项目不自动盲查，用户修复权限后手动重试仍查询原任务，不新增 `/prompt`。
- 取消前先标记 `cancel_pending` 并停止本地等待。远端取消得到成功响应后清理；请求失败保留记录和重试入口。重开项目不会自动再次发送取消请求。
- 视频远端完成后仍保留任务，直到文件保存与节点回填成功才清理；完成入口同时删除同一任务记录并通过 Store 清除节点暂停标记，ComfyUI 续查交付复用此入口，避免视频已回填却残留“查询已暂停”。不能仅凭节点上已有视频清理任务，旧任务完成通知也不得清除另一轮暂停任务。下载失败或派生守卫过期时暂停，点击“重试”只续取原任务。保存期间退出应用，重开项目后等待用户重试，不自动查询。明确执行失败、连续确认 history/queue 都不存在以及节点删除正常清理。旧控制器退出或旧取消回执不得删除新任务。
- 恢复下载回填须复核任务、项目和 canvas derivation guard；项目或画布已变化时保留任务供再次查询。
- 本轮尚未交付时继续保留播放器中的上一轮视频，不能将其视为当前任务已成功。暂停卡片区分查询中断/超时、结果已生成但尚未保存或回填、画布/项目变更和已脱敏的下载错误，均只重试原任务，不新增生成。2026-10-20 完成状态同步与原因提示已实现，待用户桌面验收；本次未运行测试、类型检查或构建，提交时按仓库钩子执行改动文件的定向 ESLint。验收：保留上一轮视频再运行本地 ComfyUI，暂停后重试应取得本轮视频并清除提示；下载失败继续保留旧视频和原任务；取回时切换项目/修改画布须显示对应原因，恢复条件后重试不新增 `/prompt`。
- 视频节点的暂停重试入口覆盖在预览区内，复用生成遮罩；暂停原因过长时限行并提供完整悬浮文本，重试按钮可键盘操作，遮罩阻止误点旧视频。提示词弹窗保留紧凑续查入口，两处复用等待计时。本轮开始时间保留到待续任务，暂停期间继续累计，重试、重开项目和移出视口再挂载不重置；成功/明确失败时清理，新生成重新计时，独立恢复节点沿用旧任务起点。旧任务没有保存起点时从首次可确认时间记录，不倒推虚构时长。已实现，待用户验收；本次未运行测试。桌面检查深浅主题、无旧视频、长原因与窄节点，暂停期间秒数持续增长，重试沿用原秒数，交付后浮层消失；再次生成原节点计时归零，恢复节点保留旧计时。回归入口：`videoTaskStatus.test.tsx`、`comfyTaskRecovery.test.ts`。
- 视频已暂停时允许再次生成：旧任务及原始生成参数先移至独立恢复节点，保留重试入口。查询进行中或取消未确认时仍禁止覆盖提交；图片/音频沿用先续查或确认终止后再生成。

本轮交付恢复与空视频框比例兜底已实现，待 macOS、Windows 桌面端验收；未运行测试。验收时选择 9:16 确认空框竖屏，再切回 16:9；使用 ComfyUI 生成视频，确认本地回填后可播放。模拟项目目录写入失败、保存期间切换项目或修改画布，恢复条件后点击“重试”，应保存原任务视频且不新增远端任务；重开项目应保留暂停状态，再次生成应保留独立恢复节点。上游明确失败仍报错，取消未确认仍禁止覆盖。已有视频保持真实比例；画风与摄影参数选中均只改变图标颜色。相关回归用例为 `tests/services/comfyWorkflow/comfyTaskRecovery.test.ts`、`tests/components/videoNodePreviewLifecycle.test.tsx`。

正常生成的实时进度保存在非持久化 UI Store，图片、动画、视频和音频节点共用 `NodeGenerationProgress`。WebSocket 失效时继续 HTTP 轮询，恢复任务当前仍以 HTTP 续查为主。

- Tauri 开发与打包端统一通过 [Rust 原生 WebSocket](../src-tauri/src/media/comfyui/progress.rs) 读取进度，使用正常 TLS 校验，不携带浏览器 Origin/Cookie/来源头，从连接层避免 WebView 的 CORS、混合内容及 ComfyUI 默认浏览器来源 403。本机、其他端口与远程 HTTP(S) 服务沿用同一路径，不再为 Windows 本机服务牺牲采样步数。原生通道只接收六类进度事件的白名单字段，不传完整工作流、输出媒体或异常正文。
- 纯 Web 开发时，本机 HTTP 默认端口 8188 通过同源 `/api/comfyui/ws` 读取进度；HTTP 与 WebSocket 代理均保留原始 Host/Origin，由 ComfyUI 继续拒绝跨站来源。HTTP 同时支持 `localhost` 与 `127.0.0.1`，不将其他端口、HTTPS 或生产 Web 错转到固定本机 8188。纯 Web 连接其他跨源服务仍须服务自身允许对应来源或配置受信同源代理；本轮未开放通用转发，也未放宽 CSP/CORS。
- 浮层显示连接、排队、执行、读取结果四种阶段，以及当前节点 ID、名称（工作流标题优先，回退节点类型）、真实 `value/max` 与当前节点百分比。切换实际节点或任务收尾会清除旧数值，不能把单节点的 100% 当作成片完成。`progress_state` 仅包含已上报节点，全部显示 finished 可能只是节点切换间隙；仅明确的执行结束事件进入读取结果阶段。
- 总等待时间沿用本轮生成的时间锚点；本节点耗时从首次收到该实际节点执行事件开始计时，同节点后续进度不重置。缓存徽标表示 `execution_cached` 上报并去重的节点数，不推算整个工作流完成比例。运行时仅保存有界的节点名称和类型，不复制工作流输入或模型路径，不持久化这些进度。
- 排队时通过 `/queue` 确认本次 prompt，并依优先值计算等待队列位置；队列序号不包含正在执行的任务。提交响应前的执行与缓存事件按 promptId 累积，绑定后仅使用匹配任务的数据。
- 连接超时或断线后复用同一 clientId、每次连接使用独立 requestId，最多重连三次，只恢复进度读取，不重提生成；取消或结束时清理连接、计时器及进度。原生握手确认的 401/403 视为服务或网关实际拒绝，显示访问权限提示并停止盲目重连，HTTP 结果查询继续；不能承诺绕过上游鉴权。实时连接不可用时退回状态查询，不展示旧步数，也不估算采样进度或剩余时长。
- 回归入口：[时长显示](../tests/components/videoParamSelectorProtocol.test.ts)、[H3 请求参数](../tests/services/builtinWorkflows.test.ts)、[实时进度与代理握手](../tests/services/comfyWorkflow/comfyProgress.test.ts)、[原生 Channel 生命周期](../tests/services/comfyWorkflow/comfyProgressTransport.test.ts)、[HTTP 连接选路](../tests/services/comfyWorkflow/comfyConnectionRouting.test.ts)。代理测试源码覆盖 HTTP/WebSocket 同源握手、采样事件透传和跨站来源 403；实际模型执行不属于该自动化测试。

2026-10-20 实时进度信息增强已实现，待用户桌面验收，本次未运行测试、类型检查或构建；提交时通过既有钩子执行改动文件的定向 ESLint。验收时在 Tauri 提交多节点视频或图片工作流，确认排队序号、节点名称及步数随执行变化，节点切换重置本节点耗时但总等待继续，缓存命中显示数量，采样 100% 后仍等服务结束与结果回填；断开再恢复进度连接应显示降级/重连且不重提任务。回归音频节点、小尺寸预览、暗浅主题、项目切换及已有视频上的暂停重试计时。展示回归用例补充在 `tests/components/nodeCriticalInteractions.test.tsx`，服务事件边界仍由 `comfyProgress.test.ts` 覆盖。

本轮原生通道与选路修复同样待用户验收，仅更新所需依赖锁，未运行测试或构建。需重新启动包含新命令的 Tauri 开发进程或使用新打包版本，前端热更新无法新增 Rust 命令。准备默认来源校验开启的 ComfyUI，分别使用本机 `localhost`/`127.0.0.1`、非 8188 端口与带前缀的远程 HTTPS 服务生成，确认桌面端能读取真实节点步数，且不存在来源不匹配引发的 403；断网重连仍查询原任务，真实 401/403 应显示权限原因并降级。取消生成或关闭应用后进度读取应释放；非主窗口、远程来源、带凭据/查询的 URL 和重复连接 ID 应拒绝。Rust 定向入口由用户在 `src-tauri/` 执行 `cargo test comfyui::progress::tests`、`cargo check --locked --lib`；前端在仓库根目录执行 `npx vitest run tests/services/comfyWorkflow/comfyProgress.test.ts tests/services/comfyWorkflow/comfyProgressTransport.test.ts tests/services/comfyWorkflow/comfyConnectionRouting.test.ts`。这些命令尚未执行，不代表验收通过。

## 11. ComfyUI 编辑窗口与回写

工作流列表里点铅笔图标会开一个独立的 ComfyUI 窗口：

1. **检查数据与缺失节点** —— 先校验 API JSON；`findMissingNodeClasses` 比对 `/object_info`，最多等待 4 秒。缺失检查仅作提示，不阻止 ComfyUI 显示缺失节点；
2. **开窗与载入** —— `open_comfyui_window` 接收请求 ID 和两份 JSON。`bridge.js` 等待画布与前端启动恢复完成，实际载入已有标签的当前草稿，或为新工作流载入编辑布局。空白、损坏或载入失败的布局尝试从 API 重建；新载入的节点居中，已有草稿保留视口；
3. **确认结果** —— 原生端最多等待 60 秒，校验同源页面、请求 ID 和非空画布回执后才返回成功。打开请求串行，重复请求合并；面板显示检查、载入、成功或失败状态，失败可重试。本地与远程 HTTP(S) ComfyUI 均支持自动载入；桥接和工作流正文只注入配置地址同源的顶层页面，窗口拒绝跨来源导航；
4. **保存** —— 桥接脚本把两种格式的 JSON 打包放到 `window.__AI_CANVAS_PENDING_SAVE_PAYLOAD__`，Rust 用 `eval_with_callback` 取回来、校验（分类合法、两份 JSON 都能解析、都不超 16 MiB），再 `emit` 出 `comfyui-workflow-save` 事件；
5. **落库** —— 前端 `initComfyUIWindowBridge` 再校验受限的 `update/create` 意图：普通保存仅更新现存记录（重新识别 IO 节点、剪掉失效默认节点），原记录删除后报错；另存仅新建，已有 ID 冲突直接拒绝，Store 串行队列再次检查防止并发重复。

回写接受 `wf-*`、`builtin-*` 和 MCP 创建的 `workflow-mcp-*`（`WORKFLOW_ID_PATTERN`）。既有记录原地更新，保留服务器绑定并清理失效默认输入；无效 ID 不能覆盖既有记录。

保存身份绑定 ComfyUI 的真实标签对象，通过非枚举的内存标记兼容同一对象的响应式包装；标记不进入工作流 JSON，不按同名文件或最后一次打开的记录推断目标。普通“保存到 AI Canvas”必须具备原记录绑定，更新原 ID 并保留服务器、创建时间和仍有效的默认输入；只有显式“另存到 AI Canvas”才生成新 ID。未知标签提示重新从画布打开编辑或使用另存，缺少活动标签时打开操作报错，不再静默新建同名副本。显式传入的非法 ID 在宿主侧直接拒绝。导出期间切换标签时拒绝该次保存；延迟保存回执只绑定发起保存的标签，打开失败不改绑当前标签。

保存超时保留原载荷、请求 ID 和来源标签；再次点击仅核对原请求，确认后再保存后续修改。主窗口会话按请求 ID 合并在途操作并缓存至多 64 条近期结果，仅保存摘要与结果，不额外缓存正文；同 ID 不同载荷拒绝，满且全在途时拒绝新请求。此幂等保证不跨应用重启，也不覆盖已淘汰的结果；不能用工作流名称推断此前已保存成功。API 载入与布局载入一致检查 `false`，拒绝载入时不把旧非空画布绑定为目标记录。

桥接在交接前按前后端共同的名称、文件名、分类和 UTF-8 正文上限检查，确定无效的载荷直接拒绝并允许修正后重存，不进入待确认状态。无请求 ID、空 ID 或旧 ID 的失败通知不能清除当前保存；来源不明的读取或交接失败仍保留原请求等待核对。

2026-11-05 保存身份修复已实现并补回归源码，本次未运行测试，待用户验收：在 Tauri 桌面端从画布编辑已导入及内置工作流，修改提示词或参数后连续两次普通保存，列表数量与节点选择应不变，重新打开能看到修改；另存应只新增一条独立记录。再检查 A/B 标签切换、同名外部标签、导出期间切换及保存失败重试，确保不会覆盖其他记录。旧版本已产生的副本不自动删除。

面板保持打开不关：ComfyUI 那边存回来后列表会实时刷新，方便接着改默认节点。连接检查失败会返回错误，保留已有编辑窗口及未保存草稿。

编辑窗口顶部采用固定菜单栏，保存、扩展与运行操作不再支持拖拽或恢复浮动位置，拖拽手柄隐藏。工作流标签保留原生结构，位于菜单栏下方；窗口变窄时菜单按组换行并同步占位，保留旧扩展下拉菜单和进度条的定位。顶部空白区按实际菜单栏高度支持拖动桌面窗口，不再固定为 32px 或排除整个工具栏；按钮及其 SVG、输入控件、标签和弹出菜单不触发拖窗，松键、取消或失焦后清理拖拽状态。此布局调整及拖窗修复未运行测试，待用户在重新编译的 Tauri 桌面端验收：顶部左侧及工具栏空白处拖动、多标签切换、新建与关闭、菜单及扩展下拉、保存、运行进度、窄窗口换行和明暗主题。

侧边工具栏外宽为 47px，内部按钮为 35px；展开的工作流、模型与节点侧栏在工具栏旁独立显示，恢复主题背景并保留间隔、圆角与原生宽度调整，不与一级工具栏重叠。适配原生左右侧栏位置；专注模式或节点选择隐藏工具栏时同步移除留位，节点属性面板仍由原生布局管理。此调整未运行测试，待桌面验收侧栏展开、切换、关闭、宽度调整、搜索滚动、左右位置、专注与节点选择模式及明暗主题。

设置页与工作流编辑入口的原生开窗请求共用串行锁。同源窗口恢复显示并复用；初始 `about:blank` 状态最多等待 5 秒，不据此关闭加载中的窗口。切换服务器时，发出关闭请求后最多等待 5 秒，确认旧 WebView 已注销才创建同名窗口；关闭被取消或状态超时会返回可重试错误，不强制销毁页面。回归入口为 Rust `comfyui::tests`，覆盖加载过渡、延迟注销与超时；真实 WebView2 的窗口显示仍需桌面环境验收。

### 11.1 助手动态工作流与服务器绑定

[comfyAgentService.ts](../src/services/comfyWorkflow/comfyAgentService.ts) 负责助手的模型发现、动态工作流校验、执行和成功后的保存；[comfyTools.ts](../src/services/chat/tools/comfyTools.ts) 通过既有 Registry 暴露给内部助手与 MCP。

- `comfyui_discover` 的 `resource=servers` 列出设置中的有效 HTTP(S) 服务器名称和 ID，不发网络请求，也不返回服务器地址。默认服务器标记 `isDefault=true`，通过省略 `serverId` 选择；其他服务器使用返回的 ID。即使没有默认地址，只要配置了额外服务器，工具也可用。
- 查询 `models`/`nodes` 和 `comfyui_validate_workflow` 可传相同 `serverId`。省略时沿用默认服务器；显式 ID 无效时拒绝，不回落。校验凭证固定服务器 ID 和当时地址，内部助手限原任务。MCP 可在同一控制桥实例和同一次打开的画布中跨请求执行，重启控制桥或重开画布后须重新校验。执行工具只接收原凭证。
- 助手发送动态工作流时即占用校验凭证。提交响应断开、超时或缺少任务 ID 时，须先到原服务器核对队列和历史。提交前取消或服务明确拒绝后，原凭证在有效期内仍可使用。
- 节点与模型缓存按实际地址隔离，保留 30 秒、每类最多 16 个地址；失败缓存会清理。发现或校验的异步读取返回时、执行前都会重新核对配置；改址或删除服务器后须重新校验。
- 已提交任务继续在原地址查询或取消。成功后的保存凭证保留服务器绑定，保存前再次核对配置；保存的工作流写入既有 `serverId`。普通工作流保存后遇到服务器删除时仍使用原有默认回落策略。
- 工具摘要显示所选服务器名称；模型发现/校验仍为 `read`，执行为 `media_generation`，保存为 `file_write`，权限与审批遵循既有 Policy。

新结构 MCP 动态工作流通过原生任务账本记录提交阶段、工作流摘要和原远端任务 ID，工作流正文留在内存。续查使用原配置服务器，交付首个匹配的媒体产物。执行请求成功交付后可征询用户是否保存工作流，工作流保存提议只在本次运行内存中有效。提交结果未知时先查原服务器队列和历史；已记录原任务时通过 `media_pending_tasks`、`media_resume_task` 或原节点继续查询和保存。需要停用时可先收回新结构的动态工具入口，保留对已提交回执的读取与续查。

本次未运行测试，待用户验收。运行新版桌面端并配置 ComfyUI，在新结构画布刷新 MCP 目录。先校验一份最小出图工作流，再用另一个 MCP 请求执行，核对原服务器接单及选择的交付位置。回归同一凭证重复执行、校验后切集或重开画布、服务器地址变更，以及取得任务 ID 后断开等待并续查原任务。

### 11.2 模型内容去重

独立管理窗口的「模型去重」页支持「模型目录 + 插件内模型」「仅模型目录」「整个磁盘」「指定文件夹」。默认扫描授权安装的 `models` 和可选 `custom_nodes` 模型二进制（至少 1 MiB）；外部范围须经系统目录选择器授权，整盘模式只接受本地卷根。应用逐层拒绝符号链接、Windows reparse point、私有子树和系统/环境/输出/缓存目录，再按大小预筛；完整文件哈希由固定版本 Czkawka Core 10.0.0 的 BLAKE3 引擎计算，不使用其不受控目录遍历、缓存、日志或删除入口。

内容相同、文件名不同的模型可处于同组，链接后所有目标仍保留各自原文件名、扩展名与路径。已有硬链接按卷和物理文件 ID 识别，只作为保留项，不当成可回收副本。不同量化、不同格式或同名同大小文件必须完整内容相同才会分组。

扫描只读且支持取消。原生内存中的扫描 ID、分组 ID、文件 ID 绑定所选根与本次管理窗口会话；关闭窗口、切换范围、重新扫描、版本/插件管理写入或执行去重都会撤销旧结果。外部根只通过不透明 `rootId` 引用，不进入通用 fs/asset scope 或 IndexedDB；普通文件与通用递归命令仍保留私有区域保护。窗口关闭后外部授权失效，重新选择原目录可发现中断恢复记录；切换范围不隐藏本窗口其他已授权根的恢复项。范围与链接方式选择器复用 Portal 菜单，避开滚动容器裁切。

同一管理窗口内切换控制台或其他分类不卸载去重页，扫描结果、根目录、搜索与勾选保留；隐藏页不接受焦点，历史弹窗也隐藏。版本、插件或依赖写入开始时同步清除旧扫描展示，操作失败也不能再使用已撤销的 scanId；关闭管理窗口仍清理会话授权。

用户先选择保留副本、替换项及硬链接/软链接，在界面预览后经过原生确认。执行前检查停服、真实路径、文件身份和内容，逐字节比较后才开始事务；同卷硬链接为默认，跨卷或权限不足失败时不退化成复制或直接删除。原件与相对路径日志暂存于模型旁的专用恢复目录，成功确认新链接后才释放重复数据；失败回滚，中断记录在重新打开管理页时可恢复，冲突文件不覆盖。存在未处理恢复记录时，阻止新的去重及内核/插件写入，防止恢复目录被移动或删除。

链接使各路径共享内容，插件原地修改权重会影响其他路径；软链接的保留副本移动或删除后会失效。应先停止 ComfyUI、下载器与同步程序，处理后重启并从各插件验证加载。该功能不修改插件源码，也不更改共享目录配置。

「扫描说明 X 条 · 跳过 Y 项」分别表示汇总说明与实际跳过条目，可展开具体相对路径和原因（最多 200 项，额外数量明确显示）。右侧「全部替换」按所有组当前的保留项、勾选项和链接方式预览，包含搜索隐藏/尚未展开组；原生一次消费快照、一次确认，跨组最多 256 个目标，失败停止并准确区分成功、失败和未处理。

「替换历史」保存最近 100 次单组/批量操作，包含时间、根简称或盘符、保留与目标相对路径、摘要、方式及逐项结果。历史位于既有原生私有目录，不持久化绝对根路径，不构成授权或自动回滚；历史阶段保存失败会触发回滚或停止，链接复核与历史 linked 阶段保存成功前不删除原恢复副本。阶段缺失、损坏或中断不能显示为整批完成。源码入口补充 `model_dedupe_history.rs`、`ComfyModelDedupeActions.tsx` 和 `ComfyModelDedupeHistory.tsx`。

源码入口为 `src/components/comfyui/ComfyModelDedupe*.tsx`、`src/services/comfyModelDedupeService.ts` 和 `src-tauri/src/media/comfyui/model_dedupe*.rs`。阶段状态、限制与可操作验收见[专项计划](./plans/2026-10-15-comfyui-model-deduplication.md)；MIT 许可随 `public/licenses/Czkawka-Core-*` 分发。本次未运行测试，待用户验收。

## 12. 已知限制

本地启动只复用经过有界 `/system_stats` 结构核验的服务，自有进程也通过相同接口才标记就绪。其他程序占用端口、认证拒绝、超时或结构不兼容时明确报错，不结束未知进程；检查固定为本机地址，禁用代理和重定向，限制请求时间与响应体积。结构识别不是进程归属证明，外部服务仍不捕获命令行输出。

2026-11-05 的七项可靠性修复源码及回归源码已补充，本次未运行测试，待用户在重新构建的 Tauri 桌面端验收。完整范围、异常场景、已知边界与回滚见[本轮专项](./plans/2026-09-08-comfyui-reliability.md#2026-11-05-提交取消编辑保存与版本兼容)。

- **文本输出边界** —— 本地 `ai-text` 工作流复用 ComfyUI 提交、参数、上传和恢复链路，不使用普通厂商 Key。当前要求恰好一个官方 `SaveText`，按本次提交保存的节点 ID 读取其完整 `text[]`，不把输入展示节点或任意 `outputs.text` 当作生成结果。仅返回 `files` 的文本插件暂不支持取件；超过应用 2 MiB UTF-8 预算、输出不兼容或查询失败时保留原任务。
- **尚无用户自定义参数映射面板** —— 尺寸按字段规则及节点声明注入，组合工作流仍需检查实际生效的字段。
- **有秒数节点时帧率不生效**，见 [§8.4](#84-视频参数)。
- **字段名不在表里的工作流不会被注入** —— 比如用 `video_length`、`seconds` 之类自定义命名的节点。
- **浏览器开发模式下**编辑窗口、保存回写、本地启动 ComfyUI 都不可用（依赖 Tauri）。
- **远程编辑依赖可访问的 ComfyUI 前端**。配置地址须直接指向目标服务；跨来源登录或跳转不会在编辑窗口放行。桥接不授予远程页面通用 Tauri IPC 权限。既有工作流保存保留服务器绑定；另存的新工作流仍需在列表中选择服务器。
- **多结果尚未批量交付**：当前返回首个匹配媒体；参数面板、运行前体检和多结果管理属于后续扩展。

## 13. 相关文件

| 文件 | 职责 |
|------|------|
| [src/services/comfyWorkflow/comfyWorkflowService.ts](../src/services/comfyWorkflow/comfyWorkflowService.ts) | 执行运行时：注入、上传、提交、轮询 |
| [src/services/comfyWorkflow/comfyOutputs.ts](../src/services/comfyWorkflow/comfyOutputs.ts) | 从 `/history` 输出里认领产物并拼 `/view` 地址 |
| [src/services/comfyUIWindowService.ts](../src/services/comfyUIWindowService.ts) | IO 节点识别、编辑窗口、保存回写 |
| [src/services/builtinWorkflows.ts](../src/services/builtinWorkflows.ts) | 内置工作流播种 |
| [src/services/aiDimensions.ts](../src/services/aiDimensions.ts) | 尺寸/帧数/秒数换算 |
| [src/components/WorkflowPanel.tsx](../src/components/WorkflowPanel.tsx) | 工作流管理面板 |
| [src/store/store.workflows.ts](../src/store/store.workflows.ts) | 工作流 CRUD 与持久化 |
| [src-tauri/src/media/comfyui/mod.rs](../src-tauri/src/media/comfyui/mod.rs) | 启动本地 ComfyUI、编辑窗口、保存 payload 校验 |
| [src-tauri/src/media/comfyui/bridge.js](../src-tauri/src/media/comfyui/bridge.js) | 标签身份绑定、编辑载入与保存握手 |
| [src-tauri/src/media/comfyui/bridge.css](../src-tauri/src/media/comfyui/bridge.css) | 编辑窗口工具栏、标题栏与侧栏样式；由 Rust 编译内嵌，随桥接脚本注入 |
| [tests/services/comfyBridgeSaveIdentity.test.ts](../tests/services/comfyBridgeSaveIdentity.test.ts) | 多标签保存和异步身份回归 |
| [tests/services/comfyWorkflowEditor.test.ts](../tests/services/comfyWorkflowEditor.test.ts) | 打开回执、并发限制与缺节点检查超时 |
| [tests/components/workflowEditorInteraction.test.tsx](../tests/components/workflowEditorInteraction.test.tsx) | 加载反馈、重复点击与失败重试交互 |
| [tests/services/comfyWorkflow/comfyTaskRecovery.test.ts](../tests/services/comfyWorkflow/comfyTaskRecovery.test.ts) | 取消、断线、续查与过期回执回归 |
| [tests/services/comfyWorkflow/comfyVideoParams.test.ts](../tests/services/comfyWorkflow/comfyVideoParams.test.ts) | 视频参数注入的回归用例 |


### H3 PDD 与 Breeze TTS 2 内置工作流

四项沿用内置 ID 的增量补充机制：已安装版本升级时只补新项，不覆盖用户编辑或恢复用户删除的旧项。来自用户提供的四份 API JSON；没有随附界面布局，`editableContent` 留空，打开编辑走既有 API 图导入路径。

| 模型菜单名称 | 默认输入 | 其他输入与输出 |
|---|---|---|
| MiniMax H3 PDD 图生视频 | 提示词 7；图片 27 | 视频含 H3 生成音频；单张参考图 |
| MiniMax H3 PDD 图生视频＋参考音频 | 提示词 19；图片 35；音频 28 | 音频是生成参考，不是固定原声强制配嘴；单张参考图 |
| Breeze TTS 2 声音克隆 | 台词 12；参考音频 8 | Whisper 转写原文与参考音频共同进入克隆节点，PreviewAudio 返回声音 |
| Breeze TTS 2 声音设计 | 台词 4 | 可通过工作流输入节点 5 单独填写音色描述；PreviewAudio / SaveAudioAdvanced 返回声音 |

添加参考图或音频时使用对应工作流输入；声音设计若显式填写节点 5，也需显式给节点 4 赋台词，遵循现有“已指定同类输入则不走默认值”的规则。图中原有示例文件名保留，实际生成前应提供自己的媒体。模型和自定义节点仍由所选 ComfyUI 服务提供，内置资源不会安装或启动它们。

H3 采用 Ref2VA INT8 主模型与 Ref2VA PDD 8-step 配对、Euler、Sigma Shift 12/3、24fps。依赖 MiniMax H3/PDD、ResolutionSelector 和 ComfyMathExpression 等图内节点；分辨率和时长沿用画布视频参数注入。带参考音频的源图曾把分辨率输出接到 length，内置副本已改为宽高连接 ResolutionSelector、秒数经与另一份图相同的 17n+5 公式转换帧数。两项均只提供一个图片输入，不等同于多图短剧工作流。

Breeze 依赖 ComfyUI-Breeze-TTS-2，克隆还需 whisper-large-v3-turbo；保留用户的模型与采样设置。克隆源图曾把情感描述当作参考音频原文，内置副本改接 Whisper 的 transcript 输出，并移除该未使用的情感文本节点。情绪可使用台词里的发声标签；此项不增加 Voice Direction 模式。

验证入口：`tests/services/builtinWorkflows.test.ts`，覆盖增量补充、默认输入、模拟提交后的图片/音频/台词及分辨率时长、参考转写接线、原图不被提交参数改写。真实 GPU 生成和声音试听需在目标 ComfyUI 另行验收，模拟请求不代表生成质量已验证。

本批接入验证：6 个相关测试文件共 81 项通过，应用与测试类型检查、定向 ESLint 和 release 构建通过。更新后通过 MCP 读取全部 15 项工作流，新增四份执行 JSON 与源码逐字一致，原 11 项元数据保留；未执行真实生成。

### 空视频参考的编辑预览

从 API 打开时，明确为空的 VHS 上传视频输入会同时清理独立预览参数、旧媒体地址和画面，防止控件为空却显示首个默认文件。重新选择视频恢复正常预览。只处理新载入的 API 图，不覆盖已有标签的未保存修改，也不改变有素材的输入；空分支在执行时仍由提交器移除。验证入口：`comfyBridgeSaveIdentity.test.ts`。

### ComfyUI 编辑窗口直接运行可选参考

AI Canvas 提交器和 ComfyUI 自带运行按钮是两个入口。桥接在 ComfyUI 的 queuePrompt 边界只对执行图副本清理空的 H3 参考加载节点：必须所有消费者均为 H3 对应可选参考槽，否则保留。编辑图、另存与重新打开时仍保留全部上传位置。此规则不改文件权限、不使用占位文件、不自动执行或重试。测试覆盖零素材、多素材、空音频错误连接、必填用途保护、保存及重复安装。


### H3 12GB 极速图生视频

`builtin-minimax-h3-i2v-fast-12gb` 对应 **MiniMax H3 图生视频（12GB 极速·4B）**，资源为 `minimax-h3-i2v-fast-12gb.json`。它面向 12GB NVIDIA 显卡使用 FL2VA Pruned INT8 ConvRot 主模型，以 Qwen3-VL 4B INT8 和 ClipProj v3.1 代替 32B 编码器，并使用 INT8 视频 VAE、Turbo v4 EMA 及 4 步 simple 调度。ClipProj 使用 `streaming` 模式，编码完成后将约 5 GB 编码器权重退回内存，为扩散采样释放显存；v3.1 线性投影仅约 26 MB，插件报告其画面指标与 v3 重合，并改善非英语语音发音。

模型链在 Turbo 后接原生 `ModelAttentionBackend`，选择 `comfy kitchen attention`；不与 Spectrum、EasyCache 或 Sol-Attn 叠加。极速模板默认 0.2 百万像素、5 秒、24fps、4 步，画布分辨率和时长控件仍会覆盖模板值；快速运动或更高质量可在编辑器中改为 6 步。Turbo `low_vram` 默认关闭以保留量化主模型上的细节，出现显存不足时可在 ComfyUI 编辑器中开启。

AI Canvas 直接启动本地 ComfyUI 时支持按安装目录启用 `--fast-disk`：目录中存在 `.ai-canvas-fast-disk` 标记文件，且该版本的 `comfy/cli_args.py` 声明了对应参数时才注入。它用于主模型与编码器合计接近或超过系统内存时避免 Windows 分页抖动，不对其他 ComfyUI 安装或旧版本强制开启。

实机验证（RTX 4070 Ti 12GB、32GB RAM）：0.2 百万像素、56 帧、24fps、4 步小样生成 2.33 秒视频并带音频，完整执行 198.04 秒，其中采样 148 秒；未启用 `--fast-disk` 时同一任务因系统内存耗尽与分页抖动，数分钟仍未完成第 1 步。

依赖 `ComfyUI-ClipProj`、`ComfyUI-MiniMax-H3-Turbo`、支持 cu130 INT8 ConvRot 的 PyTorch/Comfy Kitchen，以及 `ImageResizeKJv2`、ResolutionSelector、ComfyMathExpression 等既有节点。该工作流是单张首帧图生视频，不提供 Ref2VA 的多图、视频或音频自由参考能力。

### H3 PDD 自由参考内置工作流

`builtin-minimax-h3-pdd-r2v` 对应 **MiniMax H3 PDD 自由参考（图片·视频·音频可选）**，资源为 `minimax-h3-pdd-r2v.json`。采用 Ref2VA INT8 主模型、配套 PDD 8-step、Qwen3-VL 32B 编码器以及视频/音频 VAE，生成画面和音轨。

- 34 个执行节点、16 个 IO：提示词19、图片101–109、视频201–203、音频301–303。15 个媒体输入均为空文件名，无示例素材；未提供的可选支路按既有提交逻辑移除。
- 默认提示词19、图片101、视频201。音频沿 IO 顺序填充三个槽；显式指定工作流素材输入仍可使用。所有 ComfyUI 工作流均可在没有默认媒体节点时自动分配直接引用。
- 图片0–9张、视频0–3段、音频0–3段，三类总计≤12；视频与音频每段2–15秒，各类型合计≤15秒。当前这些仍是素材准备要求，未增加自动时长或混合总数校验。
- API 图导入编辑，不附加界面布局；视频只接画面参考，独立音频槽接参考声音。保持24fps、9:16模板比例和秒数到帧数的既有换算。
- 通过内置 ID 增量播种，原15项与已编辑/已删除记录不被覆盖。此前通过 MCP 导入的同名用户工作流保留，与内置项是独立记录。

验证入口：`builtinWorkflows.test.ts` 覆盖从15项升级、用户数据保留、空媒体模板、五份模型、零输入、每类数量上限、混合12份、默认提示词、三音频排序、跳空槽与提交副本不修改源图；`comfyBridgeSaveIdentity.test.ts` 覆盖编辑窗口直接运行的空参考清理。均为模拟提交验证，不代表真实推理质量或时长限制已自动验证。

本项接入检查：243 项相关测试、应用和测试类型检查、定向 ESLint、生产前端构建通过；产物包含内置注册与 JSON 资源。未执行真实生成，未更新或重启已安装应用。

统一媒体映射验证入口：`comfyDefaultIONodes.test.ts`、`comfyWorkflowAudioIO.test.ts`、`comfyMediaRouting.test.ts`、`generateVideo.test.ts`，覆盖无默认、多音频、三类型顺序、显式去重、跨类型入口、主机路径跳过和上传前溢出拒绝。模拟提交不代表真实模型生成效果已验收。

统一映射接入检查：限定正式 tests 目录的28个相关测试文件共807项通过，应用/测试类型检查、定向ESLint和生产前端构建通过。未提交真实生成，运行中的安装版需更新后才使用此逻辑。
