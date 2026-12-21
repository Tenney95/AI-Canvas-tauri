# 内置中转站模型目录同步

核对日期为 2026 年 12 月 21 日。新增 103 个候选，按站点和请求入口分开统计。RunningHub 的文生、图生和参考生成各占一个入口。LibAPI 两个别名和 CCC 的分组变化不计为新型号。

## 使用与兼容

打开「设置 → API Key」，选择厂商及分组，刷新目录，勾选所需型号并保存。在对应的文字、图片、视频或音频节点中选择。旧连接保留原来的勾选状态。需要账号目录的站点仍以所选站点、分组和当前 Key 为准。旧任务保留原来的连接和回执。本站提供的参考素材通道继续生效。

| 站点 | 文字 | 图片 | 视频 | 音频 | 新增 |
| --- | ---: | ---: | ---: | ---: | ---: |
| APIMart | 11 | 1 | 3 | 0 | 15 |
| CCC API | 2 | 1 | 0 | 0 | 3 |
| GRSAI | 1 | 0 | 1 | 0 | 2 |
| ToAPIs | 2 | 2 | 8 | 0 | 12 |
| LibAPI | 5 | 3 | 11 | 0 | 19 |
| 万象 RelayOnAPI | 1 | 0 | 1 | 0 | 2 |
| BeatAPI | 0 | 8 | 12 | 0 | 20 |
| RunningHub | 0 | 9 | 10 | 4 | 23 |
| Replicate | 0 | 1 | 6 | 0 | 7 |
| 合计 | 22 | 25 | 52 | 4 | 103 |

## 目录和请求差异

### APIMart、CCC API 与 GRSAI

