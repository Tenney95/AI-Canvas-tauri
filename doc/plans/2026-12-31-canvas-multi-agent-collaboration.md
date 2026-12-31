# 画布多 Agent 协作节点与平台吉祥物互动方案（2026-12-31）

- **状态**：阶段 1–3 已全部实现，待用户验收（本次未运行测试与 Cargo 检查）。
- **关联模块**：[画布与项目模块](../画布与项目模块.md)、[对话助手-Agent能力实施方案](../对话助手-Agent能力实施方案.md)、[桌面运行时与安全模块](../桌面运行时与安全模块.md)。

## 1. 目标与核心形态

在无限画布上引入可视化多 Agent 协作能力，与 AI Canvas 已接入的 **10 款外部 CLI 执行器**（Codex、Antigravity、Claude Code、OpenCode、Cursor CLI、GitHub Copilot CLI、Kimi Code CLI、Cline、WorkBuddy / CodeBuddy、豆包 CLI）以及全部内置／自定义文本模型打通：

1. **节点形态（独立节点 + 可选编排组）**：新增 1 个专注节点类型 `ai-agent`（每个节点代表一位角色与执行器），通过现有画布连线自由串行、并行或形成有限轮次审稿回环；需要全局启停、总预算与共享任务目标时，复用现有 `group` 节点一键开启「Agent 协作组」编排态（不新建第二套父子分组机制）。
2. **主 Agent 动态编排（支持 1 个或多个）**：任意 `ai-agent`（外部 CLI 与内置文本模型平等支持）均可标记为「主 Agent（Lead）」，按 `Plan`（虚影预览）/ `Confirm`（默认，逐批确认）/ `Auto`（硬预算内自动执行）三档策略，通过宿主白名单结构化提案自由创建、修改托管子 Agent 与连线，并经 `commitToHistory()` 一次性写入支持 `Ctrl+Z` 整批撤销。
3. **双执行模式**：
   - **内容与创意流模式（默认，阶段 1–2）**：纯文本／结构化内容协作，上游可接文本、Markdown、分镜、图片描述及其他 Agent 输出，产物自动进入 `promptResolver.ts` 供下游生图、生视频、Markdown、分镜节点消费；保持现有外部 CLI 隔离目录与 fail-closed 安全边界。
   - **本地工作区模式（显式授权，阶段 3）**：对标 Zoes ADE，按需授权本地代码／项目目录（Rust `path_policy.rs` + 原生确认），支持可选 Git worktree 并行隔离、受控 CLI 写入审批，并将改动摘要与 diff 列表沿连线传给下游审阅／测试 Agent。
4. **平台吉祥物与连线互动（风格 A：节点驻场 + 连线送信）**：每个 `ai-agent` 节点顶部驻场对应平台的轻量原创矢量吉祥物（SVG + CSS/Motion 姿态机，不创建 WebGL 上下文）；消息沿连线传递时，发送方挥手抛出带平台主色的信使包并闪现 2 秒摘要气泡，信使沿曲线平滑滑向接收方，接收方点头接棒开工。

## 2. 平台吉祥物系统与连线互动规范

### 2.1 视觉与版权边界
- 不直接使用厂商受版权保护的原版吉祥物插画，统一采用**原创简约矢量（SVG）角色体系**，以各平台高辨识度配色与特征配饰区分：
  - `codex-app-server`：青绿几何花结小机器人
  - `antigravity-acp`：极光紫悬浮光环宇航员
  - `claude-code`：暖陶土色星芒触角精灵
  - `opencode-acp`：靛蓝终端方块精灵
  - `cursor-acp`：霓虹青发光光标帽精灵
  - `copilot-acp`：深海蓝飞行护目镜小章鱼
  - `kimi-acp`：月白弯月徽章精灵
  - `cline-acp`：琥珀机械齿轮小工匠
  - `workbuddy-acp`：腾讯蓝企鹅工牌小助手
  - `doubao-acp`：青柠微笑豆子精灵
  - 内置／自定义文本模型：沿用 AI Canvas 原创柔和圆球精灵（按厂商语义色区分光环，例如 OpenAI / Anthropic / Gemini / DeepSeek / 方舟等）
