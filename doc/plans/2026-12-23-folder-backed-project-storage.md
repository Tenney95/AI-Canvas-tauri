# 文件夹即项目：高稳定、高性能自包含 SQLite 目录存储方案

- 日期：2026-12-23（同日完成性能与稳定性架构深化评审与 4 阶段实施）
- 状态：**阶段 1–4 均已实现并通过自动化验证；桌面端实机交互与发版往返待用户验收。**
- 关联模块：[文件与存储](../文件与存储模块.md) · [文件操作层架构](../文件操作层架构.md) · [画布与项目](../画布与项目模块.md) · [桌面运行时与安全](../桌面运行时与安全模块.md) · [ADR-0012](../adr/0012-project-episode-canvas-model.md)

## 1. 设计目标与已确认决策

解决 `v0.11.x` 中“项目结构锁在 IndexedDB、素材目录锁死在单一 `baseDataDir`、大画布自动保存整图重序列化、拷贝文件夹无法原地打开”的核心问题（2026-12-23 已由用户确认）：

1. **目录即项目（方案 A）与原位不搬迁原则**：根目录轻量入口文件 `project.aicproj` + 隐藏工程目录 `.aicanvas/project.db`（Rust 内置 `rusqlite` SQLite，**零新增依赖**）。
   - **在哪打开就留在哪（硬约束）**：直接打开的项目文件夹或 `.aicproj`，**绝不移动、不复制到全局「文件保存根目录（`baseDataDir`）」**；该项目此后产生的所有新媒体、遮罩、标注、稿件、大纲、分组文件夹、`.aicanvas/project.db` 与 `.aicanvas/backups/` 全部**原地读写在它打开时的原路径下**。
   - **不受 `baseDataDir` 变更牵连**：全局「文件保存根目录」只作为未来默认新建（或默认导入解包）的建议位置；用户修改 `baseDataDir` 时，已登记在任意位置的项目（包括此前在旧默认目录下的项目）**保持原路径不变、继续正常读写，不强制迁移也不报错阻断**。
   - **改名与副本冲突均原地处理**：修改项目显示名只改库内名称与 `project.aicproj`，不搬动也不重命名磁盘目录；打开克隆副本并选择「作为独立副本打开」时，也在克隆文件夹**原地**重签新 ID，不拷贝到 `baseDataDir`。
2. **统一顶栏入口**：将启动页/项目库顶栏「导入」合并为 **「打开 / 导入」**（弹窗与启动页拖放自动分流项目文件夹、`project.aicproj` 工程文件与 `.aicanvas` 压缩包）。
3. **随文件夹迁移的数据范围**：项目全部 `p2/e2/c2` 结构、创作资产库、故事关系图、剪辑工程、输出历史、视觉描述、任务回执、**相对路径素材索引**、撤销/搬移日志，以及 **项目级 AI 助手对话记录与项目记忆** 全部落入 `.aicanvas/project.db`；通用助手（`GENERAL_ASSISTANT_SCOPE_ID`）、凭据/API Key、全局配置、全局资产与插件留在应用全局。
4. **移除 `v0.11.0` 前旧项目兼容**：清理 legacy `ai-canvas-db/projects`、双轨路由与 v1–v3 旧归档；对现存 `v0.11.0+`（`p2/e2/c2`）项目提供**单项目懒落盘无损升级**，且保留原 IndexedDB 只读兜底。

---

## 2. 性能架构设计（面向 600+ 节点大画布与多盘场景）

围绕实测高频热点（启动列表、2 秒自动保存、大画布加载、并发媒体写入、AI 流式对话、跨窗口资产搜索）做六项针对性设计：

### 2.1 启动 0 外部磁盘 IO（杜绝离线 NAS / 慢盘卡死启动页）
- **问题**：若启动时同步遍历全部已登记项目并探测磁盘或打开 SQLite，Windows 上任意一个离线 SMB/UNC 共享目录或休眠外接盘就可能阻塞 15–45 秒。
- **方案**：
  1. 本机高速盘上的 Rust 私有注册表（`$APPDATA/project-registry/projects.json`）缓存轻量展示字段（`projectId`、`name`、`kind`、`updatedAt`、`lastOpenedAt`、`rootPath`、`origin`、`storageFormat`）。
  2. 项目封面缩略图镜像缓存到本机 `$APPCACHE/project-covers/<projectId>.webp`（同时在项目内 `.aicanvas/cover.webp` 保留便携副本）。
  3. 启动页首屏**只读本机高速盘注册表与封面缓存（< 5ms）**，完全不碰外部盘，也不打开任何 `project.db`。
  4. 目录在线探测走 `io_queue::ROOT_PROBE` 异步后台有界探测（单项目独立超时 1.5s，且按卷/盘符隔离并发，坏盘不拖累好盘），通过事件增量更新卡片「在线 / 脱机」状态；点击脱机卡片时实时再探一次，支持热插拔即插即用。

