# 新版项目导入导出修复

## ASSUMPTIONS

- 普通更新和新建导入都继续使用 v4 项目包。包内历史修订的既有身份与摘要可继续验证。
- 双方只新增画布成员且插入位置相同时，沿用两边各自顺序，本机新增项排在对方新增项前。
- 旧包只有发送方地址时保留可辨认的素材名称和重选提示。发送方地址不能证明接收端同名文件的归属。

## 目标与范围

修复上一轮审查报告的 8 项问题和退出提示。素材仍走当前项目的受控根、包内文件清单与发布事务。每阶段可独立回滚本阶段源码。现有项目和包继续通过原来的导入或保存入口使用。

## 阶段与文件

1. 已实施｜协作更新与恢复。修改 `src/services/nativeProjectUpdatePreservation.ts`、`src/services/projectTransfer/projectMergeV2Service.ts`、`src/services/nativeProjectRawRecovery.ts`。在 `tests/services/nativeProjectUpdatePreservation.test.ts`、`tests/services/projectTransfer/projectExchangeV2.test.ts` 和 `tests/services/nativeProjectRawRecovery.test.ts` 补回归。沿已选择的标准化快照判断素材绑定和公开字段删除，继续保护本机专用信息。恢复只重绑本根中已核验的文件。
2. 已实施｜素材往返、镜头身份和归档清单。修改 `src/utils/projectAssetMention.ts`（新增）、`src/utils/projectArchiveShotRows.ts`（新增）、`src/types/index.ts`、`src/components/nodes/shared/useMentionEditorInput.ts`、`src/services/ai/promptResolver.ts`、`src/services/ai/scriptImageReferences.ts`、`src/services/storageService.ts`、`src/services/nativeProjectUpdatePreservation.ts`、`src/services/nativeProjectRawRecovery.ts`、`src/services/nativeProjectAssetRecovery.ts`、`src/services/projectTransfer/nativeProjectArchiveService.ts`、`src/services/projectTransfer/projectModelArchiveNativePort.ts`、`src/services/projectTransfer/projectModelArchiveService.ts`、`src/services/projectTransfer/projectArchiveV4.ts` 与 `src/services/projectTransfer/projectExchangeV2Format.ts`。复用包内文件身份，把可证明来源的图片引用带到收件方。旧遮罩及标注与主图分开绑定。冲突镜头行在归档投影时按表确定稳定身份，并重绑镜头引用。只从新归档排除已脱离引用的冻结副本，续办操作按原冻结清单核对。回归入口在 `tests/services/storageServiceProjectLoad.test.ts`、`tests/services/storageServiceProjectLoad/inlineProjectMedia.ts`、`tests/services/scriptImageReferences.test.ts`、`tests/services/projectTransfer/projectArchiveV4.test.ts`、`tests/services/projectTransfer/projectModelArchiveNativePort.test.ts`、`tests/services/projectTransfer/projectModelArchiveService.test.ts` 和 `tests/services/nativeAssetReferenceFiles.test.ts`。
3. 已实施｜保存失败提示与模块说明。修改 `src/App.tsx`、`src/store/store.projects.ts`、`src/i18n/locales/en-US/common.ts`、`src/i18n/locales/ja-JP/common.ts`、`src/i18n/locales/ko-KR/common.ts` 与 `doc/文件与存储模块.md`。提示保留窗口并备份文本或节点文件。正常导出维持先保存的行为。

## 验收条件