- **主 Agent 标识**：当 `isLead === true` 时，驻场吉祥物佩戴迷你指挥帽／星冠微标。

### 2.2 姿态状态机与连线送信动效
- **9 种轻量姿态**：`idle`（慢呼吸 + 偶发眨眼）、`queued`（轻晃待命）、`thinking`（歪头 + 思考点）、`streaming`（前倾打字／边缘微光）、`handoff`（挥手递出）、`receiving`（点头接住）、`approved`（轻蹦欢呼）、`revising`（摇头／冒汗提示修订）、`summoning`（主 Agent 召唤新节点挥棒）、`error`（晕眩图标）。
- **连线送信层（`CanvasAgentHandoffLayer`）**：
  - 仅在存在活动交接事件（`activeHandoffs` 内存订阅）时渲染，**空闲画布零额外 DOM 与零计算开销**。
  - 复用 `getCanvasEdgePath()` 计算出的真实 SVG 曲线路径，使用 CSS `offset-path` / `requestAnimationFrame` 沿弧长推动平台主色信封／光球（约 `650ms`）从发送节点滑向接收节点，并在发送／接收节点角部展示最多 2 秒的一句话交接气泡（如「初稿完成」「2 处待改」「收到，开始修订」）。
- **性能与无障碍降级**：读取 `readMotionLevel()`（`performanceMode` 与 `prefers-reduced-motion: reduce`）自动关闭呼吸／飞行／弹跳动效，降级为静态矢量头像与简洁状态徽章；不使用 Three.js WebGL，不触碰浏览器 WebGL 上下文上限。

### 2.3 与现有画布 UI 的视觉协调规范
- **完全沿用既有画布节点骨架**：`AgentNode` 复用 `.node-wrapper` + `.node` 外观表面、`NodeLabel` 顶部标签、`NodeToolbarShell` 单选悬浮工具栏（运行／沿链运行／设为审稿／设为主 Agent／打开配置，不在卡片正面堆砌多余按钮）、标准左右 `Handle` + `GooeyBtn` 连接手柄与 `ResizeHandle` 四边拉伸，与 `TextNode`、`MarkdownNode`、`AiAppNode` 保持同一套圆角、边框、阴影与字号层级。
- **深浅主题与令牌体系**：卡片表面、边框、文字与弹窗控件全部使用 `base.css` 的 `--theme-*`、`--brand` 与 `ui-*` 组件类（弹窗复用 `ModalOverlay` 与 `Select`），平台主题色仅通过 `color-mix(in srgb, ...)` 以低饱和微光／小徽章方式点缀，避免高饱和色块破坏深浅两套主题（含液体玻璃外观）的整体协调度。
- **克制且精致的吉祥物站位**：驻场矢量吉祥物以紧凑尺寸（约 `34×34px`）自然趴伏／悬浮在节点右上沿（与现有界面风格呼应），气泡与连线信使采用磨砂胶囊样式、低振幅弹性曲线，既生动有辨识度又不遮挡正文与连线。

## 3. 安全边界、持久化与兼容性

- **持久化（零数据库升级）**：
  - `ai-agent` 节点及 `group` 协作组元数据均作为普通画布节点字段（`BaseNodeData.canvasAgent`、`BaseNodeData.agentGroup`）存入既有画布 JSON 与目录 SQLite 工程库，**阶段 1–2 无需提升 `DB_VERSION`，无需新增 npm / Cargo 依赖，无需修改 `tauri.conf.json` 权限**。
  - 持久化数据**严禁包含** API Key、令牌、本地绝对路径、工作区 grant 句柄或运行时中止控制器；工作区 grant 仅驻留内存并绑定当前项目会话。
- **防失控与防重投红线**：
  - 审稿回环强制上限（默认 2 轮，硬上限 5 轮）；单次协作流强制 `maxCalls`（默认 12，硬上限 40）与 `maxOutputChars`。
  - 主 Agent 不得自动将子 Agent 提权为 `isLead`、不得自动开启 `workspace` 本地目录权限、不得修改协作组外或其他主 Agent 托管的节点。
  - 所有画布写回统一校验 `projectId`、`canvasRevision` 与 `canvasDerivationGuard`，单轮编排仅调用一次 `commitToHistory()`。
  - 应用重启后未完成的画布 Agent 运行态一律恢复为 `paused`，绝不自动重投外部请求。