- [APIMart 目录](https://api.apimart.ai/api/pricing/models/all)新增对话候选 `gpt-6.3-astra`、`claude-sonnet-5-5`、`claude-haiku-5-5`、`claude-fable-5.1`、`claude-fable-5.2`、`gemini-helium`、`gemini-3.7-flash`、`MiniMax-M4`、`qwen4-max`、`kimi-k3` 和 `step-3.7-flash`。图片 [flux-3.1-image](https://docs.apimart.ai/en/api-reference/images/flux-3.1-image/generation.md) 支持最多 10 张参考图。视频 [seedance-2-6](https://docs.apimart.ai/en/api-reference/videos/seedance-2-6/generation.md) 的帧模式使用自适应比例，[kling-v4.5-preview](https://docs.apimart.ai/en/api-reference/videos/kling-v4.5-preview/generation.md) 支持 480p 和 1080p，[flux-3.1-video](https://docs.apimart.ai/en/api-reference/videos/flux-3.1-video/generation.md) 的首帧与普通参考互斥。
- [CCC API 接口说明](https://cccapi.cn/legal/api-docs)列出 `Nano-Banana-3`、`gpt-6`、`claude-sonnet-5-5`。香蕉官 k 组提供 1K、2K、4K。GPT Image 2.6 标准型号更新白嫖、稳定及 GPT-Pro 组的预览范围。未核实 Seedream 5.5 的分组映射，未预置。
- [GRSAI 公告](https://grsai.ai/zh/announcements)与[目录](https://grsai.com/zh/models)确认新增 `gpt-6.3-astra` 和 [happywan](https://qmy27nhsd9.apifox.cn/531060669e0.md)。HappyWan 支持 2–45 秒，首尾帧与普通参考不得混用。12 月 14 日公告下架的 `gpt-5.6-terra` 和 `gpt-6.1-terra` 退出该站新候选。保留旧配置不代表上游仍接受这些请求。既有 GPT Image 2.6 的非方形输出需要单独调整发送校验。

### ToAPIs、LibAPI 与万象

- ToAPIs 继续按[国内](https://docs.toapis.cn/docs/zh/api-reference/models)或[国际](https://docs.toapis.com/docs/zh/api-reference/models)连接选择。新增 `gpt-6.3-astra`、`gpt-6.3-astra-official`、[grok-image](https://docs.toapis.cn/docs/zh/api-reference/images/grok-image/generation) 及 [muse-image-2](https://docs.toapis.cn/docs/zh/api-reference/images/muse-image-2/generation)。视频增加 [seedance-2-6](https://docs.toapis.cn/docs/zh/api-reference/videos/seedance-2-6/generation)、[seedance-2-ext](https://docs.toapis.cn/docs/zh/api-reference/videos/seedance-2-ext/generation)、[wan3.0-video-prime](https://docs.toapis.cn/docs/zh/api-reference/videos/wan3.0/generation)、[kling-4.5-preview](https://docs.toapis.cn/docs/zh/api-reference/videos/kling-4.5-preview/generation)、[grok-imagine-video-1.5-official](https://docs.toapis.cn/docs/zh/api-reference/videos/grok-imagine-video-1.5-official/generation)、[grok-imagine-video-official](https://docs.toapis.cn/docs/zh/api-reference/videos/grok-imagine-video-official/generation)、[muse-video-2](https://docs.toapis.cn/docs/zh/api-reference/videos/muse-video-2/generation) 和 [pixverse-v7](https://docs.toapis.cn/docs/zh/api-reference/videos/pixverse-v7/generation)。Kling 预览版有独立接口说明，汇总目录可能尚未列出。
- [LibAPI 公开参数](https://libapi.cc/v1/logical-models)与[请求协议](https://libapi.cc/openapi.json)使用对外请求 ID。文字增加 `deepseek-v4.1-flash-1214`、`gt-6.3-astra`、`gm-4-helium`、`glm-5.4`、`hy4-flash`。图片增加 `gm-nb-3-image`、`mu-image` 和 `mu-image-2.0`。视频增加 `seedance-2-6`、`seedance-2-6-promo`、`seedance-2-6-special`、`happywan-special`、`kling-v4-5-preview`、`magi-2`、`magi-2-special`、`pixverse-v7`、`mu-video-2.0`、`gm-omni-flash-1-2` 和 `fx-3-video`。兼容 `gm-nb-2.1-image` 和 `sn-music` 两个别名。已支持普通 Happy Wan 的首尾帧。Kling 4.5 Preview 的普通参考图数量说明有冲突，开放文生及首尾帧。
- [万象分组](https://api.relayonapi.com/api/pricing)在 Gemini 号池增加 `gemini-4-hydrogen-c1`，视频组增加 [sd-2.6-c3](https://relayonapi.com/docs?model=sd-2.6-c3)。后者支持横屏或竖屏、720p、4–30 秒。接入文生和单张普通参考图，按原连接鉴权取回视频。

### BeatAPI

沿用已有连接，保留原有入口可见性。参考素材使用公开 HTTPS 链接。[模型目录](https://docs.beatapi.io/llms.txt)与[本地清单](../../src/services/ai/providers/beatapiModelManifest.ts)列出了各版的独立请求名。

- 图片增加 [Seedream 5.5](https://docs.beatapi.io/api-reference/image-api/seedream-5-5) 标准版和 Beta、[GPT Image 2.6](https://docs.beatapi.io/api-reference/image-api/gpt-image-2-6-flare) 的 Flare 和 Sunburst 各两个版本、[MiniMax H3 Image](https://docs.beatapi.io/api-reference/image-api/minimax-h3-image) 标准版和 Highspeed。
- 视频增加 [Seedance 2.6](https://docs.beatapi.io/api-reference/video-api/seedance-2-6) 和 [Flash](https://docs.beatapi.io/api-reference/video-api/seedance-2-6-flash) 各两个版本、[Wan 3.0](https://docs.beatapi.io/api-reference/video-api/wan-3-0) 和 Prime、Kling 4.5 Preview、HappyWan Beta、MAGI-2 Beta，以及 [MiniMax H3](https://docs.beatapi.io/api-reference/video-api/minimax-h3) 标准版、Fast 和 Normal。Beta 和正式版的帧、参考模式分别校验。旧 MAGI-2 入口保留原有协议。

### RunningHub

[官方索引](https://www.runninghub.cn/runninghub-api-doc-cn/llms.txt)中以下 23 个操作沿用标准模型任务和本站上传。每个操作的 OpenAPI 地址记录在[模型定义](../../src/services/ai/providers/runninghubModelManifest.ts)的 `source` 字段。

- 图片增加 [FLUX 3.1 Image](https://www.runninghub.cn/runninghub-api-doc-cn/api-546340928.md) 标准版和 Fast 的文生图、图像编辑，[MiniMax H3 Image](https://www.runninghub.cn/runninghub-api-doc-cn/api-536424720.md) 标准版和 Highspeed 的文生图、图像编辑，以及 [Kling 4.0](https://www.runninghub.cn/runninghub-api-doc-cn/api-540073222.md) 的普通图片生成。
- 视频增加 [Seedance 2.5 Flash Token](https://www.runninghub.cn/runninghub-api-doc-cn/api-536804300.md) 和 [MAGI-2](https://www.runninghub.cn/runninghub-api-doc-cn/api-541630253.md) 各自的文生、图生、参考生成。[Vivix W1.2](https://www.runninghub.cn/runninghub-api-doc-cn/api-546162842.md) 提供标准、Fast、Ultra Fast 和 Auto。可以用相同图片作为首尾帧，普通参考素材不能与首尾帧混用。
- 语音增加 [Qwen Audio 3.1 TTS Next](https://www.runninghub.cn/runninghub-api-doc-cn/api-539710090.md)、[Plus](https://www.runninghub.cn/runninghub-api-doc-cn/api-539710091.md)、[Flash](https://www.runninghub.cn/runninghub-api-doc-cn/api-539710092.md) 和 [豆包语音合成 3.0](https://www.runninghub.cn/runninghub-api-doc-cn/api-546162846.md)。Next 支持最多 3 段参考音频，Plus 和 Flash 分别使用各自的音色表。采用可直接回填的音频文件格式。

### Replicate

复用 [Prediction](https://replicate.com/docs/topics/predictions/lifecycle) 的任务提交、查询和恢复。单视频结果使用 `output`，Kling 图片结果使用 `output.*`。

- [Seedance 2.6](https://replicate.com/bytedance/seedance-2.6/api/schema) 支持 720p 和 4k，[Flash](https://replicate.com/bytedance/seedance-2.6-flash/api/schema) 支持 720p 和 1080p。显式帧使用自适应比例，尾帧须配首帧，普通参考与帧不能混用。
- [Kling 4.5 Preview](https://replicate.com/kwaivgi/kling-v4.5-preview/api/schema) 支持首帧和首尾帧。[Wan 3.0](https://replicate.com/alibaba/wan-3/api/schema) 和 [Prime](https://replicate.com/alibaba/wan-3-prime/api/schema) 接受单首帧。[PixVerse V7](https://replicate.com/pixverse/pixverse-v7/api/schema) 的分辨率发到 `quality` 字段。
- [Kling 4 Image](https://replicate.com/kwaivgi/kling-v4-image/api/schema) 单次 1–9 张，最多 10 张参考图。为兼容 8–10 张参考图，采用各档共同的 10,000 英文或 4,200 非英文字符预算。

## 其他渠道与边界

| 渠道 | 核对结果 |
| --- | --- |
| [秘塔](https://metaso.cn/minimax-h3/api-docs/llms.txt) | 公开的 7 个型号均已覆盖。额外编辑和超分任务另需独立流程。 |
| [Amam](https://aigc-si.com/docs)、[天河](https://hcc.shuzhisuanwang.com/console/overview) | 公开页面或模型目录需要登录。保留已有配置及各站的账号查询方式。 |
| [Higgsfield](https://open.higgsfield.ai/models/alibaba/happy-wan/reference-to-video/api-reference)、[Nereo](https://api.nereo.io/llms.txt) | 可见 Happy Wan、Wan 3.0 等接口变化。新增操作需要另外审核原生请求路径，当前保留既有接入。 |
| Magpie | 服务器和账号由用户指定，继续读取各连接自己的 `/v1/models?kind=all`。 |
| Sora2U | 保持内置接入下架，旧任务延续原兼容逻辑。 |

仅在当前通道能处理输入和返回类型时添加候选。草稿转正式、素材分层、独立视频编辑、数字人、工作流和三维模型等专用操作均需各自的接口适配。未使用用户凭据或付费生成核验可用性。

## 验收与回退

在设置中分别验证已有连接和新连接。先查看目录，保存后检查相应节点的菜单。用模拟请求核对各站的路径、型号、参数和轮询结果。用未支持的分辨率、超量素材、单尾帧和混用场景验证提交前拦截，按各自模型的支持范围判定。若需回退，撤销本批目录同步提交即可，保留已有连接、模型选择和任务数据。