### 2.2 独立 DB 执行通道与单活动项目长连接（杜绝与大文件写入争抢）
- **问题**：现有 [io_queue.rs](file:///d:/www/project/AI-Canvas-tauri/src-tauri/src/files/io_queue.rs#L8) 的 `NATIVE_WRITE` 并发为 1、容量仅 8，与大图/遮罩/视频保存共用；若结构化保存也挤在 `NATIVE_WRITE`，一次大文件落盘就可能把自动保存顶爆报错。且每次保存都开关 SQLite 文件会导致频繁文件系统元数据开销与杀毒软件重扫。
- **方案**：
  1. 新增**独立项目数据库会话管理（`project_store::session`）**，与 `NATIVE_WRITE` / `TRANSFER` / `ARCHIVE` 彻底隔离。
  2. **单活动项目常驻连接 + 单写串行 Actor**：当前打开的活动项目持有 1 个长驻 SQLite Writer 连接（带 Prepared Statement 缓存）和独立的有序写通道，消除进程内 `SQLITE_BUSY` 锁竞争；在 WAL 模式下配 1 个只读连接服务并发查询，**读写互不阻塞**。
  3. 非活动项目的只读访问（如 `asset-search` 查索引、归档导出前只读捕获）走短生命周期 `SQLITE_OPEN_READ_ONLY` 连接与独立只读通道，读完即关、不抢写锁。

### 2.3 画布节点行级增量保存（消灭 600 节点画布每 2 秒全量重写）
- **问题**：现有 `useAutoSave.ts` 每 2 秒触发一次全量画布序列化，即使只改了 1 个节点的提示词或连了 1 条边，也要把 600 个节点（2–5 MB）整份 `JSON.stringify` 并整块重写存储，导致主线程 GC 抖动与 I/O 放大。
- **方案**：
  1. SQLite 中将画布拆为 **元信息表 `canvases` + 节点行表 `canvas_nodes` + 连线行表 `canvas_edges` + 分组行表 `canvas_groups`**（`canvases` 保存 `node_order_json` 以严格保持图层与节点顺序）。
  2. 利用 [useAutoSave.ts](file:///d:/www/project/AI-Canvas-tauri/src/hooks/useAutoSave.ts#L60-L76) 已有的不可变引用基线对比，前端每次保存仅计算 **增量变更集**：`upsertedNodes`、`deletedNodeIds`、`upsertedEdges`、`deletedEdgeIds`、`groups`（变更时）、`nodeOrder`（变化时）。
  3. **实测收益模型**：600 节点画布修改 1 个节点 → 只需序列化并发送 ~2 KB 增量，Rust 单事务 `UPSERT` 1 行 + 递增 `revision` / `change_revision`，**端到端耗时 < 1–3ms**；首次加载画布时单次顺序读 600 行并拼接返回仅需 **< 5–10ms**；导入/迁移/全量恢复仍支持整画布批量事务写入。
  4. **其他高频实体均按行更新**：消息追加（`chat_messages` 单行 `INSERT`）、项目记忆（单行 `UPSERT`）、媒体任务状态更新（`exchange_records` 单行 `UPDATE`）、输出历史（单行 `INSERT`）、素材索引（批量增量 `UPSERT`）。AI 流式输出期间正文只在内存刷新，仅在消息落定/暂停/工具调用边界写盘，绝不逐 token 写 SQLite。

### 2.4 原始 UTF-8 二进制 IPC（消除大负载二次解析）
- 借鉴既有 [transport.rs](file:///d:/www/project/AI-Canvas-tauri/src-tauri/src/files/native_project_media/transport.rs) 的 `InvokeBody::Raw` / `InvokeResponseBody::Raw` 通道：
  - 大型读取/批量写入命令（加载完整画布、全量导出捕获、首次迁移批量写入、大型角色库/故事图保存）直接传输原始 UTF-8 字节缓冲区，配合轻量校验头（`projectId`、`operation`、期望版本号）。
  - Rust 侧无需把 600 个节点反序列化成庞大的 `serde_json::Value` 树再重新 `to_string()`，直接校验 UTF-8 与体积上限后透传落库/读出，大幅降低 Rust 堆内存峰值与 IPC 耗时。

---

## 3. 稳定性与灾难恢复架构（防损坏、防锁死、防丢稿）

针对桌面端真实故障模式（Windows 杀毒软件瞬时占锁、资源管理器搬运/重命名、OneDrive/坚果云等云盘同步、SMB/NAS 网络盘、外接硬盘意外拔出、断电/WebView2 崩溃、多窗口/双开竞争）建立六道防线：

### 3.1 严格句柄生命周期（回启动页与关闭零文件占用）
- **原则**：全进程任何时刻**最多只有 1 个当前活动项目**持有 `.aicanvas/project.lock` 写锁与常驻 SQLite 连接。
- **切项目 / 返回启动页 / 退出应用时（按严格顺序执行）**：
  1. 排空当前活动项目的写入队列（确保最后一次编辑已落盘）；
  2. 执行 `PRAGMA wal_checkpoint(TRUNCATE);` 将全部 WAL 帧刷回 `.aicanvas/project.db`；
  3. 执行 `PRAGMA journal_mode = DELETE;` 清理 `-wal` / `-shm` 边车文件；
  4. 关闭所有连接并释放 `.aicanvas/project.lock` 句柄。
- **结果**：用户回到启动页后，项目目录在系统层面**完全无任何进程占用**，可在 Windows 资源管理器 / Finder 自由改名、移动、打包压缩或安全弹出移动硬盘。

### 3.2 云盘同步目录与网络卷保护（消除 `-wal/-shm` 损坏风险）
- **本地卷活跃期间**：启用 `WAL + synchronous = FULL`（或写合并窗口下 `WAL + NORMAL` 配合空闲 5 秒自动 `wal_checkpoint(TRUNCATE)`）；结合 3.1 节的关闭清边车策略，闲置和关闭状态磁盘上只有单一完整文件 `.aicanvas/project.db`，极大降低 OneDrive / 坚果云 / iCloud 异步同步冲突概率。
- **网络卷自动降级**：检测到 Windows UNC 路径（`\\server\share`）或 WAL 启用失败时，自动切换为 `PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;`（遵循 SQLite 官方网络文件系统建议，避免 `-shm` 共享内存跨网络损坏）。
- **双开防护**：打开项目前必须通过 `fs2::try_lock_exclusive` 获取 `.aicanvas/project.lock`；若已被另一 AI Canvas 实例占用，明确拒绝并提示，绝不并发写入同一目录。

### 3.3 自动滚动健康快照备份（断电 / 坏盘 / 云盘冲突一键自救）
- 在项目目录内增加 `.aicanvas/backups/`（受保护元目录，不进素材面板、不进存储健康、不进 `.aicanvas` 归档）：
  - **备份触发时机**：每次打开项目通过 `PRAGMA quick_check` 验证健康后，若距上次健康快照超过 6 小时或经历重大结构提交前（如导入更新合并前、删集前），在后台利用 **SQLite 在线 Backup API**（不阻塞读写、单次约几毫秒）增量生成一份校验通过的紧凑备份。
  - **滚动上限**：只保留最近 **3 份**（如 `snap-01.db` ~ `snap-03.db`，仅含结构与文本不含大媒体，体积可控）。
  - **损坏自愈闭环**：打开项目时先执行快速健康检查（`PRAGMA quick_check(1)` + `project.aicproj` 与 `meta.project_id` 一致性核对）；若主库损坏：
    1. **绝不覆盖或删除原文件**，先保全现场重命名为 `.aicanvas/project.db.corrupt-<timestamp>`；
    2. 校验 `.aicanvas/backups/` 中最新可用快照，向前端返回可恢复状态与备份时间戳；
    3. 用户确认后一键还原备份，保障画布与剧本不丢。

### 3.4 Windows 杀毒软件瞬时锁容错
- Windows Defender 等实时扫描会在文件刚写完后短暂持读句柄（10–80ms）导致原子 `rename` 返回 `ERROR_ACCESS_DENIED (5)` 或 `ERROR_SHARING_VIOLATION (32)`。
- 在 `manifest.rs`、`registry.rs` 及数据库恢复重命名路径中，针对这两类**瞬时系统错误**增加有界退避重试（最多 5 次：15ms / 30ms / 60ms / 120ms / 240ms）；对真实 ACL 拒绝、链接文件、路径越界立即失败关闭，不盲目重试。

### 3.5 结构化错误码与热拔盘自愈
- Rust 所有 `project_store_*` 命令统一返回结构化错误 `{ code, message, recoverable }`，精确区分：
  - `DirectoryUnavailable`（盘符断开 / 目录被删或移走）
  - `DiskFull`（磁盘满）
  - `ReadOnly`（目录或卷只读）
  - `BusyLocked`（被另一实例占用或临时锁忙）
  - `VersionConflict`（CAS 修订或代际冲突）
  - `Corrupt`（库文件或清单损坏，附可恢复备份信息）
  - `PermissionDenied` / `InvalidPath`（安全闸门拒绝）
- **热拔盘救稿链路**：当外接盘意外断开导致自动保存失败，前端立即暂停自动保存并**完整保留内存中的当前画布与草稿**；用户把外接盘重新插回后按 `Ctrl+S`，Rust 检测旧句柄失效 → 自动安全回收旧句柄 → 重新核验目录链、`project.aicproj`、重拿 `project.lock` 与 SQLite 连接 → 核对修订后将内存未保存画布顺利落盘！

### 3.6 `v0.11.x` 无损懒迁移（启动不卡、崩溃不留半成品）
- 升级后首次启动**不批量阻塞迁移所有旧项目**：启动页直接合并展示已迁移目录项目与尚未落盘的 `v0.11.x` 项目（标记“打开时自动升级”），并在「设置 → 存储」提供可选的「一键全部落盘」批量工具（单项目容错，带进度条）。
- 单个 `v0.11.x` 项目首次打开（或批量落盘）时：
  1. 在项目目录内创建 `.aicanvas/project.db.migrating`；
  2. 单事务写入全部 `p2/e2/c2` 结构 + 本项目对话/消息/任务/记忆/剪辑/历史/视觉描述 + 转换为相对路径的 `project_assets` + `project_kv`；
  3. 执行 `PRAGMA integrity_check` + 行数与关键标识核对；
  4. 原子提交为 `.aicanvas/project.db`，再原子写入 `project.aicproj` 与封面缓存，最后更新 Rust 私有注册表为 `folder-v1`；
  5. **原 IndexedDB 数据不删除，保留只读兜底**。若中途断电，残留的 `.migrating` 文件下次自动丢弃重试。

---

## 4. 目录布局、清单合同与 SQLite Schema v1

### 4.1 目录布局

```text
<项目目录>/                         # 任意合法路径，可自由改名或移动（内部全相对路径）
├── project.aicproj                 # 根目录可见入口文件（轻量 UTF-8 JSON，~250B）
├── .aicanvas/                      # 应用受控元目录（对资产面板、存储健康、归档隐藏）
│   ├── project.db                  # 唯一权威 SQLite 工程库
│   ├── cover.webp                  # 便携封面图（同步镜像至本机 $APPCACHE/project-covers/）
│   ├── covers/<c2-...>.webp        # 分集画布预览缓存
│   ├── backups/                    # 滚动健康备份（最多保留 3 份）
│   └── project.lock                # 仅活动打开期间持有的跨进程独占锁
├── media/                          # 摘要命名媒体、遮罩、标注
├── manuscripts/                    # 原文与分集剧本 TXT
├── outline-documents/              # 大纲参考资料
├── roots/<r2-...>/                 # 多根子目录（归档导入产生，永远相对当前项目根）
├── <用户素材与分组子目录>/         # 项目内图片、视频、音频、Markdown/文本
└── .trash/                         # 本地撤销回收暂存（不随 .aicanvas 归档导出）
```

> **主根自相对化**：项目主根定位固定为当前项目文件夹本身（`.`），子根固定在 `roots/<r2-...>/`。无论整个项目文件夹搬到哪个盘符、改什么文件夹名，内部所有相对路径引用（画布媒体、遮罩、标注、分镜、角色、剪辑、稿件、资产索引）**零失效**。

### 4.2 入口文件 `project.aicproj`（最大 64 KiB）

```json
{
  "format": "ai-canvas-project",
  "schemaVersion": 1,
  "projectId": "p2-xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx",
  "name": "项目名称",
  "kind": "standalone",
  "db": ".aicanvas/project.db",
  "cover": ".aicanvas/cover.webp",
  "updatedAt": 1766467200000
}
```
- 严禁包含绝对路径、API Key、令牌或运行期句柄；打开时与 `project.db` 的 `meta.project_id` 双重互验。

### 4.3 `.aicanvas/project.db` Schema v1 核心表

| 表名 | 主键与索引 | 职责与性能要点 |
|---|---|---|
| `meta` | `key PRIMARY KEY` | `schema_version`、`project_id`、`change_revision`、`epoch`、`app_version`、`migrated_from_idb_at`、`last_backup_at` |
| `project_root` | `id PRIMARY KEY`（单行） | `ProjectRecord` 轻量元数据与默认设置 |
| `project_content` | `project_id PRIMARY KEY`（单行） | 原著引用、全剧剧本、故事关系图、创作资产库、独立创作内容与分域 revision |
| `episodes` | `id PRIMARY KEY`；索引 `(order_rank)` | 分集元数据与设置策略 |
| `episode_contents` | `episode_id PRIMARY KEY` | 分集大纲、剧本、稿件引用、创作要点、本集清单 |
| `canvases` | `id PRIMARY KEY`；索引 `(episode_id)` | 画布元信息（`epoch`、`revision`、`revision_scope`、`storage_root_ref`、`node_order_json`、`edge_order_json`、`group_order_json`） |
| `canvas_nodes` | `(canvas_id, node_id) PRIMARY KEY` | **行级节点载荷**（`payload_json`、`updated_at`）；支持单节点增量 `UPSERT/DELETE` |
| `canvas_edges` | `(canvas_id, edge_id) PRIMARY KEY` | **行级连线载荷**（`payload_json`） |
| `canvas_groups` | `(canvas_id, group_id) PRIMARY KEY` | **行级分组载荷**（`payload_json`） |
| `retired_ids` | `id PRIMARY KEY` | 已删分集/画布/实体墓碑 |
| `exchange_records` | `record_key PRIMARY KEY`；索引 `(kind, status, canvas_id)`、`(kind, canvas_id, node_id)`、`(kind, canvas_id, conversation_id, message_id)` | 协作 head/snapshot、媒体任务回执、剪辑/角色任务、原生输出历史、`na2` 资产记录 |
| `transfer_journal` | `operation_id PRIMARY KEY`；索引 `(kind, mode, phase)` | 导入/更新/图片搬移 WAL 标记 |
| `chat_conversations` | `id PRIMARY KEY`；索引 `(scope_id, updated_at)`、`(deleted_at)` | 本项目全部对话（通用助手 `GENERAL_ASSISTANT_SCOPE_ID` 留在全局） |
| `chat_messages` | `id PRIMARY KEY`；索引 `(conversation_id, sequence)`、`(request_id)` | 本项目消息记录（保持既有脱敏边界，绝不存凭据/grant 路径/外部文件全文） |
| `agent_tasks` | `id PRIMARY KEY`；索引 `(scope_id, updated_at)`、`(conversation_id, updated_at)`、`(status)` | 本项目 Agent 任务时间线 |
| `project_memories` | `id PRIMARY KEY`；索引 `(updated_at)`、`(conversation_id)` | 本项目记忆（随文件夹迁移） |
| `video_editor_projects` | `id PRIMARY KEY`；索引 `(canvas_id, updated_at)`、`(node_id)` | 本项目视频剪辑工程 |
| `output_history` | `id PRIMARY KEY`；索引 `(canvas_id, timestamp, id)`、`(node_id)` | 本项目生成历史 |
| `visual_descriptions` | `id PRIMARY KEY`；唯一索引 `(fingerprint)` | 视觉描述缓存 |
| `project_assets` | `asset_id PRIMARY KEY`；唯一索引 `(root_ref, relative_path)`；索引 `(fingerprint)` | **相对路径素材索引与元数据**（目录搬家不失效） |
| `project_kv` | `key PRIMARY KEY`；索引 `(category)` | 项目撤销回收日志、搬移日志、视频批次、MCP 操作绑定、S3 同步脱敏映射/待办/冲突 |

---

## 5. 安全边界、多窗口协作与冲突矩阵

### 5.1 权限最小化与私有隔离
- **原生私有项目注册表**：`$APPDATA/project-registry/projects.json`（及 `.lock`，复用 [registry_write.rs](file:///d:/www/project/AI-Canvas-tauri/src-tauri/src/files/registry_write.rs) 原子写入）。由 `project_store::privacy_plugin()` 紧随 `tauri_plugin_fs::init()` 注册，在首个窗口创建前禁止 `fs_scope` 与 `asset_protocol_scope`，并在 `path_policy.rs` 的 `is_private_app_path` / `overlaps_private_app_path` 中拒绝。
- **不放宽全局 `fs:scope`**：仅允许通过 Rust 原生系统选择器、已验 OS 原生拖放事件，或默认 `baseDataDir` 新建/导入写入注册表；对每个合法项目根单独授予最小 `fs_scope` 与 `asset_protocol_scope`。
- **路径闸门**：拒绝任何软链与 Windows 目录联接（整条祖先链）、拒绝盘符根/系统目录/用户主目录根/应用安装目录、拒绝与任何私有目录重叠或其祖先。
- **工程元文件防误操作**：`path_policy.rs`、资产扫描、存储健康清理、节点回收、分组搬移与 `.aicanvas` 归档打包均排除 `.aicanvas/` 与根目录 `project.aicproj`；外部资源库归属拦截（如 `hasNativeAssetRootAncestor`）改为按已登记项目根与工程标记判定，不再假设项目必然位于 `baseDataDir` 之下。
- **修改全局 `baseDataDir` 边界**：[native_project_media.rs](file:///d:/www/project/AI-Canvas-tauri/src-tauri/src/files/native_project_media.rs) 的 `verify_native_project_storage_root` 不再要求所有已登记项目必须位于新 `baseDataDir` 之下；改 `baseDataDir` 仅影响后续默认新建/默认导入位置与全局素材目录，不搬动任何已有项目。
- **五窗口边界**：
  - `main`：唯一写入源与 SQLite 会话持有者，独占 `allow-project-store` capability。
  - `chat-assistant` / `script-workbench`：继续经主窗口版本化快照/补丁与受限 RPC 协作，不碰磁盘或 SQLite。
  - `video-editor` / `asset-search`：沿用各自既有租约/白名单原生命令解析任意路径项目根，不扩大 capability。

### 5.2 交互与冲突处理矩阵
- **统一「打开 / 导入」入口**：[ProjectLibraryModal.tsx](file:///d:/www/project/AI-Canvas-tauri/src/components/ProjectLibraryModal.tsx#L547-L564) 顶栏将「导入」升级为「打开 / 导入」，弹窗与启动页拖放自动识别：① 项目文件夹 → 原地打开；② `project.aicproj` → 定位父目录原地打开；③ `.aicanvas` 压缩包 → 现有 v4 导入/合并（新建导入支持自选存放目录）。新建项目卡片同步增加可折叠「存放位置」选择。
- **「从列表移除」vs「删除项目」分离**：卡片右键明确区分「从列表移除（不动磁盘文件，仅撤销本机登记）」与「删除项目（展示完整路径二次确认后移入系统回收站）」。
- **冲突与异常闭环**：
  - 同目录重复打开 → 复用已有登记直接进入。
  - 拷贝文件夹后打开副本（不同路径、相同 `projectId`）→ 弹窗二选一：**「作为独立副本打开（重签全新 `p2/e2/c2` 身份并落盘，两份共存）」** 或 **「按项目搬家重绑（切换原记录路径）」**。
  - 外部盘拔出/目录被移走 → 卡片显示脱机状态，支持「重新定位文件夹」和「从列表移除」。
  - 选中普通非项目文件夹 → 拒绝静默写文件，提示非项目目录（可选提供二次确认“以此文件夹初始化新项目并保留已有文件”）。
  - 换机打开含未完成远端任务的项目 → 待续/未知远端任务不自动重投，保留只读回执。
  - Web 演示模式 → 保留轻量 IndexedDB 回退，禁用本地文件夹打开并明确标示桌面限制。

---

## 6. 分阶段实施路线与回滚方案

### 阶段 1：Rust 原生注册表 + 目录 SQLite 引擎 + 行级画布存储 + 备份与锁（已验证）

**目标**：完整实现并单测验证 Rust 底层存储引擎、长连接单写执行器、行级节点增删改、自动健康备份、二进制透传 IPC 及任意路径 `native_project_media` 解耦；**不切换前端现行读写，零破坏风险，零新增依赖，零删文件**。

**拟新增 / 修改文件清单（共 13 个文件）**：
| 操作 | 文件 | 摘要 |
|---|---|---|
| 新增 | `src-tauri/src/files/project_store/mod.rs` | 模块入口、`privacy_plugin()` 隔离、托管状态与 Tauri 命令注册 |
| 新增 | `src-tauri/src/files/project_store/error.rs` | 结构化错误码（`DirectoryUnavailable` / `DiskFull` / `ReadOnly` / `BusyLocked` / `Corrupt` / `VersionConflict` 等）与 Windows 瞬时锁退避重试工具 |
| 新增 | `src-tauri/src/files/project_store/registry.rs` | 原生私有项目注册表（`$APPDATA/project-registry/projects.json`）、路径闸门校验、本机封面缓存、按卷异步探活与最小 scope 授权、重复/搬家/克隆冲突判定 |
| 新增 | `src-tauri/src/files/project_store/manifest.rs` | `project.aicproj` 校验与原子读写、`.aicanvas/cover.webp` 与本机缓存同步 |
| 新增 | `src-tauri/src/files/project_store/database.rs` | `.aicanvas/project.db` Schema v1（含 `canvas_nodes/edges/groups` 行级表）、WAL/DELETE 自动策略、`quick_check`、原子事务与 CAS 原语 |
| 新增 | `src-tauri/src/files/project_store/session.rs` | 单活动项目长连接与独占 `.aicanvas/project.lock` 生命周期管理、单写串行执行器、空闲 5s 自动 `wal_checkpoint(TRUNCATE)`、关闭清边车、热拔盘句柄自愈 |
| 新增 | [backup.rs](file:///d:/www/project/AI-Canvas-tauri/src-tauri/src/files/project_store/backup.rs) | `.aicanvas/backups/` 基于 SQLite 原生 `VACUUM INTO` 的滚动快照（零新依赖，保留最近 3 份）与损坏保全（`.corrupt-<ts>-<nonce>`）一键恢复 |
| 新增 | `src-tauri/src/files/project_store/transport.rs` | 原始 UTF-8 二进制 IPC 编解码（绕过大画布 `serde_json::Value` 二次解析） |
| 新增 | `src-tauri/src/files/project_store/tests.rs` | 全量 Rust 单测：路径闸门/软链/私有区拒绝、600 节点行级增量保存与读取、独占锁双开拦截、关闭清 WAL/SHM、损坏库保全与滚动备份一键恢复、克隆 ID 冲突检测、Windows 瞬时锁重试 |
| 修改 | [path_policy.rs](file:///d:/www/project/AI-Canvas-tauri/src-tauri/src/path_policy.rs) | 纳入 `project-registry` 私有目录保护与 `.aicanvas/` + `project.aicproj` 通用写保护 |
| 修改 | [native_project_media.rs](file:///d:/www/project/AI-Canvas-tauri/src-tauri/src/files/native_project_media.rs) | 优先按原生私有项目注册表解析任意合法目录根，兼容未迁移的现行 `baseDataDir` 绑定 |
| 修改 | [project_archive.rs](file:///d:/www/project/AI-Canvas-tauri/src-tauri/src/files/project_archive.rs) | 归档扫描与打包排除 `.aicanvas/` 与根目录 `project.aicproj` |
| 修改 | [lib.rs](file:///d:/www/project/AI-Canvas-tauri/src-tauri/src/lib.rs) | 注册 `project_store` 模块、`privacy_plugin()`、托管状态、退出前关库清理钩子与新增命令 |
| 新增 | `src-tauri/permissions/project-store.toml` | 显式声明本阶段新增原生命令权限（需单独确认） |
| 新增 | `src-tauri/capabilities/project-store.json` | 仅向 `windows: ["main"]` 授予 `allow-project-store`（需单独确认） |

*(注：以上业务代码/测试共 13 个源码文件 + 2 个独立权限声明文件，总计 15 个文件。)*

**新增原生命令列表（均限定 `main` 窗口 + 内部 `ensure_trusted_caller`）**：
- 目录与注册表：`project_store_list`、`project_store_probe_roots`、`project_store_pick_directory`、`project_store_pick_file`、`project_store_inspect_candidate`、`project_store_create`、`project_store_register_open`、`project_store_close`、`project_store_unregister`、`project_store_relocate`
- 数据库与备份：`project_store_read`（支持原始 UTF-8 二进制响应）、`project_store_commit`（支持行级增量与二进制载荷 + 修订 CAS）、`project_store_recover_backup`、`project_store_write_cover`、`project_store_read_cover`

**阶段 1 回滚方案**：不改前端现行流程、不触碰用户数据，回滚只需撤销本阶段提交。

---

### 阶段 2：前端仓储切换至目录 SQLite + 节点级增量保存 + `v0.11.x` 无损懒升级（已验证）
- 已新增 `src/services/projectStore/`（`types.ts`、`client.ts`、`canvasDiff.ts`、`registryCache.ts`、`folderProjectRepository.ts`、`folderDomainRepository.ts`、`legacyNativeUpgrade.ts`、`openRouting.ts`、`index.ts`），并在 Rust `project_store` 补齐 `open-registered` / `upgrade-legacy-native` 与 `epoch=1` / `project-<id>` 默认绑定对齐。
- 已通过 `cargo check --lib`、`cargo test --lib project_store::tests`（8/8）、`npm run typecheck`（`tsc -b`）及前端定向回归 7 个测试文件共 277/277 用例。
- **回滚方案**：原 IndexedDB 数据完整保留，回退旧客户端即可直接恢复读取。

### 阶段 3：统一「打开 / 导入」UI、新建/导入自选目录、脱机重定位与备份恢复弹窗（已验证）
- 已将 [ProjectLibraryModal.tsx](file:///d:/www/project/AI-Canvas-tauri/src/components/ProjectLibraryModal.tsx) 顶栏按钮合并为 **「打开 / 导入」**，接入启动页/项目库拖放自动分流（项目文件夹 / `project.aicproj` / `.aicanvas`）、后台异步探活与「外部 / 脱机 / 库损坏」角标、新建项目自选存放位置、右键菜单分离「重新定位文件夹 / 从列表移除 / 删除项目（含完整路径确认）」，以及脱机重定位与损坏备份恢复弹窗。
- 已新增 [OpenOrImportProjectDialog.tsx](file:///d:/www/project/AI-Canvas-tauri/src/components/projectImport/OpenOrImportProjectDialog.tsx)，完整覆盖原位打开、重复打开、克隆 ID 冲突二选一（原地重签独立副本 vs 按搬家重绑）、损坏库备份选择恢复、普通目录拒绝静默写入+二次确认初始化、以及 `v0.11.x` 原位升级打开。
- 已升级 [ProjectImportDialog.tsx](file:///d:/www/project/AI-Canvas-tauri/src/components/projectImport/ProjectImportDialog.tsx)、[nativeProjectImportService.ts](file:///d:/www/project/AI-Canvas-tauri/src/services/projectTransfer/nativeProjectImportService.ts) 及 [native_project_media.rs](file:///d:/www/project/AI-Canvas-tauri/src-tauri/src/files/native_project_media.rs) 支持传入预载归档路径与新建导入自选存放目录；在 [FileAppSettings.tsx](file:///d:/www/project/AI-Canvas-tauri/src/components/settings/FileAppSettings.tsx) 补充根目录说明与可选「一键全部落盘」批量原位升级入口。
- 已通过 `cargo check --lib`、`cargo test --lib native_project_media::tests`（31/31）、`npm run typecheck`（`tsc -b`）及前端 Stage 3 Vitest（`startupPage.test.tsx` 42、`projectImportDialog.test.tsx` 18、`projectStoreStage3Routing.test.ts` 4，合计 64/64 通过）。

### 阶段 4：彻底清理 `v0.11.0` 前旧项目结构兼容代码（已验证）
- **阶段 4A（运行时单轨收敛 + 删除 A/B 组）**：
  - 将 `projectModelRouter.ts`、Store 项目/导航/剧集/共享资产动作、媒体重定位、存储健康、资产查询/预览、剪辑窗口与 v4 归档链路收敛为单一 `p2/e2/c2` + 目录 SQLite 模型；`site/demo/demo.js` 迁移至 `ai-canvas-native-projects-v2`。
  - 扩展 `deleteProjectAuxiliaryDomainData` 在整项目删除时原子清理全局 IndexedDB 中项目级辅助域，同时保留分集单删对剧集记忆的保护，并补齐共享资产同步 `alreadyApplied` 幂等守卫。
  - 按用户批准清单删除 A 组（3 源码 + 2 测试）与 B 组（11 源码 + 13 测试），保留 `v0.11.x` `p2/e2/c2` IndexedDB 只读兜底与 `DB_VERSION = 27` 物理对象存储。
- **阶段 4B（抽取公共模块 + 删除 C 组 + 收紧审计与词典）**：
  - 将仍被业务/测试复用的 `projectModelSourceToken`、`assertNoProjectModelCredentials` 与备份清单接口抽取至 `src/services/projectModelComparisonMaterial.ts`，按批准清单删除 C 组（5 源码 + 5 测试）。
  - 收紧 `scripts/project-model-boundaries.json` 至仅剩 4 个非业务登记项（`schema.ts` DB27 建表保留 + 3 处 `lastActiveProjectId` 导航恢复）与 2 个关闭门禁，同步清理 `en-US` / `ja-JP` / `ko-KR` 词典中已随旧代码移除的 33 条孤儿词条，并更新模块文档。
  - 未纳入批准删除清单的文件（如仅在显式 Cargo feature 下触发的 `scripts/build-project-model-fixture-host.mjs`）保持不动。

---

### 媒体生成补查（2026-12-23，已实现，待桌面实机验收）

原故障发生在目录画布已经保存、生成预检仍读旧 IndexedDB 的交界处。版本不相等时误拦，碰巧相等时又可能接受过期快照。现在生成、确认、恢复、回填、历史、消息和引用检查按原项目路由，复用既有 `exchange_records`、项目键值、会话及剪辑表。命令和权限清单不变。详见[媒体生成与恢复](../文件与存储模块.md#目录项目的媒体生成与恢复)。

1. 自动化覆盖见 `tests/services/projectStoreMedia.test.ts` 和 Rust `project_store::tests`。前端用隔离的浏览器库和模拟 IPC，Rust 使用临时 SQLite 文件。二者均不调用付费服务。
2. 桌面验收可在独立测试目录用可控的测试服务进行。分别新建项目与升级含未结任务的项目，保存后从媒体节点或对话发起，确认正常版本能提交。并发点击、准备后再编辑、返回状态未知时，检查没有第二次请求。切到另一项目再模拟回执，切回后恢复，检查原任务号、画布、消息、命名文件及历史各保留一份。再核对角色图和剪辑转场。
3. 回退前先暂停发起新任务并核对未结回执。保留两个存储中的记录，按本次文件差异回退代码。旧客户端不会读取后续仅写入 SQLite 的回执，不能据此再次提交。
4. 独立副本重签仍须单独核对 `data_folder`、媒体记录键与原任务的继承策略。归档／更新的传输事务、共享素材同步、素材标签索引及移动围栏仍有 IndexedDB 使用点。本次保留其保护语义，未切换这些领域的仓储。

### 保存与预检开销（2026-12-23，已实现，待桌面实机验收）

1. 目录自动保存复用同版本的私有快照，预检只读摘要和生成所需输入。旧传输操作在建锁前先占用目录排他标记，结算后再核对，正常生成在提交事务内检查。沿用现有命令、表结构和权限，详见[存储边界](../文件与存储模块.md#目录项目的媒体生成与恢复)。
2. 隔离验证使用 `projectStoreCanvasSave.test.ts`、`projectStoreMedia.test.ts`、`projectStoreTransferGuard.test.ts` 及 Rust `media_preflight` 用例。对照 600 个节点中只改一个时的克隆数和写入行数，检查预检响应字节数、旧库访问次数，以及版本冲突、锁变化和引用缺失时能否阻止提交。
3. 桌面复核用独立目录和测试服务。保存后发起节点生成，再分别在准备中修改参考图、切换项目或开始传输。确认前者可提交，后者不会向错误目的地发请求。结算传输并重开目录后再试，核对没有残留拦截。
4. 回退前停止发起任务并结算传输，核对旧库和目录库中的未结记录。前后端按同一版本回退，不手工清除排他标记或传输日志。

## 7. 验收计划与当前缺口

- **当前状态**：
  - **阶段 1（已验证）**：Rust 原生目录工程库核心、路径/权限隔离、归档与媒体根接入已通过全部 Rust 单元测试与 ACL 回归测试。
  - **阶段 2（已验证）**：前端 `projectStore` 适配器、600 节点行级增量保存、`v0.11.x` 原位懒升级、项目域会话/消息/任务/记忆/历史/剪辑路由及 `.aicanvas` / `project.aicproj` 扫描保护已通过 `cargo check --lib`、`project_store::tests`（8/8）、`npm run typecheck` 及 7 个前端 Vitest 文件（277/277）。
  - **阶段 3（已验证）**：统一「打开 / 导入」弹窗与启动页拖放分流、新建/导入自选存放目录、在线/脱机/损坏角标、脱机重定位与损坏备份恢复弹窗及四语词典同步已通过 `cargo check --lib`、`native_project_media::tests`（31/31）、`npm run typecheck` 及前端 Vitest 3 个文件（64/64）。
  - **阶段 4（已验证）**：`v0.11.0` 前旧项目读写、双轨路由与 v1–v3 归档已移除，批准清单内 A/B/C 三组文件已删除；已通过全仓静态边界审计（1,557 文件、0 违规、0 余量预算、仅剩 4 处 DB27 结构保留/导航恢复边界）、`npm run typecheck`（`tsc -b` 0 错误）、`npx tsc -p tsconfig.test.json --noEmit`（全仓测试 0 错误）、`cargo check --lib` 与 Rust 4 组单测（96/96）、以及前端定向回归与四语词典完整性校验（全通过）。
  - **待用户桌面实机验收**：真实 Tauri 桌面端 600 节点增量保存、跨盘原位打开与搬家改名、脱机重定位、双开锁、损坏库 `.corrupt-*` 保全与快照恢复、外接盘热拔插 `Ctrl+S` 救稿，以及 v4 归档导出/导入往返。
- **阶段 1 验收**：在 `src-tauri/` 运行 `cargo check --lib`、`cargo test --lib project_store::tests`、`cargo test --lib path_policy::tests`、`cargo test --lib project_archive::tests`，并在仓库根目录运行 `npx vitest run tests/scripts/nativeAppCommandAcl.test.ts`（由用户执行或在明确授权后执行）。
- **阶段 2–3 桌面实机验收**：
  1. **性能**：600 节点测试项目编辑单个节点等待 2 秒自动保存，核对画布操作无掉帧、单次增量提交仅写变更行；含 10+ 项目的启动页（含 1 个脱机盘符）首屏瞬间渲染不卡顿。
  2. **便携性与零拷贝**：在非默认盘新建项目并添加媒体/遮罩/对话/记忆 → 返回启动页后在资源管理器直接移动和改名文件夹（确认无文件占用锁死）→ 通过「打开 / 导入」原地打开新位置，核对全部内容与相对路径素材正常加载。
  3. **稳定性与灾难恢复**：
     - 拷贝文件夹打开副本，验证独立副本重签 ID 与搬家重绑两路径；
     - 双开同一项目验证独占锁拦截；
     - 模拟主库字节损坏，验证原损坏文件保全为 `.corrupt-*` 且通过滚动备份一键恢复；
     - 模拟外接盘断开编辑后再插回按 `Ctrl+S`，验证未保存画布无损救回；
     - 核对关闭后目录内无残留 `-wal` / `-shm`，存储健康与资产面板不误显或误删 `.aicanvas/` 与 `project.aicproj`。
- **阶段 4 验收**：全量 `npm run typecheck`、前端定向回归、`cargo check --lib` 与 v4 归档导出/导入往返桌面验收。

## 8. 目录项目修复与补充验收

三个阶段已实现，真实桌面流程待验收。行为边界见[文件与存储](../文件与存储模块.md#旧项目升级恢复与移除)。使用临时项目和可丢弃的副本验收，保留原机应用数据与旧目录。

1. **数据安全**。核对目录初始化、备份恢复以及升级中断。分别模拟旧标记损坏、仅剩工程库和日志、两个目录共享项目 ID。应阻止误初始化或恢复到另一目录。中断画布、会话或最后发布步骤，重启后原项目仍可读取，未完成目录不能独立打开。重试应核对源版本、画布内容和关联数据。
2. **升级与导入**。用两个正常旧项目和一个缺失画布的旧项目批量升级。前两个可正常升级，第三项保留原因并允许单独重试。迁出失败时保存根目录保持原值。手选旧项目验证独立画布和剧集导航，手选未完成的导入目录应提示继续原操作。
3. **项目管理**。断开测试盘后仅从列表移除项目，重启时不出现旧库副本。接回磁盘打开原目录，核对会话、历史和任务。复制目录后选择独立副本，修改剪辑并重新保存、导出，确认原件保持原身份，副本没有重复剪辑。

回退按项目管理、升级与导入、数据安全逆序撤回对应代码和测试。未完成目录使用可识别迁移状态的版本先完成续办，避免旧版读取仍含新字段的清单或本机登记。回退代码不还原已写入的项目数据，不清理原库、备份、日志和用户目录。