- **旧数据兼容**：不含 `ai-agent` 节点的旧项目读取、保存、导出与导入行为 100% 不变；旧版 `group` 节点缺少 `agentGroup` 字段时维持原有普通分组表现。

## 4. 分阶段实施路线图与文件范围

按可单独验证、可独立回滚的小步推进，每阶段完成后再确认进入下一阶段：

### 阶段 1：核心 `ai-agent` 节点 + 平台矢量吉祥物 + 创意流连线调度 + 送信动效（零 Rust／权限改动）
- **新增文件（10 个，不含测试与样式微调）**：
  1. `src/types/canvasAgent.ts`：定义 `CanvasAgentData`、`CanvasAgentRolePreset`、`CanvasAgentStatus`、`CanvasAgentHandoffEvent`、`CanvasAgentHistoryItem` 等领域类型与规范化校验。
  2. `src/components/shared/mascot/platformMascots.tsx`：10 款外部 CLI + 内置文本模型原创轻量矢量 SVG 吉祥物、配色表与姿态表现组件（支持 `isLead` 徽标与 `motionLevel` 降级）。
  3. `src/styles/canvas-agent.css`：节点卡片、吉祥物姿态动画、送信气泡与连线信使样式（仅使用 `base.css` 变量与 `transform`/`opacity`，含 `prefers-reduced-motion` 与 `data-performance-mode` 降级）。
  4. `src/services/canvasAgent/canvasAgentHandoffStore.ts`：纯内存的连线送信事件与节点短暂微表情订阅（不污染画布持久化状态，不触发多余历史快照）。
  5. `src/services/canvasAgent/canvasAgentGraph.ts`：画布 `ai-agent` 拓扑解析（识别上下游输入、普通 DAG 边、局部审稿回环边、拓扑分层与防环校验）。
  6. `src/services/canvasAgent/canvasAgentRuntime.ts`：创意流调度引擎（单节点运行、从当前节点沿链路运行、并行分层调度、有限轮次 `PASS`/`REVISE` 审稿回环、流式输出写回、`projectId` 与 `canvasDerivationGuard` 保护、取消与预算控制；底层复用 `teamModelExecutor.ts` 与 `externalAgentRegistry.ts`）。
  7. `src/components/nodes/AgentNode.tsx`：`ai-agent` 节点主卡片（驻场矢量吉祥物、角色与执行器徽章、实时流式摘要、气泡反馈、运行／停止／沿链运行／配置按钮、审稿轮次状态，懒加载挂载）。
  8. `src/components/nodes/AgentNodeDialog.tsx`：双击展开的 Agent 详细配置与交接记录弹窗（复用 `ModalOverlay`、角色提示词编辑、执行器／模型／思考强度选择、审稿模式开关、历史交接记录查看）。
  9. `src/components/canvas/CanvasAgentHandoffLayer.tsx`：订阅 `canvasAgentHandoffStore`，沿真实边路径渲染飞行信使与短气泡，空闲时返回 `null`。
  10. `tests/services/canvasAgentRuntime.test.ts` 与 `tests/components/agentNode.test.tsx`：覆盖拓扑解析、审稿回环上限、取消／切换项目防污染、以及吉祥物／节点渲染与降级。
