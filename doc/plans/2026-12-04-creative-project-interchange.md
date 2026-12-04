# 创作项目数据互通提案

**状态**　架构评审稿，2026-12-04。用户已定标：以 **AI Canvas 下一大版本采用的最新原生项目结构**为唯一互通标准。源码基线为 AI Canvas `c4c49c8d`、NovelWriter `dfda2a4`。本文区分现行格式与拟新增能力；本轮未运行应用或跨端测试。

## 1. 目标与首个可交付流程

作者在 NovelWriter 将第 2、3 章改编成第 1 集，给两个角色写对白。导演在 AI Canvas 调整镜头「3a」的时长，补一张参考图。回到 NovelWriter 后，作者能看到新时长与参考图，章稿、分集剧本和角色对白仍在原位。作者再改角色名，两端都能定位原卡和该角色的出场镜头。第三方分镜工具只实现项目、分集、镜头和图片，也能参与这条流程。

**AI Canvas 定义跨软件交换的字段、对象身份、引用和版本。** 按当前源码，完整项目的实现基线是原生 `.aicanvas` v4 与内嵌的 Project Exchange v2，交付以 AI Canvas 下一大版本冻结的原生格式为准。NovelWriter、第三方 SDK、新接口和端到端样例统一使用该版本。旧项目结构的读取、迁移、回退写包和兼容验收均划出本专项。独立创作资产沿用现行 `.aicassets` v1。第一阶段先做文件往返，再把同一套数据校验和写入操作接到可选的桌面连接或 MCP。

```mermaid
flowchart LR
    NW["NovelWriter · Rust 桌面 / Python CLI"] <--> NA["书稿与制作数据适配器"]
    AC["AI Canvas · 原著 / 工作台 / 画布"] <--> CA["作品与画布适配器"]
    NA <--> P["AI Canvas 标准数据 · v4 / Exchange v2"]
    CA <--> P
    P <--> T["第三方工具"]
    P --- F["完整 .aicanvas / 独立 .aicassets"]
    P --- L["按 AI Canvas 字段读取和提交变更"]
```

## 2. 两个仓库目前能互通到哪里

下表区分两端当前的读写路径与拟补齐的部分。NovelWriter 链接按本机两个仓库并列放置解析。