| id | statement | oracle | platform | path | source | status |
| --- | --- | --- | --- | --- | --- | --- |
| AC-1 | 选中对方素材 B 显示并保存为 B，普通节点新正文保留。 | A 与 B 同时存在的更新夹具断言持久化结果和协作快照指向 B；提示词单改和原索引用例通过。 | desktop | happy | 本次审查第 1 项 | OPEN |
| AC-2 | 授权的参考图删除能应用。 | 场景或道具移除一张参考图，接收方的提交候选只保留其余参考图。 | desktop | happy | 本次审查第 7 项 | OPEN |
| AC-3 | 更新依然拒绝丢失幸存记录的未知本机字段、活动任务状态或未证明路径。 | 测试夹具断言更新拒绝且没有替换原记录。 | desktop | error | AC-1 和 AC-2 的保存边界 | OPEN |
| AC-4 | 双方从共同版本分别新增的节点、连线、分组一起合并。 | 三类成员顺序与实体一致，验证通过；同位置采用已列明的排序。 | desktop | happy | 本次审查第 6 项 | OPEN |
| AC-5 | 恢复点在素材迁移后仍可打开分镜、导演台及镜像地址。 | 同根完整路径映射使对应字段与恢复索引一致；别根、外链和正文无误改。 | desktop | happy | 本次审查第 8 项 | OPEN |
| AC-6 | 没有核验依据的旧路径仍阻止恢复提交。 | 路径相似但缺少所属根证明的夹具应拒绝。 | desktop | error | AC-5 的恢复边界 | OPEN |
| AC-7 | 从资产库引用的图片可跨机器导出、导入和重新读取。 | 用不同素材根走真实归档投影和收件映射，接收方只解析本项目素材，包正文无发件方路径。 | desktop | happy | 本次审查第 2 项 | OPEN |
| AC-8 | 无文件载荷或归属证明的旧引用允许打开项目并提示重新选择。 | 历史 v4 包仍能校验，导入后该引用不读取发送方地址或接收方同名文件。 | desktop | error | 本次审查第 2、3 项的历史兼容 | OPEN |
| AC-9 | 主图、遮罩与旧位图标注按各自的文件身份保存和往返。 | 在主根和子根构造独立图片，导入后遮罩与标注解析到相应的接收方文件，移除操作不会恢复已清除图层。 | desktop | happy | 本次审查第 3 项 | OPEN |
| AC-10 | 已移除所有引用的冻结素材不会出现在新包。 | 新包清单排除旧副本；现行引用和原操作已冻结的文件继续通过原校验。 | desktop | happy | 本次审查第 4 项 | OPEN |
| AC-11 | 已有分镜表副本的项目可归档，镜头引用仍归所属表。 | 两张表有同一原始行 ID 时可序列化、读取并再导出，两边镜头引用正确，第二次使用相同逻辑身份。 | desktop | happy | 本次审查第 5 项 | OPEN |
| AC-12 | 保存失败时反馈可用的备份方式。 | 触发退出失败和自动保存失败，文案指向保留窗口和独立备份；项目导出仍只在保存成功后开始。 | desktop | error | 用户的退出警告截图 | OPEN |
| AC-13 | 既有音视频选择沿用可携带的文件绑定，正文代码示例保持字面量。 | 重复保存同一提示词得到同一引用身份，正文代码示例与缺失素材的回归断言通过。 | desktop | happy | Deviation | OPEN |

## 检查与回滚

- 在仓库根目录执行 `npm run lint`、`npm run typecheck`、`npm run test:typecheck`、`npm run test` 和 `npm run build`。按本轮授权运行基线和改后检查。
- 桌面验收使用隔离的测试作品和双方测试安装。分别核对保存重开、新建导入、协作更新、重复导出和恢复点。
- 每阶段回滚以该阶段的源码差异为单位。旧包或已有项目中的原文件可继续作为材料，直到桌面验收确认。

## ATTEMPT LOG

- 用户已确认阶段方案并授权执行本地检查。工作树基线为 `adccd253`。
- 改前应用与测试类型检查、构建及涉及源码的定向 lint 通过。定向测试 8 文件 161 项通过。全仓 lint 的已有结果为 4566 项错误、4 项警告，输出包含仓库中的历史副本。全量测试已发现已有失败，仍在串行运行。
- 本地完整日志位于 `verify/native-transfer-20261209/`。
- 隔离修复工作树的定向回归 14 文件 283 项通过，改动文件 ESLint、应用及测试类型检查和构建通过。隔离目录的全仓 ESLint 有两处改前可复现的错误。全量测试在基线和修复工作树各自运行，已单独复核修复工作树首先报告的四条失败和 79 条模拟 Store 的异步异常在基线同样存在。
- 桌面端的双机导入导出和退出弹窗仍待验收。