- **修改既有文件（12 个，不含 3 语词典）**：
  1. `src/types/index.ts`：`NodeType` 增加 `'ai-agent'`，`BaseNodeData` 增加可选 `canvasAgent?: CanvasAgentData`，`NODE_TYPE_CONFIG` 注册 `'ai-agent'`。
  2. `src/index.css`：引入 `./styles/canvas-agent.css`。
  3. `src/services/uiNodeCreationData.ts`：为 `'ai-agent'` 初始化默认尺寸与初始 `CanvasAgentData`。
  4. `src/services/ai/promptResolver.ts`：支持下游节点读取上游 `'ai-agent'` 节点的 `outputText`（与 `ai-text` 保持一致）。
  5. `src/components/Canvas.tsx`：在 `nodeTypes` 懒加载注册 `'ai-agent': AgentNode`，并在画布视口内挂载 `CanvasAgentHandoffLayer`。
  6. `src/components/Sidebar.tsx`：侧栏新增「Agent 节点」入口。
  7. `src/components/canvas/CanvasContextMenu.tsx`：右键画布菜单新增「智能体节点」。
  8. `src/hooks/useConnectionDropMenu.ts` 与 `src/components/canvas/ConnectionMenu.tsx`：支持从文本／Markdown／图片／Agent 节点拉线新建下游 `ai-agent` 节点，或从 `ai-agent` 拉线新建下游生图／视频／文本／Agent 节点。
  9. `src/components/canvas/MiniMapNodeStats.tsx`：小地图统计与配色支持 `'ai-agent'`。
  10. `src/store/store.clipboard.ts`、`src/store/store.history.ts`、`src/hooks/useNodeContextMenu.ts`：支持复制粘贴（重置运行态与新 ID）、历史快照安全字段与节点右键菜单兼容。
  11. `src/i18n/locales/{en-US,ja-JP,ko-KR}/*.ts`：补齐全部新增中文文案的英、日、韩翻译。

### 阶段 2：多主 Agent 动态编排 + `GroupNode` 升级「Agent 协作组」
- **核心范围**：
  - `src/services/canvasAgent/canvasAgentOrchestrator.ts`：主 Agent 白名单提案解析器（支持外部 CLI 结构化 JSON 区块与内置模型工具）、安全策略校验（禁止提权／越权、硬上限校验）、防重叠自动布局与批量 `commitToHistory()` 写入。
  - `src/components/canvas/LeadProposalOverlay.tsx`：`Plan` 虚影预览与 `Confirm` 变更确认浮条（一键「应用并启动」「仅应用到画布」「放弃」）。
  - `src/components/nodes/GroupNode.tsx` 与 `src/store/store.nodes.ts`：当分组包含 `ai-agent` 时支持一键切换为「Agent 协作组」，在分组顶栏提供全局运行／暂停／停止、预算配置与成员状态聚合。
  - 对应单测（提案安全拦截、多主 Agent 作用域隔离、确认／回滚、协作组调度）。

### 阶段 3：本地工作区协作模式与并行 Git worktree（对标 Zoes ADE，需单独确认 Rust 安全与权限）
- **核心范围（实施前将逐项确认 Rust 命令与 `src-tauri/permissions/*.toml` 变更）**：
  - Rust 原生工作区绑定校验（复用 `path_policy.rs`，拒绝 `secrets/`、`agent-private`、`plugin-private` 及系统受限目录）、可选 Git worktree 创建／清理／diff 提取命令。
  - 外部 CLI 运行时在显式工作区授权与用户审批下切换为受控工作区执行，支持命令审批卡片与变更摘要／diff 沿连线传递给下游审阅 Agent。

## 5. 回滚与验收标准

- **回滚方案**：三阶段均独立提交。阶段 1 仅增前端节点与运行时，如需回滚直接 `git revert` 该阶段提交，不会影响现有项目数据结构、对话助手或外部 CLI 设置。
- **阶段 1 验收项（待实现后由用户验收）**：
  1. 侧栏／右键／拉线均可创建 `ai-agent` 节点，可分别绑定 Claude Code、Codex、Antigravity、Cursor、OpenCode、Copilot、Kimi、Cline、WorkBuddy、豆包或任意内置文本模型。
  2. 节点顶部清晰展示对应平台原创矢量吉祥物，运行期间状态切换与气泡提示流畅；切换「性能模式」或系统「减少动态效果」时自动降级。
  3. 串联 2–3 个不同平台的 `ai-agent` 节点（含 1 条审稿回环边），点击「沿链运行」可见连线上平台信使飞行、接收方接棒、回环在上限内收敛，且下游生图／文本节点能直接读取最终 `outputText`。
  4. 停止任务、切换项目、删除节点或 `Ctrl+Z` 撤销后无残留状态、无迟到写回；重启后未完成任务不自动重投。