| 对象 | NovelWriter | AI Canvas | AI Canvas 标准需补齐 |
|---|---|---|---|
| 项目与分集 | Rust 用作品 slug 派生项目与谱系 ID，用集序派生分集 ID。连续导出的版本父列表为空 | 原生模型分开保存作品、分集正文和画布。原生项目更新会寻找共同版本 | 持久化独立作品身份、分集身份和同步基线；改名、重排、复制为新作品有明确语义。[导出身份](../../../NovelWriter/desktop/src-tauri/src/files/archive_v4.rs#L120) · [导出修订](../../../NovelWriter/desktop/src-tauri/src/files/archive_v4_canonical.rs#L291) · [Canvas 模型](../../src/types/project.ts#L47) · [已有项目更新](../../src/services/nativeProjectUpdateService.ts#L101) |
| 小说 | 原稿按章保存，可重建合集；桌面项目包投影为原著文本 | 原著编辑和章节定位已有入口，目前章节索引 ID 含正文偏移。原文编辑草稿上限为 2 MiB | 按章保存 ID、正文、顺序。超限长篇允许分章交换，合卷编辑受限时给出明示。重排章节后仍能定位引用。[书稿存储](../../../NovelWriter/desktop/src-tauri/src/novel/storage.rs#L191) · [章节索引](../../src/services/seriesSourceService.ts#L94) · [编辑上限](../../src/services/originalWritingService.ts#L202) |
| 剧本 | 制作包持有分集剧本、对白等数据；现有从文本导入的桌面入口用于拆章建书 | 支持作品级、分集级已保存剧本；对外部保存已有摘要检查和正在编辑时的保护 | 明确剧本所属、修订与改编来源。小说章、剧本场次、制作资产库中的场景各有身份。保持原稿与改编稿独立。[制作资料](../../../NovelWriter/desktop/src-tauri/src/novel/detail.rs#L272) · [文本导入](../../../NovelWriter/desktop/src-tauri/src/novel/presets.rs#L149) · [已保存剧本写回](../../src/services/wsagentScriptSlots.ts#L88) |
| 分镜 | Rust 将制作段投影成镜头表的一行，行 ID 来自下标，对白拼成字符串，并填入默认景别和运镜 | 镜头行有独立 ID、可为「3a」的显示镜号、时长、画面格和成片格。表存于画布节点 | 支持段与镜头的粒度差异、结构化对白、显式媒体绑定。一个分集可以有多张表，不能按集号或行号覆盖。[制作段](../../../NovelWriter/desktop/src-tauri/src/drama/shotlist_compiler.rs#L164) · [分镜投影](../../../NovelWriter/desktop/src-tauri/src/files/archive_nodes.rs#L119) · [镜头行](../../src/types/shotlist.ts#L135) |
| 角色 | 角色设定、造型与音色分开保存，部分生成 ID 依赖本轮排列 | 角色属于作品共享库或全局库，有别名、关系、形象等信息。独立资产包导入会重新分配 ID；分集另有出场清单 | 区分角色实体、变体、分集出场及对白引用。重名或只有文字标签时保留待匹配项，由人决定绑定。[角色生成](../../../NovelWriter/desktop/src-tauri/src/drama/asset_stylist.rs#L151) · [人物定义](../../src/types/dramaAssets.ts#L204) · [资产包导入](../../src/services/dramaAssetTransferFormat.ts#L342) |

**NovelWriter 导出入口的改造起点。** Rust 桌面端已生成 `.aicanvas` v4 和内嵌的 Exchange v2，可用作新版适配起点；Python CLI 目前仍生成 `.aicanvas` v2，需把项目导出直接切换到目标原生格式。现有生产端测试检查各自的产物，跨端往返须用 AI Canvas 原生项目和两个实际接收端验证。[Python 项目包](../../../NovelWriter/src/novel_writer/exporter.py#L618) · [Rust 项目包](../../../NovelWriter/desktop/src-tauri/src/files/archive_v4.rs#L299) · [Python 用例](../../../NovelWriter/tests/test_novel_writer.py#L234) · [Rust 用例](../../../NovelWriter/desktop/src-tauri/src/files/project_archive.rs#L169)

**已有同机互联可以借鉴。** WSAGENT 先配对作品，再交换剧本与部分角色字段。它已有版本检查、草稿延期、同字段冲突和图片取回经验。AI Canvas 的 MCP 也有角色与镜头的专用工具。建议提取适配层可复用的保存与比较逻辑，让已有配对客户端继续按其原协议工作。[WSAGENT 互联](./2026-11-19-wsagent-shared-project.md) · [角色字段合并](../../src/services/wsagentCreativeMerge.ts#L36) · [分镜工具](../../src/services/chat/tools/shotlistTools.ts#L177)

## 3. AI Canvas 数据标准与缺口

`.aicanvas` v4 包含 `manifest.json` 和 `project.json`、`episodes.json`、`canvases.json`、`contents.json`、`exchange.json`。接收端校验清单、媒体大小和 SHA-256，并对照业务文件重建并校验交换快照。Exchange v2 使用 `lineageId` 标识来源，`rootProjectId` 标识作品，以 `kind + scopeId + id` 定位实体，按 `references` 校验引用。有效身份沿用既有 ID；名称、章序、集序和显示镜号用于展示及排序。显式复制为独立作品时创建新作品来源并按 AI Canvas 的复制规则重映射引用。[归档合同](../../src/types/projectArchiveV4.ts#L15) · [归档读取](../../src/services/projectTransfer/projectArchiveV4.ts#L337) · [交换快照校验](../../src/services/projectTransfer/projectExchangeV2Format.ts#L249)

| 对象 | 使用 AI Canvas 的现行结构 | 为无损往返补齐的能力 |
|---|---|---|
| 项目与分集 | `ProjectRecord`、`EpisodeRecord`、`CanvasDocument` 的归档对象；沿用 `projectId`、`canvasId`、`orderRank` 和 `displayNo` | NovelWriter 保存 AI Canvas 作品谱系、逻辑分集及画布 ID 映射。同名、改名、调序都能按原身份更新。独立作品沿用独立画布规则。[项目与分集](../../src/types/project.ts#L47) |
| 小说 | 作品内容的 `originalWork` 与原文文件引用 | 在 AI Canvas 原著模型补可持久化的章节 ID、顺序、标题和逐章正文引用。整卷文本供现有工作台呈现；超出编辑限制时按章读取。保留空行、首尾空白和 Unicode，文字位置绑定到对应修订。[原著模型](../../src/types/index.ts#L474) |
| 剧本 | 作品级 `script`，分集使用 `EpisodeContent` 的 `script` 和 `scriptFile`，沿用已有保存与引用语义 | 在 AI Canvas 的作品／分集内容补改编来源关系，允许多章改编为一集，也允许一章用于多集。正文与基于某次修订的场次索引分别记录。分集回写只更新目标稿件。[正文模型](../../src/types/project.ts#L63) |
| 分镜 | `ai-shotlist` 节点和 `ShotRow`。Exchange v2 已把行拆成 `kind: "shot"` 实体，以画布 ID 作为 `scopeId`，由节点的 `shotlistRowsIds` 表示表内顺序与归属。沿用 `shotNo`、`duration`（秒）、`dialogue`、`frame`、`video` 等字段 | 在 AI Canvas 分镜模型补可选制作段、段与镜头映射、带角色引用的结构化对白和表演提示。现有对白文本继续用于展示和编辑；只有整段数据时保留粒度。多表时按节点和行定位，遇到同画布行 ID 冲突先解决身份。[镜头行](../../src/types/shotlist.ts#L135) · [归档拆分](../../src/services/projectTransfer/projectArchiveV4.ts#L114) |
| 角色 | 作品的 `dramaAssets.characters`、分集的 `assetRoster` 和原生角色／变体引用。独立交付整份资源可用 `.aicassets` | 往返沿用项目交换角色 ID，资产包导入在重分配 ID 时记录映射。无可靠目标的关系保留原文字，待人确认。全局角色须经用户选入项目。[人物定义](../../src/types/dramaAssets.ts#L204) · [资产包映射](../../src/services/dramaAssetTransferFormat.ts#L376) |
| 素材 | 沿用 `ProjectExchangeMedia`、`exchange.json` 的文件映射和 `assets/` 归档路径。图像、视频、音频、文件各用本有类型及摘要 | 素材字节可按摘要去重，角色主图、分镜参考图及成片分别绑定各自的字段和引用。[媒体结构](../../src/types/projectExchange.ts#L22) · [文件映射](../../src/types/projectArchiveV4.ts#L80) |

新增字段先进入 **AI Canvas 业务模型和归档映射**。逐项核对原生读取器、校验器、摘要和重建逻辑；若字段扩展需要调整引用、必需字段或摘要语义，在下一大版本冻结前确定目标归档版本。稳定章节、改编关系、制作段和结构化对白在能力落地前按转换预览列出缺口；AI Canvas、NovelWriter 与 SDK 以同一目标版本的基准项目验收。

**写入与编辑权限。** 保存原著只更新原著，作品可提示改编稿来源有新修订。镜头时长只更新对应行；显式清空参考图与未提供该字段分别处理。第三方适配器声明支持的实体、字段、入口版本、媒体和体积限制。只改时长的客户端提交这一个字段，由接收端基于完整数据应用和保留其他字段；重写整包的客户端必须维持既有内容和引用闭包，遇到转换损失先提示。编辑创作字段的授权独立于画布布局、生成参数、凭据、对话或付费任务权限。

## 4. 完整归档与第三方操作接口

**离线首发。** NovelWriter 按目标原生格式导出 `.aicanvas`，AI Canvas 用项目库导入或预览更新，再导出同来源的正式归档返回 NovelWriter。独立角色与参考资料沿用 `.aicassets`。项目数据以目标版本的原生读取和校验结果为准。按当前基线，`exchange.json` 是包内交换记录，Exchange v2 快照要求 `complete: true` 和完整引用闭包。

**第三方轻量接入。** 第三方可以通过 SDK 读取完整归档，或使用下面拟议的 AI Canvas 操作接口。查询可以只返回一集或一张表，提交可以只改一个允许字段。字段名、值、实体键和版本引用沿用 AI Canvas 标准。局部查询结果及写入指令是接口消息；归档器输出目标原生版本的完整快照。缺项在局部视图和字段改动中不传播删除。

| 操作 | 输入 | 输出及保证 |
|---|---|---|
| `capabilities` | 调用端支持的 AI Canvas 归档、规范或操作版本 | 共同版本、可用实体、可读写字段、可保留能力、允许的大小 |
| `read` | 已授权作品、范围和所需字段 | AI Canvas 项目谱系、基线 `canonicalVersion/revisionId`、项目实体及字段覆盖范围、依赖和素材引用。完整归档通过 `.aicanvas` 导出 |
| `preview` | 原生包或字段改动、目标作品、可选冲突选择 | 逐项列出新增、更新、无变化、冲突、延后、缺失素材及转换损失。若需选择，携选择重新预览。可提交时才签发短期 `planId`，绑定目标、输入摘要、目标版本和选择 |
| `apply` | 最终 `planId` 与输入 ID（原生 `packageId` 或请求 `requestId`） | 复核目标、权限、基线和已绑定选择后提交。回执含原输入 ID、谱系、作品映射、已接受字段与接收端新修订 |
| `receipt` | 对端配对、作品谱系、输入类型及输入 ID | 返回已持久化结果。成功回执只推进该对端已确认的对象和字段范围 |

首次接收完整项目包，用户选择新建关联作品或明确绑定已有作品。提交时记录对端、`lineageId`、逻辑根和本地作品映射。再次收到同包，恢复原目标和回执；同来源的新包沿用配对并核对基线。同名作品始终按用户选定的目标和谱系处理。独立副本按 AI Canvas 的复制路径生成新来源。离线包中的自报客户端名称只供展示。

**在线绑定。** 同机 API 或 MCP 封装上述操作，沿用 AI Canvas 的项目授权及保存服务。大正文和二进制使用有界原生传输或宿主授予的短期素材／包句柄，句柄绑定会话与作品。第三方仍可离线处理原生包；在线入口的授权和撤销由 AI Canvas 正常执行。[现有 MCP 请求边界](../../src-tauri/src/mcp/bridge.rs#L42)

**第三方最小写入示例。** 第三方读到分镜表及对应的 AI Canvas 项目修订，再将一个镜头改为 4.5 秒。下例为拟议 `preview` 请求的字段改动部分；实体键与 `base` 来自前一次读取。只有 `fields` 指定的字段参与更新。接收端校验该行仍归对应画布和分镜表。首版将移除关联与删除实体分开处理；实体删除需要单独能力。

```json
{
  "requestId": "8ef309dc-265e-4960-91a2-1b0df933bb62",
  "lineageId": "lineage-demo-series",
  "rootProjectId": "demo-series",
  "base": {
    "canonicalVersion": 2,
    "revisionId": "09bbfb5b59341a468d22bd99cd33862c9422fea87bc902223c69006cf091f3d2"
  },
  "operations": [{
    "op": "update",
    "entity": { "kind": "shot", "scopeId": "canvas-ep-1", "id": "shot-3a" },
    "fields": { "duration": 4.5 }
  }]
}
```

设本机也已把同一镜头从 4 秒改为 6 秒，预览返回 `CONFLICT` 及 `duration` 的三值 4 / 6 / 4.5（基线／本机／传入，单位秒），由人选定。若本机仅改了备注，基线可用时可以合并。只读软件可独立接入读取能力。

## 5. 身份、合并与失败恢复

1. **配对与身份。** 各端保存 `(lineageId, kind, scopeId, id) ↔ 本地实体定位` 和已确认的 AI Canvas 修订。NovelWriter 的 CLI 与桌面端共用项目域映射及写锁。首次接收时，沿用可证明的映射，其他对象可新建或人工确认。重名角色、同一显示镜号及相同 slug 只供查找候选。原始数据和展示投影分别保留，避免归档来回时被格式化。
2. **修订与三方比较。** 沿用 AI Canvas 的规范序列化、`contentDigest`、`revisionId` 和父版本引用。NovelWriter 首次出包可创建稳定起始版本；首次导入或回传后保存完整已接收的 Canvas 基线，以它作为后续编辑的父版本，提供接收方所需的共同祖先快照。局部读携带源项目修订，局部改动由持有完整作品的一端校验后构造新修订。相同谱系或裁剪边界只提供身份或历史边界；缺共同快照时要求补齐，或转人工合并。[版本构造](../../src/services/projectTransfer/projectExchangeV2Format.ts#L305) · [共同基线查找](../../src/services/projectTransfer/projectExchangeV2Format.ts#L442)
3. **操作粒度。** 同一字段只有一端修改，采用该值；两端改成相同值，记无变化；改成不同值，预览显示三值。正文整字段冲突保留两版供比对，分集排序和同一表的镜头排序首版按整条有序 ID 列表比较。列表对象自身的文字可独立合并。全量快照也在显式范围与能力内生成字段级差异，局部快照中省略的对象和字段一律保留。涉及丢失的投影需由用户明确选择才进计划。
4. **重试与原子性。** 每个作品串行提交。相同重放键和相同规范化请求摘要返回既有回执，同键不同内容返回 `IDEMPOTENCY_MISMATCH`。提交前再次核对全部受影响对象、依赖及当前项目，过期计划返回 `STALE_PLAN`。媒体先暂存并校验，再写正文、映射、基线和回执。单库用事务；文件与数据库混用时用写前日志、暂存和恢复点，重启时先恢复或回滚，再开放项目读写。预览中存在未处理冲突时整批暂停。回执遗失先查询，已应用的数据不得重复创建或再次生成。
5. **边界与错误。** 预检应在业务写入前验证对象归属、引用类型、档案条目、重复 ID、媒体大小／解压总量与摘要。有未提供的依赖时可从同一作品已授权对象中解析，仍缺失则返回 `MISSING_REFERENCE`；缺素材返回 `MISSING_BLOB` 并可补传。权限不足、编辑草稿占用、无法保留字段分别返回 `FORBIDDEN`、`EDITOR_BUSY`、`LOSSY_MAPPING`。禁用绝对路径、目录穿越、链接和特殊归档项，声明的 MIME 与实际内容须核对。配对撤销或切换作品后，旧句柄和未提交计划失效。

重放键使用「对端配对 ID、作品谱系、输入类型、`packageId` 或 `requestId`」。两家编辑器离线修改同一张表时，分别保留各自确认的字段范围及发送／接收修订。按请求的版本引用查找完整基线；甲的回执只推进甲的确认位置，乙也可基于自己的已知修订写回。共同版本已回收时，客户端重新读取或进入人工核对。

## 6. 协议维护与两端实施

| 架构选择 | 采用理由 | 代价与边界 |
|---|---|---|
| AI Canvas 原生格式为准 | 复用项目归档、Exchange v2、既有字段、版本链和合并逻辑。第三方可选完整包或局部操作 | 完整包生产者要遵循引用闭包、归档映射与规范序列化。SDK 承担这些工作，局部客户端只需处理已声明的字段 |
| 文件优先，在线沿用相同入口语义 | 文件可离线调试和交付。桌面 API／MCP 复用项目授权、预览和写入逻辑 | 首期需要显式交换文件，联机传输留待后续。各软件的文件保存、草稿与恢复仍走各自事务 |
| AI Canvas 单处维护接口合同 | AI Canvas 仓库维护目标原生归档与操作的 JSON Schema、读写规则、正反样例和版本变更；支持 TS、Rust、Python 等客户端 | NovelWriter 和 SDK 固定依赖 AI Canvas 下一大版本冻结的合同，随该版本验证发布。归档、Exchange 和操作接口各自声明版本；版本不受支持时在预览阶段提示。[JSON Schema 2020-12](https://json-schema.org/draft/2020-12) |

| 阶段 | 双方落点 | 可交付与回退 |
|---|---|---|
| P0 固化标准基线 | 在 AI Canvas 以 v4／Exchange v2 为起点固化下一大版本项目合同、操作和错误字典、ID 与摘要说明、正反样例。由原生导出器生成基准样例，NovelWriter 和 SDK 以接收方视角核对 | 第三方离线读取基准样例，按规范得到同一内容摘要和项目修订。明确章节、制作段等原生扩展的落地版本。样例缺席视作失败 |
| P1 文件双向 | NovelWriter Rust 基于现有 v4 导出器补稳定 ID、版本链及反向读取；Python CLI 的项目交换直接切换到同一目标版本。两条路径共用合同用例、身份映射及基线语义。AI Canvas 走原生项目导入、预览更新和恢复点 | 先做项目、分集与现有 `ShotRow` 的有条件回写，再在 AI Canvas 落地原著章节、改编来源、制作段和对白后验证五类完整往返 |
| P2 同机连接 | 两端 UI 增加「连接作品」「预览变更」「查看冲突」；在项目授权内提供快照、提交和回执查询。MCP 复用同一执行器 | 断线、应用重启、切换项目和重复调用可恢复。解除配对后，本地稿件和已取回的素材仍可使用。现有 WSAGENT 配对单独保留 |
| P3 第三方发布 | 发布 AI Canvas 格式文档、原生包样例、只读 SDK、字段修改参考实现和语言无关的符合性用例 | 新开发者可用同一套 AI Canvas 字段实现「读取一集 → 改一个镜头 → 收到回执」。后续在 AI Canvas 合同中维护可协商的新增能力 |

应用端实施前需核对原生项目映射的存放位置、NovelWriter 外部手动重排后的身份修复入口、项目复制与恢复点保留策略。优先验证已有服务可承载的部分，再确定是否需要扩展原生数据模型或桌面权限。

## 7. 交付验收

以下是拟议实施门槛。首版范围覆盖 Windows 桌面、NovelWriter CLI 和一个按 AI Canvas 标准接入的独立客户端。离线验收无需模型、付费账户或开发机私有样例。

| 编号 | 实际操作 | 判定 |
|---|---|---|
| AC-1 项目 | 两章共同改编成一集；重命名作品、交换章序、插入分集，再次导入 | 两章、一集及既有关联的 ID 保持；复制为新作品产生新身份。不同目录的同名作品不会串写 |
| AC-2 小说 | 含中日韩文、emoji、组合字符、空行、字面引用标记的原稿双向往返；另导入超出整卷编辑限制的长文 | 未编辑章的正文内容与摘要相同。长文可逐章取回，受限的编辑入口明示原因且不截断 |
| AC-3 剧本 | 将两章改编为分集剧本，只改剧本后回传；草稿打开时尝试写回；两端同时改剧本 | 来源两章不变，回到原分集。草稿忙时延期；同一段稿件的冲突能看到基线与两端内容 |
| AC-4 分镜 | 在第二张表插入「3a」、调整顺序、把 `duration` 改为 4.5 秒并增图片，在 NovelWriter 重新打开项目并再次导出 | AI Canvas 解析得到同一画布、分镜表和行；既有 `ShotRow` 字段及新增能力所支持的对白和段关系保持。原有布局和生成结果仍在，无新生成任务 |
| AC-5 角色 | 同名角色各绑定不同镜头，改其中一人的名称或造型，简化客户端仅改简介 | 身份与出场关系稳定。另一人、未编辑的音色和形象变体保留；无法识别的标签显示待绑定 |
| AC-6 部分能力 | 让两个第三方同时读一集，分别修改同一镜头的时长和备注后错峰回传，再让双方都修改时长。另把局部结果声明为完整 Exchange v2 快照 | 异字段都保留，同字段冲突能看到各自基线；局部省略字段和对象不删。原生校验器拒绝缺少必要引用的伪完整快照 |
| AC-7 提交故障 | 连续两次提交同一包、同 ID 改内容重投、丢回执、进程在保存中断、预览后切项目 | 首次至多写一次；重试有原回执或明确失败。重启恢复后无半批业务数据；旧计划不可跨项目使用 |
| AC-8 原生格式与包校验 | Python、Rust 各出目标版本的原生包交给真实 Canvas 导入，再由 Canvas 回传给两端；独立客户端消费同一基准样例。对同一原生样例验证坏摘要、缺依赖及越界路径 | 双向各有接收端证据，归档实体、引用闭包和版本链通过 AI Canvas 原生校验。无效包被拒且原数据不变 |

下一步用 AI Canvas 最新原生结构导出的最小项目固定基线，先做 P1 的分镜时长往返。稳定章节等能力在 AI Canvas 源模型确定之后进入双方适配。数据模型扩展、在线授权、对外发版和自动删除各有单独评审点。

## 8. 首条实施切片

当前已生成原生格式的分镜基准包，并提供清单与纯 v2 版本链的结构 Schema。样例复用 AI Canvas 的快照构造、修订生成、归档序列化及其接收端校验。生成器用 Node 调用现有 Worker 逻辑，再用 Python 标准库包装 tar.gz。Schema 用于第三方检查 JSON 形状；包条目摘要、归档投影、文件引用和版本链仍按 AI Canvas 读取器校验。

| 产物 | 内容 |
|---|---|
| [结构 Schema](../interop/project-archive-v4.schema.json) | `manifest.json` 与 `exchange.json` 的结构，覆盖 v4 和原生 Exchange v2 |
| [原始项目包](../interop/fixtures/native-shot-base.aicanvas) | 一个剧集、一集、一张分镜表和一个镜头 `interop-shot-3a`，`duration: 4` |
| [更新项目包](../interop/fixtures/native-shot-updated.aicanvas) | 同一镜头时长改为 `4.5`，保留完整父版本、对白、备注、画布及正文 |
| [摘要错误项目包](../interop/fixtures/native-shot-invalid-digest.aicanvas) | 清单中的 `canvases.json` 摘要被替换，预期在写入项目之前拒绝 |
| [样例生成器](../../scripts/generate-interchange-fixtures.mjs) | 在 AI Canvas 根目录执行 `node scripts/generate-interchange-fixtures.mjs <空的输出目录>`。需已安装项目依赖并能运行 `python` |

- **当前待验收**　把原始包和更新包依次导入同一个原生结构项目。第二次选择更新已有项目，预期只修改同一行时长，分集正文、镜头对白和备注保持。若先在本机把时长改为 6 秒，再导入更新包，预期出现三方冲突，基线是 4 秒。打开摘要错误包，预期在归档校验阶段报错，项目保持原状。
- **下一条切片**　NovelWriter 读取原始样例，按 AI Canvas 的画布、分镜表和镜头行 ID 更新 `ShotRow.duration`，输出可由 AI Canvas 原生读取器接收的后代包。该切片先验证归档往返，后续再把编辑接入 NovelWriter 项目保存、Python CLI 项目导出和桌面界面。镜头时长使用独立的字段写入，NovelWriter 制作段的 `duration_sec` 还有生成设置用途。
- **实施范围**　首条切片使用合成文字和无媒体的一个镜头。按章／集回写、资产附件和第三方其他写操作依第 6 节分步扩展。应用验收与跨端联调待执行。

### NovelWriter 归档回写切片

NovelWriter 的 `files/archive_v4_roundtrip.rs` 通过 `files/mod.rs` 注册，由 `bin/aicanvas_shot.rs` 提供无头入口。输入为原生 v4 项目包与预期的 Exchange v2 head。输出在支持硬链接的本地文件系统上原子发布到新路径。输入仅包含六个必要 JSON 条目和未裁剪的纯 v2 历史，支持 0.01 到 3600 秒，与 AI Canvas 的镜头编辑工具一致。指定原时长时另存同字节的包并沿用原修订。NovelWriter 项目保存和含媒体归档留在后续切片。

| 对应验收 | 本切片判据 |
|---|---|
| AC-4 | 原始包以指定 head 读取；按画布、分镜表及镜头定位后将 `duration` 改为 4.5。回读旧、新镜头时，除时长外业务内容相同，新 head 可以追溯到原 head |
| AC-7 | 过期 head、输出已存在、镜头找不到或重复时返回错误，输入与既有输出保持原样 |
| AC-8 | AI Canvas 的实际读取器校验通过并找到同一作品谱系下的共同基线；摘要错误包在写出新包之前拒绝 |

从 NovelWriter 根目录运行以下 PowerShell 命令。示例按两个仓库并列放置，输出到一个新文件。当前锁定的 Tauri 依赖需要 Rust 1.92 或更新版本，本机用已安装的 1.99.1 验证。

```powershell
$sample = '../AI-Canvas-tauri/doc/interop/fixtures/native-shot-base.aicanvas'
$output = Join-Path ([IO.Path]::GetTempPath()) ('edited-shot-' + [guid]::NewGuid().ToString('N') + '.aicanvas')
cargo +1.99.1 run --locked --manifest-path desktop/src-tauri/Cargo.toml --bin aicanvas_shot -- $sample $output 94ed45da99172fc3411afe5d128ba6fdddd5c0a633137be60e5d9e2a92c1a8e9 interop-canvas-1 interop-shotlist interop-shot-3a 4.5
```

随后在 AI Canvas 项目库把 `$output` 导入到原项目，或设置 `AI_CANVAS_NOVELWRITER_ARCHIVE` 为该绝对路径，在 AI Canvas 根目录运行 `npm test -- tests/services/projectTransfer/nativeShotInterchange.test.ts`，让原生读取器回读 NovelWriter 产物。

**本轮验证**　基线 AI Canvas `c4c49c8d`、NovelWriter `7da44ed`。NovelWriter 写出的归档由 AI Canvas 原生读取器回读，归档定向测试 11 项通过，含共同父版本、单字段更新、本地并发时长冲突及坏摘要。NovelWriter 归档测试基线和改后各 1 项通过，另以实际无头命令核对归属错误、坏摘要、过期 head、缺镜头、非法时长、禁止覆盖及同值另存。桌面窗口中的导入确认、NovelWriter 项目持久化、Python CLI 改造与媒体附件仍待验证或实施。

## 9. 桌面手动关联与同步标记

用户选择首版采用手动同步。NovelWriter 现有入口为「⑤ 导出中心 → 打包生成 .aicanvas + .aicassets」。AI Canvas 的入口设在项目库的导入区，首次从用户亲自选定的 NovelWriter 原生项目包建立关联，可选新建项目或更新已证明同源的项目。关联记录保存 Canvas 原生项目 ID 和已确认的归档谱系；同一剧集的分集共享关联。现有原生归档的目标、基线、草稿和冲突校验继续生效。清除关联只移除本机映射。

| 顺序 | 拟改文件 | 行为与验证 |
|---|---|---|
| 1. AI Canvas 文件关联与状态 | `src/services/projectTransfer/novelWriterProjectLink.ts`、`src/components/ProjectLibraryModal.tsx`、`src/components/projectImport/ProjectImportDialog.tsx`、`src/types/scriptWorkbench.ts`、`src/components/ScriptWorkbench.tsx`、`src/components/workbench/ScriptWorkbenchView.tsx`，同步词典 | 项目库新增「关联 NovelWriter」入口，沿用原生项目导入与三方预览。成功后工作台标题旁显示「已关联 NovelWriter」；该项目正在应用匹配谱系的包时显示「正在与 NovelWriter 同步」。取消、失败、切项目和清除关联后应恢复对应状态，独立工作台由主窗口快照更新 |
| 2. NovelWriter 正常桌面导出生成后继版本 | NovelWriter `desktop/src-tauri/src/files/` 的 `project_archive.rs`、`archive_v4.rs`、`archive_v4_canonical.rs` 及 `archive_v4_projection.rs`、`archive_v4_history.rs`、`archive_v4_publication.rs` | 持久化每部作品的稳定发布身份与上次成功导出的原生修订。改动后导出带共同祖先的 v4 项目包，未改内容复用修订。连续导出、归档移走、发布失败与冲突按实际归档验收 |

阶段 1 已写入源码。首次在 AI Canvas 选择「关联 NovelWriter → 选择项目包 → 导入为新项目」。已经导入同一原生包的作品可选「更新已有项目 → 对比改动 → 关联 NovelWriter」。关联后重复使用这个入口，导入带共同版本的后继包。工作台标题旁显示真实状态，项目卡菜单可解除关联。关联记录只保存在本机，按原生项目 ID 隔离；不保存包的绝对路径。版本号、文件名和展示标题用于提示。

AI Canvas 当前工作区 6 个定向测试文件共 99 项通过，覆盖拒绝旧包、导入成功后保存关系、更新失败清除状态、同版本只关联、项目隔离，以及工作台状态渲染。NovelWriter 的导出中心已修正为原生 v4 的手动交接指引。尚未执行桌面实机验收。

### 常规导出的版本链

仍从 NovelWriter「⑤ 导出中心」打包。每部作品在自己的 `state/ai_canvas_export_v4.json` 记录已发布的 Exchange v2 历史，在归档发布成功后推进。持久记录与已交付的项目包分开，移走导出文件后仍沿用同一身份。接续到已有关联时，首次使用原位置的可校验旧版 v4 导出作为父版本；旧项目结构不参与。若先前的 v4 包已移走且从未建立版本记录，先把该原始导出包放回 NovelWriter 对应作品的默认导出位置。

同内容重复导出复用原修订；有改动时生成子修订，携带直接父版本正文、近期完整快照与有界祖先。业务时间戳与导出时间分开，逻辑文件 ID 沿用当前已发布版本中的路径映射，重复的媒体字节只封装一次。项目内的导出锁覆盖基线读取和归档发布。发布准备失败时保留已提交版本。从 AI Canvas 的「关联 NovelWriter」入口选取后继包，再选「更新已有项目」及原项目进行三方对比。

**版本链定向验收**　NovelWriter 基线 `7da44ed` 上的初版归档回归 4 项失败，主要断言为连续导出没有父修订、未修改内容改变修订、相同媒体存在重复清单项。改后真实桌面导出入口的 6 项回归通过，另有既有归档定向用例 1 项通过。新增回归覆盖续接同作品原始 v4、移走交付文件、发布失败、Windows 上归档发布后记录提交失败的恢复、旧祖先精简及媒体去重。

AI Canvas 基线 `c4c49c8d` 上运行 4 个定向文件，23 项通过。两个项目包来自真正的 NovelWriter 桌面导出函数，AI Canvas 通过原生读取和三方合并验证同一作品的父版本、新剧本内容和本机独立修改。验证标识 `CHAIN_448311788` 在第二份归档的分集剧本中读回。桌面窗口手动点击验收仍待执行。

## 10. 已关联项目的一键同步

**范围已确认。** NovelWriter 导出中心增加「同步到 AI Canvas」，仅在当前作品可定位到唯一已关联画布时启用。按钮使用保存的数据生成内部原生 v4 交接内容，用户无需导出、选包或新建项目。原生导出仍作为首次交接与离线文件操作入口。

| 编号 | 验收标准 | 落点 |
|---|---|---|
| AC-1 | 只识别当前 NovelWriter 作品谱系对应的唯一 Canvas 关联。同谱系多个目标、已解除关联或旧请求指向其他项目时无写入 | NovelWriter 导出中心和业务 IPC、AI Canvas 本机关联目录及主窗口 |
| AC-2 | 点击后向同系统账号的固定暂存区发布 v4 请求，交付与回执按请求 ID 隔离。用户正式导出目录保持独立。Canvas 未打开时状态为待接收 | NovelWriter 桌面归档、发布和 IPC；AI Canvas 原生接收、主窗口校验及受限权限声明 |
| AC-3 | 同源且有共同版本的安全改动走现有项目更新事务。冲突、删除和未确认的编辑状态进入现有对比／确认流程 | AI Canvas 原生归档解包、项目导入准备、接收协调器、主窗口与导入预览 |
| AC-4 | 区分待接收、待确认、已同步、无变化、拒绝或取消。只有应用提交后报告成功 | AI Canvas 回执与工作台状态、NovelWriter 导出中心反馈 |

接收目录归同一系统账号，路径由应用从系统数据目录推导。发送请求以固定文件名和不透明 ID 交接，接收端校验文件、摘要、真实链接、目标及谱系。读取入口只授权主窗口消费专用请求；通用文件读取和系统文件关联保持既有范围。连接断开、切项目和重复请求均走原生版本校验及操作回执。

两端更新后，打开 AI Canvas 主窗口读取已有的 NovelWriter 关联。已导入但尚未关联的作品，通过项目库「关联 NovelWriter」选择原始 v4 包和「更新已有项目」，选中已有画布建立关联。后续在 NovelWriter「⑤ 导出中心」的 AI Canvas 区块确认显示的目标并点击「同步到 AI Canvas」。待接收的请求在 AI Canvas 下次启动时处理；待确认的请求在保存正在编辑的内容后进入原有对比界面。

**AI Canvas 定向验收**　接收协调器、关联、导入对比及工作台定向文件共 39 项通过（`438465333`）。原生接收的 3 项校验通过（`1034412977`），现有 43 项原生归档用例通过（`1700115607`）。覆盖目标匹配、冲突和删除转人工确认、未保存内容阻拦、已应用版本去重，以及实际写入后再回执。

**NovelWriter 定向验收**　原生连续导出与同步的 10 项回归通过（`DIRECT_858180891`）。测试核对待接收归档的目标、SHA-256 和回执，确认同步保留原正式导出文件，并覆盖多目标歧义、同步后版本记录恢复及历史裁剪后续接。

**两端归档联调**　从 NovelWriter 原生待接收目录取出的真实同步归档通过 AI Canvas v4 三方合并检查（`DIRECT_858180891`），联调与既有分镜归档用例共 4 项通过。比对同时断言第二版剧本的验证标识、原项目 ID 和画布本机单独修改的项目名。

### Windows 双桌面验收

2026-12-04 使用合成测试项目「双桌面验收 GUI_NW_422150309」，通过 AI Canvas 的项目库关联一次。该项目只有一个分集，两次发送均从 NovelWriter 桌面版的导出中心点击「同步到 AI Canvas」。

| 路径 | 实机结果 |
|---|---|
| AI Canvas 打开时发送 | 进入已有核对界面，更新时工作台可访问树读到「正在与 NovelWriter 同步」。修复恢复点版本链后重新应用，核对窗口自动关闭，工作台原分集的正文读回 `GUI_NW_422150309_ONLINE`。NovelWriter 显示「已同步到 AI Canvas」。 |
| AI Canvas 退出时发送 | 发送后 Canvas 进程数为 0，NovelWriter 显示「待 AI Canvas 接收」。重开开发版后后台自动应用，工作台原分集的正文读回 `GUI_NW_422150309_OFFLINE`，未出现核对窗口。NovelWriter 随后显示「已同步到 AI Canvas」。 |
| 两轮目标 | 请求 `cbf783044eca` 与 `f8f484ff4f84` 对同一个 AI Canvas 项目 ID 回执 `applied`。项目库仍只有一张该测试画布，NovelWriter 初次归档的 SHA-256 未变化。 |

实机发现并修正两处问题。NovelWriter 重新生成同一分集的故事关系图引用时，只变动引文、摘要和偏移，不再触发删除确认。真正移除事件、引用或分集身份的比较仍进入确认。原生更新仍创建独立的实体备份，登记到本机的恢复点携带已接受的协作父链，通过既有的版本链校验后才提交。

**定向回归**　恢复点登记、更新校验、NovelWriter 接收、导入确认和剧本工作台共 5 个测试文件、50 项通过（`1173091384`）。
