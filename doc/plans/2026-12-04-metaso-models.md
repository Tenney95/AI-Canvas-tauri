# 秘塔六款视频和图片模型接入方案

状态为已实现，待桌面和真实接口验收。2026-12-04 用户确认本方案并授权运行本机定向测试。

## 范围

在 API Key 设置中提供一条「秘塔 Metaso」连接，供五个视频模型和一个图像模型使用。保存连接后，模型按媒体类别出现在现有选择器。厂商网页链接使用 [用户给定的秘塔页面](https://metaso.cn/minimax-h3/?s=tauri)，请求使用秘塔 API 地址。既有自定义秘塔连接继续使用原地址和凭据。

| 模型 ID | 分辨率 | 时长 |
| --- | --- | --- |
| `MiniMax-H3` | `480p`、`512p`、`768P`、`1080p`、`2K` | 4–30 秒，2K 最长 15 秒 |
| `seedance-2.0-mini`、`seedance-2.0-fast` | `480p`、`720p` | 4–15 秒 |
| `seedance-2.0` | `480p`、`720p`、`1080p`、`4k` | 4–15 秒 |
| `seedance-2.5` | `480p`、`720p`、`1080p` | 4–30 秒 |
| `MiniMax-H3-Image` | 官方 1K／2K／4K 尺寸表 | 每个任务一张 |

视频目录和接口示例来自[秘塔公开模型目录](https://metaso.cn/api/video-generation/models)和[开发页](https://metaso.cn/minimax-h3/?s=tauri)的「API 调用」弹窗。H3 视频按[秘塔官方插件](https://github.com/meta-sota/ComfyUI-MiniMaxH3-API/blob/main/api_client.py)上传本地图片、视频和音频。H3 Image 按[生图文档](https://metaso.cn/minimax-h3/image-api-guide)使用无凭据 HTTP(S) 链接或内联参考图，应用固定提交 PNG。Seedance 的公开 API 示例使用 HTTPS 素材。网页登录态的上传流程要求独立的登录凭据与模型字段，Seedance 的 Bearer 文件上传合同待秘塔确认。剪辑器本机首尾帧转场暂未接入这条连接。

## 改动与回滚

- `src/services/ai/providers/metasoModelManifest.ts` 新增型号、能力以及提交与查询合同。
- `src/services/ai/providerCatalogService.ts` 注册本地模型清单和厂商入口。
- `src/services/ai/providerPolicies.ts` 同步连接模型标识，限制参考素材使用厂商合同。
- `src/services/ai/generateVideo.ts` 使用现有视频内容数组，按秘塔各型号校验画幅、时长与参考角色。
- `src/services/uploadService.ts` 复用现有 MiniMax 文件读取与响应解析，为秘塔 H3 固定秘塔上传地址及连接身份。
- `src/services/ai/generateImage.ts` 复用声明式图片执行器，按秘塔的像素表、参考格式和限制准备提交。
- `tests/services/metasoModelManifest.test.ts` 覆盖型号、参数、素材限制和提交及查询字段。
- `tests/services/providerCatalogService.test.ts` 覆盖设置目录和指定外链。
- `tests/services/modelRequestTransport/metasoMedia.test.ts` 与 `tests/services/generateVideo/metaso.test.ts` 覆盖调用选择、Key 隔离、文件准备与原任务查询。
- `doc/模型与生成模块.md` 更新既有秘塔说明。

沿用现有任务回执和凭据存储。撤销以上接入即可回滚代码。用户新增的秘塔连接由现有设置管理。

## 验收项

| ID | 验收内容 | 判据 | 平台 / 路径 | 来源 | 状态 |
| --- | --- | --- | --- | --- | --- |
| AC-1 | 新连接提供截图中的六个模型和指定厂商链接 | 目录断言精确匹配六个 ID、媒体类别和外链 | desktop / happy | 用户截图与链接 | OPEN |
| AC-2 | 视频按型号和原连接创建、查询并交付 | 合同测试核对原 Key、提交和查询路径、分辨率、时长、参考角色及结果字段 | desktop / happy | 秘塔目录及示例 | OPEN |
| AC-3 | H3 视频本地参考经秘塔上传，H3 Image 本地参考随请求内联，Seedance HTTPS 参考按原地址提交 | 模拟传输核对实际请求字段和参考顺序，无外部媒体托管调用 | desktop / happy | 图片文档、H3 官方插件、Seedance 示例 | OPEN |
| AC-4 | H3 Image 按厂商尺寸生成并交付单张图片 | 合同测试核对尺寸表、三图上限、创建和查询路径、签名结果 URL | desktop / happy | 秘塔生图文档 | OPEN |
| AC-5 | 无效参数、失败的文件读取或未确认的 Seedance 本地上传在创建任务前报错 | 定向用例断言错误和零次生成提交 | desktop / error | 已核对的厂商合同 | OPEN |
| AC-6 | 既有自定义秘塔与其他厂商仍按各自合同执行 | 原 MetaSo 自定义协议和共用媒体路径回归用例继续通过 | desktop / happy | 仓库兼容约定 | OPEN |

## 定向验证

2026-12-04 基线为 11 个文件、843 项通过。加入秘塔目录、合同、图片和视频请求用例后，14 个文件、869 项通过。测试使用模拟素材与响应。发布构建、桌面端连真实 Key 的生成与回填未验证。
