# 异步媒体交付与原任务恢复

## 目标与范围

补齐 CCC 异步图片响应，并让图片、视频、音频沿用同一套任务交付边界：取得远端任务 ID 不等于完成，本地保存和目标回填都成功才结束任务。沿用 `pollManager` 的 PendingTask，不新增队列、数据库、依赖或原生权限。

覆盖旧项目与原生项目的媒体生成、画布与批量执行、对话、Agent、MCP、分镜补图、插件宿主和云工作流。独立对话窗口仍交给主窗口操作。同步接口没有远端任务号时，只能恢复已经取得并保留的结果。

## 桌面批量生成和保存恢复复核

已修复五项问题，覆盖清单保存失败后的画布版本、无效图片交付及同步结果补存、串行批次重投和多选放大、缺图时的槽位与下游执行、并发回写与批量统计。规则见[模型与生成](../模型与生成模块.md#单图模型的画布批量生成)和[目录项目存储](../文件与存储模块.md#目录项目的媒体生成与恢复)。

已在隔离的 Tauri 桌面端用本地模拟连接验证新建工程和从 v0.11.28 升级的工程。按原操作号对照生成请求数、查询和下载记录，重启后复查原件摘要、图片解码、节点归属和保存故障期间新增的内容。无任务号且提交结果未知的调用须人工核对。真实平台的计费行为和全部模型组合未验证。

回滚时保留工程库、原任务回执、密钥库和媒体目录，整体回退本次代码。未新增数据库版本或权限。回退前先在修复版处理待续存的内置同步图片，旧版不能保证识别新的续存状态或拦截跨分组重投。

## 实施边界

1. 查询期限覆盖请求与响应正文读取，超时中止该次查询；普通文本流及同步生成不套用查询期限。
2. 已提交任务遇到断网、超时、结果映射或下载保存异常时暂停，保留连接、项目与原任务身份。提交响应丢失且没有 ID 时显示“提交状态未知”，不自动重发。
3. 结果返回携带项目、跟踪目标、任务 ID 和执行身份回执；调用方持久化并通过 Store 成功回填后精确确认。旧回执不得清理新任务。
4. 已知的暂停任务默认继续取回。用户在节点明确确认再次生成后，重新核对原回执并保留旧任务。分阶段音乐恢复到歌词时只回填歌词，后续音乐须显式生成。提交状态不明时禁止重放。
5. CCC 仅对已确认厂商身份使用文档中的任务查询结构，保留旧同步返回兼容。取得异步 ID 后不因产物不足自动补交图片请求；未知厂商不猜查询路径。
6. 任务记录不保存凭据、本地路径或完整请求正文。原有画布派生守卫、专用取消协议与站点身份继续有效。
7. RunningHub、工作流 API、ComfyUI 保留各自的提交、查询与取消协议。对话恢复须匹配原项目和会话。旧云任务可从原消息或对应工作流面板取回。通用 Agent 恢复工具不能代替插件、编辑器和云工作流的专用交付入口。

## 分发、回执与资源回传

2026-12-25 已在生成服务层实施。画布和对话的目标校验、厂商协议与基础文件传输各自保留。无需迁移已有任务、项目或凭据。

| 阶段 | 共享规则 | 保留的差异 |
| --- | --- | --- |
| 生成分发 | [mediaGenerationDispatch.ts](../../src/services/ai/mediaGenerationDispatch.ts) 传递有序引用、原始提示、提交前校验和取消信号。已选通道失败时不转投。 | 工作流 API 旧视频模板可由节点参数覆盖，v2 遵守模板字段。RunningHub 工作流与厂商模型分开。ComfyUI、专用参数及声明式协议沿用原入口。 |
| 回执识别 | [mediaTaskReceipt.ts](../../src/services/ai/mediaTaskReceipt.ts) 按项目、节点、远端任务、提交尝试四项匹配。历史记录只持有身份。 | 旧回执缺少尝试 ID 时只匹配同样缺失的任务。多候选消息可匹配该任务已登记的历史节点，结算仍核对当前节点。 |
| 资源回传 | [workflowExecutionService.ts](../../src/services/workflowExecutionService.ts) 在本次输出中按完整地址复用已保存结果。[mediaResultPersistence.ts](../../src/services/ai/mediaResultPersistence.ts) 将待下载结果和单项选项传给文件服务。 | 远端视频按入口启用受保护的续取。音频字节、ComfyUI 输出文件和原生暂存仍按专用规则处理。回填成功后由调用方确认任务。 |

### 付费提交和批量恢复

- 同一项目、节点或消息在异步准备前取得提交资格。每个有费用的步骤都要重新检查提交条件。只有明确声明支持幂等键的接口才发送该键。查询、下载的重试策略不能用来重发生成。提交后断网、超时、回执不完整或任务号冲突均须保留证据，不能推断平台未受理或未计费。
- 分开统计用户选择的数量、计划提交的次数和收到的候选数量。批量返回只执行原计划。多个独立请求可乱序返回，同一响应中的重复任务号只查询一次。跨提交复用同一任务号时停止后续提交，缺少独立回执的请求须核对。串行模式逐项保存。并行模式保留已在途请求的回执。旧批次中有可验证的已知图片时，可以先取回这些图片，未知项仍阻止重投。
- 旧项目的待办只增加可选字段。批量槽位、提交序号和输出摘要用于识别原目标。已有文件、输出历史及消息写入分步核对。历史写入失败后只补写历史，更新对话消息时由交付方等待持久化完成。用户已替换结果、节点归属变化或切换项目时不覆盖当前结果。
- 复制项目可能同时复制节点、尝试和远端任务号。写回和清理须匹配原项目，缺少项目身份且命中多条记录时停止更新。旧任务源无法读取时禁止继续提交，项目采用原生账本后按自身回执检查。
- 对话和画布共用任务时，删除画布占位后仍可向原对话交付，不自动重建节点。原任务明确失败但消息尚未落盘时保留失败记录，下次只补写消息。旧项目的 Agent 在同一轮明确调用多个媒体模型前，先保存上一项产物。上一项仍在提交、待核对或待交付时禁止重入。
- 内联媒体经 [mediaDeliveryStaging.ts](../../src/services/ai/mediaDeliveryStaging.ts) 在已有的 IndexedDB 元数据存储中暂存受限二进制，任务列表只存标记和数量。单次暂存总量上限为 128 MiB，还须符合各媒体类型的大小限制。写入受限时只在当前会话保留有限副本，会话副本合计上限为 128 MiB。暂存丢失或数量不符时须核对原结果，不能把本机结果标识当作厂商任务号。任务完成或明确放弃后释放暂存。
- 同一窗口在同一素材目录申请[原件写入锁](../../src/services/fs/managedOriginal.ts)时按申请顺序处理。锁名的异步计算在排队后执行，先前的保存失败不阻止后续处理。不同目录可并发写入，支持 Web Locks 的运行时继续做跨窗口互斥。
- [云产物断点](../../src/services/ai/cloudOutputCheckpoint.ts) 按项目、尝试、任务号、输出序号、来源摘要和类型复用。持久化只保存项目内相对文件信息，恢复时核验目录、文件、大小和修改时间。完整回执可用于恢复云消息，缺少可验证文件时回到原任务取回。底层读取失败或签名地址变化时允许重新下载。跨来源下载不附带原连接密钥。
- 插件普通媒体调用由宿主维护回执。原生项目须有可信交付目标。分镜通过具备原生提交守卫的生成服务，切图与视频任务使用专用流程。具体范围见[插件平台](../插件平台模块.md#关键边界与当前交互)。

本阶段的回归入口包括[提交与异常恢复](../../tests/services/mediaSubmissionSafety.test.ts)、[新项目图片批次](../../tests/services/nativeMedia/nativeApimartImageSubmission.test.ts)、[消息交付](../../tests/services/generationRuntime.test.ts)、[批量保存](../../tests/services/imageBatchService.test.ts)和[原任务恢复](../../tests/services/pollManager.test.ts)。

### 本机验证

2026-12-25 在仓库根目录执行相关离线回归。使用隔离外部请求的临时配置，`vitest run --reporter=verbose --silent=true --maxWorkers=3` 定向覆盖 243 个文件，7,681 项通过，0 项失败。macOS 跳过[仅限 Windows 的图片和视频回收测试](../../tests/services/nativeGeneratedImageTrashFlow.test.ts)各一项。应用和测试类型检查（`npm run typecheck`、`npm run test:typecheck`）以及本轮涉及的 118 个 TypeScript 和 TSX 文件的 `eslint --max-warnings=0` 均通过。

| 模拟条件 | 观察结果 |
| --- | --- |
| 标准图片一次请求四张，分别模拟只回一张、HTTP 400、422、429、500 | 每例只有一次生成提交。少回时保存已返回的一张并报告缺少三张。 |
| 旧项目同时发出三项，一项丢失回执 | 未启动第四项。只取回第 2、3 项并回填原位，未知项继续拦截重新提交。 |
| 新项目计划三次提交，前两次返回同一任务号 | 第三次未发出，第二次标记待核对。已有任务号只保留一次。 |
| 对话四图中的第三张保存失败 | 恢复时只保存第三张，未新增生成请求和重复消息。 |

另用模拟连接启用目录，检查 936 个菜单入口（图片 377、视频 495、音频 64）的解析、通道匹配和原生能力声明，校验 392 份声明式协议，未发现缺项或校验错误。菜单数包含不同连接和配置入口。未请求真实厂商，未核验真实计费。Tauri 桌面端与 Windows 专属操作待验收。

### 桌面回归与回滚

使用可记录提交、查询和下载次数的测试连接，在 Tauri 测试项目中分别从画布节点和对话发起单次生成。

1. 对比图片、视频、音频的参考顺序及工作流 API 两版参数。模拟提交回执丢失，确认没有第二次生成提交。
2. 分别让两类云工作流乱序返回四张候选，保留三张已保存产物。检查原顺序、来源地址与文件对应关系，并确认只下载缺失的一张。
3. 在消息保存期间切换项目或用新结果替换原消息。旧任务不得确认新回执或覆盖新结果。返回原项目继续查询，已被占用的消息应另存到对话，不再回填旧画布目标。
4. 在下载中取消，核对历史记录仍指向原任务。恢复后检查视频、音频和原生结果文件可读，生成提交次数保持不变。
5. 模拟文件已保存、消息写入历史失败。保留原消息和本地文件后重试，原回执和媒体类型相同且有已保存文件记录时，下载次数不增加。重下带回执的产物时，目标项目与回执不一致应在下载前阻止。
6. 在新旧项目中长按图片发送按钮生成四张，另测全局批量执行与视频批次。让第二项明确失败、第三项保存失败，再模拟一个提交丢回包。检查位置和生成请求总数，重复点击子节点和重新打开项目都不能补发。另测取消重新生成确认、确认期间切换项目和替换原任务。
7. 从分镜补图和插件各发起一次生成。保存失败后重复原操作，原任务可恢复时只能取回原结果。没有可信目标的插件不能发生成请求。清除本地记录前须核对原任务，核对状态不能继承给下一次尝试。
8. 旧项目在对话和画布同时生成。删除画布占位，关闭再打开项目，从原消息继续取回。核对原对话交付、其他对话和同名项目副本无变化，画布不新增节点。

回滚先停用新提交，核对并取回未完成任务，特别是旧版无法识别的同步暂存与部分批次。按入口和资源交付、回执与恢复、提交保护的逆序还原代码及对应测试。保留原生库、待办、项目文件、配置和已有回执，不通过清空队列处理回滚。

## 公用方法索引

### 查询与候选解析

首次取回和原任务续查调用同一个厂商查询方法，使用原连接及任务 ID。查询层返回结果，待续回执、下载和回填由调用方结算。

| 场景 | 源码与方法 | 复用边界 |
| --- | --- | --- |
| 异步终态与候选解析 | [asyncMediaResult.ts](../../src/services/ai/asyncMediaResult.ts) 的 `queryAsyncMediaResult`、`queryAsyncImageResult`、`readAsyncMediaResultUrls` | 统一完成、失败、取消与空结果处理。按目标媒体字段读取一个有序候选集合，保留签名 URL 的字面逗号。调用方选择首项、完整集合或允许有效部分候选。 |
| 兼容 `/tasks` 的图、视、音 | [asyncMediaResult.ts](../../src/services/ai/asyncMediaResult.ts) 的 `queryCompatibleMediaTask`、`queryCompatibleImageTask` | 用原 ID 执行 GET。普通生成、旧回执和原生恢复共用，角色图片续查通过图片包装调用。 |
| APIMart 图片与视频 | [apimartImageResult.ts](../../src/services/ai/apimartImageResult.ts) 的 `fetchApimartTask`、`queryApimartImageResult` 和 [apimartVideoResult.ts](../../src/services/ai/apimartVideoResult.ts) 的 `queryApimartVideoResult` | 共用任务状态请求，图片保留候选顺序，视频优先取 `videos`，按合同允许兼容历史 `images`。 |
| CCC 与声明式协议 | [cccImageResult.ts](../../src/services/ai/cccImageResult.ts) 的 `createCccImageResultPoll`、`queryCccImageResult` 和 [modelProtocolPoll.ts](../../src/services/ai/modelProtocolPoll.ts) 的 `pollResolvedModelProtocol` | CCC 首次取图、角色续查和原生恢复使用同一查询合同。声明式协议按已解析、已核对的查询合同读取原任务。 |
| 即梦 | [dreaminaResult.ts](../../src/services/dreaminaResult.ts) 的 `queryDreaminaResult` | 图片、视频首次等待和恢复均查询原 `submitId`。优先读取 CLI 的本地产物，调用方决定取首项或整组。 |
| APIMart 音乐与旧音频 | [apimartAudio.ts](../../src/services/ai/apimartAudio.ts) 的 `queryApimartMusicTask`、`extractFlowMusicLyrics`、`extractFlowMusicTrack`、`extractFlowMusicTracks` 和 [pollManagerQueries.ts](../../src/services/pollManagerQueries.ts) 的 `queryLegacyApimartAudioResult` | FlowMusic、Suno 共用 `/music/tasks` 查询，歌词与音轨分别提取。旧音频回执仍走 `/tasks`，保留 `audios` 和历史 `images` 的兼容。 |
| RunningHub 标准模型 | [runninghubModelResult.ts](../../src/services/ai/providers/runninghubModelResult.ts) 的 `readRunningHubModelStatus`、`parseRunningHubModelOutputs` | 统一读取标准模型的状态和指定媒体类型候选。工作流保留自己的查询与输出合同。 |
| ComfyUI 文件输出 | [comfyOutputs.ts](../../src/services/comfyWorkflow/comfyOutputs.ts) 的 `resolveComfyOutputUrl`、`findComfyOutputFiles`、`buildComfyFileUrl` | 普通入口取首个匹配文件，原生交付可保留完整候选。动态工作流按既有规则扩展候选类型，通用音频优先音频、再试视频。 |

### 轮询、交付与落盘

| 场景 | 源码与方法 | 复用边界 |
| --- | --- | --- |
| 取消与清理轮询 | [pollManager.ts](../../src/services/pollManager.ts) 的 `registerNodePolling`、`isNodePollingCurrent`、`cleanupNodePolling` | 调用方直接传父信号，并保留登记返回的信号用于核对和清理。已取消的调用在替换登记前退出。ComfyUI 用登记身份区分调用方暂停和轮询被替换。 |
| 续查与结算回执 | [pollManager.ts](../../src/services/pollManager.ts) 的 `resumeMediaNodeTask`、`pauseMediaTask`、`completeMediaNodeTask` | 支持的旧回执沿原任务续查或继续下载，回填成功后按原任务与尝试身份确认。RunningHub、Workflow API 等专用入口继续使用各自的恢复流程。 |
| 画布和节点弹窗生成 | [generationService.ts](../../src/services/generationService.ts) 的 `executeGeneration` | 共用生成、保存、回填和写输出历史。旧音频弹窗在进入前仍要求显式选择模型。 |
| 保存单个原生产物 | [nativeMediaResultPersistence.ts](../../src/services/ai/nativeMedia/nativeMediaResultPersistence.ts) 的 `persistNativeMediaResult` | 通用任务、工作流、内置图片、音乐和剪辑转场共用。由调用方传原画布、媒体类型及适用的鉴权和取消信号，并决定候选顺序与回执结算。方法核验文件路径和内容摘要，同步接口的唯一首返按原流程先留存到原画布。 |

## 早期实施与验证记录

- 已补齐共享任务回执、CCC 异步图片适配、节点及批量交付、主窗口普通对话与 Agent/MCP 恢复入口，并补充回归源码。
- 2026-10-23 经用户追加授权进行复核：21 个相关测试文件、680 项用例通过；本批文件定向 ESLint、应用 TypeScript 类型检查及差异／UTF-8 静态核对通过。
- 测试 TypeScript 检查仍报告其他并发任务新增的 `tests/components/promptPolishPanel.test.tsx` 两处 props 断言类型错误，本批未修改该文件，不能将全仓测试类型检查记为通过。
- 本次未运行构建、桌面验收或付费请求。各真实渠道的字段兼容、响应正文中断、磁盘失败及多入口恢复仍需按下列步骤验证；自动化回归不能代替真实桌面交付验收。

## 复核修复

- 旧批次移入恢复节点后，原节点退出旧分组，旧任务恢复不会覆盖随后生成的单张图片。
- 查询取消保留原 `AbortError` 与调用方原因；保留 ComfyUI 断线任务恢复和本轮开始时间。
- CCC multipart 只有参考素材准备完毕、即将发起生成 POST 时才标记提交已发送；准备失败保留真实素材错误。
- APIMart 音乐明确的提交 HTTP 拒绝与状态未知分开处理；失败或中断均不重发生成。
- 节点直接续取对话任务时按需安装消息交付处理器；通用恢复能力判断由任务核心复用，工具不虚报支持的任务种类。
- 普通对话的 RunningHub 产物在消息保存并复核原任务身份后才清理记录，保存失败保留原任务。

## 桌面验收

前置：使用 Tauri 桌面端，配置可用的异步图片、视频、音频连接，准备一个测试项目。真实生成产生厂商费用，由用户自行选择执行。

1. CCC 文生图及带参考图生成，等待完成：预期识别任务 ID，查询完成后图片保存并显示；返回旧同步图片结果时仍可交付。
2. 任务已提交后断网：预期结束持续加载并保留原任务；恢复网络点击继续查询，厂商后台不新增生成任务。
3. 查询超时或响应正文不结束：预期本次查询可中止，节点进入暂停状态，重新打开项目仍能续取。
4. 让项目目录暂不可写：预期上游成功但本地交付未完成，保留恢复入口；恢复写入后续取并保存，成功回填后清理记录。
5. 暂停后再次生成：预期旧任务保留到独立恢复节点，新旧结果互不覆盖；旧回执不会清掉新任务。
6. 批量生成部分任务完成、部分查询失败：预期保留未交付任务，不为缺少的产物自动重发生成。
7. 主窗口对话和 MCP 执行媒体生成：预期绑定原消息及项目，失败后可列出并续取原任务，不写入其他会话；独立窗口仍回主窗口操作。
8. 提交响应在返回 ID 前中断：预期显示提交状态未知，提示去平台核对；不声称未提交、不自动重投。上游明确失败继续显示失败。

## 回滚

撤销本批代码即可回滚；新增任务字段为可选兼容字段，不清空原有记录，不迁移数据库。保留其他任务的未提交改动。

## 音频结果查询收口

2026-11-18 已接入共享查询，待用户验收。本批未运行自动化检查或真实厂商调用。

- 兼容 `/tasks` 的首次取回、旧回执续查及原生恢复均使用 `queryCompatibleMediaTask` 查询原 ID。音频签名地址保留字面逗号。交互入口沿用首条产物，原生恢复验证并保存有序的完整候选。查询 408／504 保留原任务以便续查。
- 旧 APIMart 音频回执复用 APIMart 任务请求和媒体解析，兼容原 `audios` 及旧的 `images` 字段。FlowMusic 和 Suno 的 `/music/tasks` 查询共用终态判断并识别取消。歌词查询只读取原阶段，下一阶段仍需现有授权的生成入口。
- ComfyUI 共用音频优先、视频兜底的候选类型顺序。动态工作流保留其末位图片兜底，新旧调用方沿用各自的候选数量和保存归属。三部分可独立回滚，沿用原回执结构。

在配置可模拟异步结果的 Tauri 测试项目中，分别验证兼容 `/tasks` 音频、原 APIMart 音频回执、FlowMusic 与 Suno。先检查首次取回，再让查询超时或项目目录暂不可写，恢复后点击「继续查询」。确认同一任务 ID、一次生成提交，且带逗号的签名地址可保存。检查歌词续查只回填歌词、取消结果正确结束，以及 ComfyUI 同时返回多个音轨和视频时按原目标交付。

在仓库根目录执行定向模拟验证：

```powershell
npx vitest run tests/services/apimartGen.test.ts tests/services/pollManager.test.ts tests/services/nativeMedia/nativeGeneralAsyncTask.test.ts tests/services/apimartMusic.test.ts tests/services/nativeMedia/nativeBuiltinAudioRecovery.test.ts tests/services/mediaProviderRegistry.test.ts tests/services/comfyWorkflow/comfyOutputs.test.ts tests/services/comfyWorkflow/comfyTaskRecovery.test.ts
```

## 生成轮询取消与回执归属

2026-11-18 首批改动已落地，待用户验收。本次未运行自动化检查或桌面验收。

- APIMart、兼容 `/tasks`、火山方舟、CCC、GRSAI、声明式模型协议、即梦和工作流把调用方信号交给 `registerNodePolling`。已取消的信号在登记前退出，清理使用本次登记返回的信号。无跟踪 ID 的调用沿用调用方信号。RunningHub 与 Workflow API 保留按消息登记的任务，Muse 沿用已有网页和原生取消流程。
- ComfyUI 文本、图片、视频和音频沿用工作流各自的回执。调用方取消时，本轮仍持有登记才更新恢复状态。节点已被取消或替换时，旧执行不能修改后续登记的回执。
- 即梦原生图片和视频的轮询登记覆盖等待阶段。停止等待后，已提交的 CLI 任务仍可记录迟到的任务 ID。旧项目的即梦清理按本次任务 ID 和尝试 ID 匹配，并保留视频转场回执规则。已有回执继续通过原任务 ID 查询，续查不重新提交。

桌面验收使用可记录请求的测试连接。在兼容 `/tasks` 的节点启动旧任务续查，再模拟同节点收到一个已取消的调用，确认原查询继续取回结果。用 ComfyUI 提交视频，查询中取消调用方，再续查，核对两次查询对应同一个 ID、生成只提交一次。用即梦原生入口在 CLI 返回前停止等待，核对迟到的 ID 仍可在重开后续查。分别回归普通画布节点、RunningHub 与 Workflow API 的纯消息结果归属，以及无跟踪 ID 的调用。回滚可单独撤销本批代码，无需变更或清空任务记录。

在仓库根目录执行定向模拟验证。

```powershell
npx vitest run tests/services/pollManager.test.ts tests/services/comfyWorkflow/comfyTaskRecovery.test.ts tests/services/apimartGen.test.ts tests/services/apimartMusic.test.ts tests/services/grsaiMedia.test.ts tests/services/nativeMedia/nativeBuiltinImageTask.test.ts tests/services/dreaminaResult.test.ts
```

## 节点音频交付与原生产物保存

2026-11-18 两批改动待用户验收。本次未运行自动化测试和 Tauri 桌面验收。

- **节点音频交付。** 旧项目音频节点及源音频节点的弹窗入口接入 `executeGeneration`，和画布生成共用保存、回填原节点、写输出历史和确认回执的流程。弹窗在调用前核对项目、节点及输入快照，旧项目仍要求明确选择模型。其他节点类型继续沿用各自的路由。
- **原生产物保存。** 通用任务、工作流、内置图片、音乐和剪辑转场共用单个 URL 的保存、文件路径检查与内容摘要核验。各调用方仍决定原画布、下载授权、候选顺序和何时结算回执。内置图片按原任务 ID 取回时，下载接收取消信号，摘要核验前后也检查取消。同步接口只有首个响应可取结果时，先在原画布留存结果，之后按既有流程交付。

桌面验收使用可观察生成与查询次数的测试连接。

1. 在旧项目的音频节点弹窗和画布分别触发生成。检查两种入口都向对应模型传入音色或音乐参数，各提交一次生成、回填原节点、写入一条输出历史。再检查源音频节点、工作流和原生项目的音频节点。项目设置了默认模型而旧弹窗的节点还未选模型时，确认弹窗提示选择模型。
2. 暂停音频结果下载或切换画布、替换节点，确认结果只交付给原节点。恢复可续查的任务，核对原任务 ID 和提交次数。
3. 用多个候选验收原生通用任务、工作流、内置图片、音乐和剪辑转场。核对原画布目录、候选顺序和摘要身份。下载内置图片时取消或切项目，回到原画布续查，生成提交数保持一次。同步接口的首返结果在切走后应留存在原画布，可在重开后交付。

两批可分别撤销代码回滚，沿用既有回执和目录布局。在仓库根目录执行对应的定向模拟验证。

```powershell
npx vitest run tests/components/nodeCriticalInteractions.test.tsx tests/services/audioSpeechSettings.test.ts tests/services/generationServiceReplicaLease.test.ts
npx vitest run tests/services/nativeMedia/nativeMediaLocalResult.test.ts tests/services/nativeMedia/nativeGeneralAsyncTask.test.ts tests/services/nativeMedia/nativeWorkflowTasks.test.ts tests/services/nativeMedia/nativeBuiltinImageTask.test.ts tests/services/nativeMedia/nativeBuiltinAudioRecovery.test.ts tests/services/nativeEditorProtocols.test.ts tests/services/nativeEditorMediaTaskRepository.test.ts
```
