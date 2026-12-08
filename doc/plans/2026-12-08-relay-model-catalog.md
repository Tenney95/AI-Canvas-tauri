# 内置中转站模型目录同步

核对日期为 2026 年 12 月 8 日。本次补入 216 个候选。应用使用各厂商的实际型号 ID 和已文档化的请求协议。新版目录候选由用户在设置中勾选后启用。保存的连接、型号选择和历史任务继续使用各自的配置和回执。

## 验收范围

| 验收项 | 判据 |
| --- | --- |
| AC-1 目录变化 | 各接入的新增型号能在正确厂商及类别的设置候选里找到，且账号目录仍按站点、连接 Key 或分组读取。 |
| AC-2 使用入口 | 新型号只有勾选并保存后才进入相应的生成或对话菜单。旧版本保存的已选型号具备原有的读取和调用条件。 |
| AC-3 请求及错误 | 模拟新型号请求检查精确路由、字段和选项。超量或混用等已确认的非法输入在提交前明确报错。 |
| AC-4 下架与兼容 | 厂商明确下架的型号与应用现有状态对照。保留历史协议快照及任务回执。目录缺项、权限差异和临时维护另有标记。 |

## 已同步的目录

### APIMart（13 项）

- 文本（2）　`minimax-m3`、`qwen3.8-max`。[官方模型与价格目录](https://api.apimart.ai/api/pricing/models/all)
- 图片（5）　`minimax-h3-image`、`minimax-h3-image-highspeed`、`mai-image-2.7`、`mai-image-2.7-flash`、`seedream-5-5`。[H3 Image](https://docs.apimart.ai/cn/api-reference/images/minimax-h3-image/generation) · [MAI Image 2.7](https://docs.apimart.ai/cn/api-reference/images/mai-image-2.7/generation) · [Seedream 5.5](https://apimart.ai/zh/model/seedream-5-5)
- 视频（6）　`MiniMax-H3-Lite`、`MiniMax-H3-Max`、`magi-2`、`happywan`、`happywan-prime`、`seedance-2-5-flash`。[H3 Lite](https://docs.apimart.ai/cn/api-reference/videos/minimax-h3/lite) · [H3 Max](https://docs.apimart.ai/cn/api-reference/videos/minimax-h3/max) · [MAGI-2](https://docs.apimart.ai/cn/api-reference/videos/magi-2/generation) · [HappyWan](https://docs.apimart.ai/cn/api-reference/videos/happywan/generation) · [Seedance 2.5 Flash](https://docs.apimart.ai/cn/api-reference/videos/seedance-2-5-flash/generation)
- 新媒体走各自的能力和字段，参考素材沿用该连接的上传。已有连接重开设置就能看到发布候选。[目录](../../src/services/ai/modelCatalog.ts) · [视频合同](../../src/services/ai/apimartVideoModels.ts)

### ToAPIs（106 项）

- 文本（99）　补入公开目录已声明 OpenAI Chat 的普通对话型号，含 GPT、Gemini、Claude、DeepSeek、GLM、Grok、Kimi、MiniMax、Qwen。[国内快照](https://docs.toapis.cn/docs/zh/api-reference/models) · [国际快照](https://docs.toapis.com/docs/zh/api-reference/models)
- 图片（3）　`gpt-image-2.6-flare`、`gpt-image-2.6-sunburst`、`doubao-seedream-5-5`。[GPT Image 2.6](https://docs.toapis.cn/docs/en/api-reference/images/gpt-image-2.6/generation) · [厂商目录](https://docs.toapis.cn/docs/zh/api-reference/models)
- 视频（4）　`seedance-2-5-flash`、`MiniMax-H3-Highspeed`、`MiniMax-H3-Lite`、`gemini-omni-1.2-flash-preview`。[Seedance Flash](https://docs.toapis.cn/docs/zh/api-reference/videos/seedance-2-5-flash/generation) · [MiniMax H3](https://docs.toapis.cn/docs/zh/api-reference/videos/minimax-h3/generation) · [Gemini Omni 1.2](https://docs.toapis.cn/docs/zh/api-reference/videos/gemini-omni-flash/generation-1-2)

### LibAPI（72 项）

- 文本（63）　补入普通对话型号，沿用公开请求 ID 和官方模型上下文窗口。[模型目录](https://libapi.cc/v1/logical-models) · [API 合同](https://libapi.cc/openapi.json)
- 图片（6）　`doubao-seedream-5-5`、`gt-image-2.6-sunburst`、`gt-image-2.6-flare`、`minimax-h3-image`、`kling-image-4.0`、`doubao-seedream-5-0-flash`。[模型参数](https://libapi.cc/v1/logical-models)
- 视频（2）　`happywan`、`viduq4`。音频（1）　`gm-3.8-flash-tts`。[模型参数](https://libapi.cc/v1/logical-models)

### 万象 RelayOnAPI（18 项）

- GPTpro 号池（6）　`gpt-6.2-astra`、`gpt-6.2-sol`、`gpt-6-astra`、`gpt-6-sol`、`gpt-5.6-sol`、`gpt-5.6-terra`。[分组目录](https://api.relayonapi.com/api/pricing)
- Gemini 号池（3）　`gemini-4-hydrogen`、`gemini-4-carbon`、`gemini-3.1-pro`。[分组目录](https://api.relayonapi.com/api/pricing)
- Claudekiro 号池（3）　`claude-sonnet-5-5`、`claude-fable-5-1`、`claude-haiku-5-5`。[分组目录](https://api.relayonapi.com/api/pricing)
- 图片分组（6）　`image-2-02`、`image-2.5-flare-02`、`image-2.5-sunburst-02`、`image-2.6-02`、`image-2.6-flare-02`、`image-2.6-sunburst-02`。这六个 ColorFlowAI 渠道为单张 1024×1024 文生图。[模型目录](https://api.relayonapi.com/api/pricing)

### GRSAI

公开目录的 39 项均已有内置候选。更新 GPT Image 2.5 Flare 与 Sunburst 的说明，移除已过期的维护状态。[模型目录](https://grsai.com/zh/models) · [公告](https://grsai.ai/zh/announcements)

### RunningHub（7 项）

- `seedream-v5.5/text-to-image`、`seedream-v5.5/image-to-image`。图生图支持 1–10 张参考图。PNG 支持透明背景，自定义像素档先校验尺寸范围。[文生图](https://www.runninghub.cn/runninghub-api-doc-cn/api-535396528.md) · [图生图](https://www.runninghub.cn/runninghub-api-doc-cn/api-535396530.md)
- `dola-Seedream-5.5/text-to-image`、`dola-Seedream-5.5/image-to-image`。Dola 的提示词上限独立设为 5,000 字符。[文生图](https://www.runninghub.cn/runninghub-api-doc-cn/api-535396529.md) · [图生图](https://www.runninghub.cn/runninghub-api-doc-cn/api-535396531.md)
- `seedream-v5-flash/text-to-image`、`seedream-v5-flash/image-to-image`。分辨率字段沿用该渠道的小写档位，图生图支持 1–10 张参考图。[文生图](https://www.runninghub.cn/runninghub-api-doc-cn/api-519905082.md) · [图生图](https://www.runninghub.cn/runninghub-api-doc-cn/api-519905081.md)
- `bytedance/doubao-seed-audio-1.5/audio-generation`。支持最多 6 段音频参考或 1 张参考图，沿用 RunningHub 官方上传和原任务查询。[音频生成](https://www.runninghub.cn/runninghub-api-doc-cn/api-542971846.md)

## 已下架、权限与待核实项

| 厂商 | 核对结果 |
| --- | --- |
| APIMart | `sora-2` 的公开媒体目录缺项，精确型号的价格接口仍返回该项。内置候选保留。[型号价格](https://api.apimart.ai/api/pricing/model?model=sora-2) · [按 Key 查询模型](https://docs.apimart.ai/cn/api-reference/texts/models/list) |
| ToAPIs | 国内与国际站的 218 项公开快照一致。最终候选按所选站点和 Key 获取。有些历史 ID 未列入快照，`MiniMax-H3-Max-Turbo` 仍有官方接口文档。[国内目录](https://docs.toapis.cn/docs/zh/api-reference/models) · [国际目录](https://docs.toapis.com/docs/zh/api-reference/models) |
| LibAPI | 官方公开目录返回 159 项，未标记 `deprecated:true`。`sr-2-official`、`wan2.7-video`、`gm-3.1-flash-tts` 这次未出现，保留旧候选定义和调用合同。现有认证目录继续按平台活跃列表筛选。[公开目录](https://libapi.cc/v1/logical-models) |
| 万象 RelayOnAPI | 本次公开价格目录未出现 `sd-2.5-c2`，历史调用保留。`sd-2.5-c3` 当前商品说明只列参考图和音频，确切视频入参待独立验收，沿用现有已确认协议。[平台目录](https://api.relayonapi.com/api/pricing) |
| GRSAI | 官方历史公告中的 `gpt-5.4`、`nano-banana`、`sora-image`、`gpt-image-1.5` 已不在应用的内置候选中。12 月 8 日的 Nano Banana 系列通知为临时波动。[官方目录](https://grsai.com/zh/models) · [公告](https://grsai.ai/zh/announcements) |
| CCC API | 公开模型广场可打开，目录数据请求要求登录。应用继续用各分组自己的 Key 拉取。[模型广场](https://cccapi.cn/model-plaza?embedded=1) |
| Amam | 文档要求登录，`/v1/models` 需要账号 Key。现有连接继续按认证目录发现。[官方文档](https://aigc-si.com/docs) |
| 秘塔、天河 | 秘塔公开教程仍列 H3。天河控制台的完整目录需要账号，公开资料未确认新版或退役。[秘塔 H3](https://metaso.cn/minimax-h3/sub2api-guide) · [天河控制台](https://hcc.shuzhisuanwang.com/console/overview) |
| Higgsfield、BeatAPI、Nereo | 应用当前接入的 MAGI-2 三家均有独立 API 文档。账号权限以各平台为准。[Higgsfield](https://open.higgsfield.ai/models/sand/magi-2/text-to-video/api-reference) · [BeatAPI](https://docs.beatapi.io/api-reference/video-api/magi-2) · [Nereo](https://api.nereo.io/models/sand/magi-2/text-to-video) |
| Magpie | 按用户所选连接和 Key 查询 `/v1/models?kind=all`。每个连接有自己的候选及上下文窗口。 |
| Sora2U | 应用此前已下架整个内置厂商。旧配置和历史任务沿用既有兼容逻辑。[产品说明](../模型与生成模块.md#sora2u-内置接入下架) |

ToAPIs 的旧候选 `qwen3.8-flash`、`qwen3.8-27b`、`gpt-image-2.5-flare-vip`、`gpt-image-2.5-sunburst-vip`、`gemini-nano-banana-2.1-vip`、`gemini-3.1-flash-image-preview-vip`、`gemini-3-pro-image-preview-vip`、`seedance-2-fast-ext`、`MiniMax-H3-Max-Turbo`、`veo3.1-quality`、`sora-2-official` 未列在本期公开快照中。保留这些候选的既有合同，账号刷新仍按站点和 Key 返回的清单匹配。[平台公开快照](https://docs.toapis.cn/docs/zh/api-reference/models)

APIMart 的 Zoe 草稿转成片、Kling 4.0／Flash 的编辑与续写，以及 Midjourney Niji 8 的专用入口，均需要独立任务合同。ToAPIs 公布的 Seed Audio 1.5 与豆包 TTS 3.0、LibAPI 的 Omni 1.2，以及 RunningHub 的视频翻配、分轨和 Seedream 图层拆分，也需要各自的输入或结果处理。上表只计入应用已有可执行合同的型号。

## 本次新增文本型号的完整 ID

<details>
<summary>ToAPIs 的 99 个请求 ID</summary>

- `claude-fable-5`、`claude-fable-5-1`、`claude-fable-5-1-official`、`claude-fable-5-2`、`claude-fable-5-official`、`claude-haiku-4-5`、`claude-haiku-4-5-official`、`claude-haiku-5-5`
- `claude-opus-4-5-official`、`claude-opus-4-6`、`claude-opus-4-6-official`、`claude-opus-4-7`、`claude-opus-4-7-official`、`claude-opus-4-8`、`claude-opus-4-8-official`、`claude-opus-5`
- `claude-opus-5-5-official`、`claude-opus-5-official`、`claude-sonnet-4-5-official`、`claude-sonnet-4-6`、`claude-sonnet-4-6-official`、`claude-sonnet-5`、`claude-sonnet-5-5`、`claude-sonnet-5-5-official`
- `claude-sonnet-5-official`、`deepseek-flash`、`deepseek-v4-flash`、`deepseek-v4-pro`、`gemini-2.0-flash-lite-official`、`gemini-2.0-flash-official`、`gemini-2.5-flash-official`、`gemini-2.5-pro-official`
- `gemini-3-flash-official`、`gemini-3-flash-preview-official`、`gemini-3-pro-official`、`gemini-3-pro-preview-official`、`gemini-3.1-flash-lite-official`、`gemini-3.1-flash-lite-preview-official`、`gemini-3.1-pro`、`gemini-3.1-pro-preview-official`
- `gemini-3.5-flash-lite-official`、`gemini-3.5-flash-official`、`gemini-3.6-flash`、`gemini-3.6-flash-official`、`gemini-3.7-flash`、`gemini-3.7-flash-official`、`gemini-3.8-flash-official`、`gemini-4-argon-official`
- `gemini-4-carbon`、`gemini-4-carbon-official`、`gemini-4-hydrogen`、`gemini-4-hydrogen-official`、`gemini-4-neon`、`glm-5`、`glm-5.1`、`glm-5.2`
- `glm-5.3`、`gpt-4.1-mini-official`、`gpt-4.1-nano-official`、`gpt-4.1-official`、`gpt-4o-mini-official`、`gpt-4o-official`、`gpt-5-mini-official`、`gpt-5-nano-official`
- `gpt-5.2-official`、`gpt-5.4-mini-official`、`gpt-5.4-nano-official`、`gpt-5.4-official`、`gpt-5.4-pro-official`、`gpt-5.5-official`、`gpt-5.5-pro-official`、`gpt-5.6-luna-official`
- `gpt-5.6-sol`、`gpt-5.6-sol-official`、`gpt-5.6-terra`、`gpt-5.6-terra-official`、`gpt-6-astra`、`gpt-6-astra-official`、`gpt-6-luna-official`、`gpt-6-sol`
- `gpt-6-sol-official`、`gpt-6.1-sol-official`、`gpt-6.1-terra`、`gpt-6.1-terra-official`、`gpt-6.2-astra`、`gpt-6.2-astra-official`、`gpt-6.2-sol`、`gpt-6.2-sol-official`
- `grok-4.5`、`grok-4.6`、`kimi-k2.5`、`kimi-k2.6`、`kimi-k3`、`kimi-k3.1-pro`、`kimi-k3.1-pro-highspeed`、`MiniMax-M2.5`
- `qwen3-max`、`qwen3.5-flash`、`qwen3.5-plus`

</details>

<details>
<summary>LibAPI 的 63 个公开请求 ID</summary>

- `deepseek-v4.1-flash-1017`、`deepseek-v4-flash`、`deepseek-v4-pro`、`deepseek-v4-pro-0813`、`gt-6.2-astra`、`gt-6.2-sol`、`gm-4-carbon`、`gm-4-neon`
- `gm-4-hydrogen`、`glm-5.3-flashx`、`mimo-v2.6-pro`、`qwen4-max`、`gt-6.1-terra`、`gt-6-sol`、`gt-6-astra`、`gt-6-luna`
- `gt-5.6-sol`、`gt-5.6-terra`、`gt-5.6-luna`、`gt-5.5`、`gt-5.4`、`gt-5.4-mini`、`gt-5.4-nano`、`cl-fable-5-2`
- `cl-sonnet-5-5`、`cl-haiku-5-5`、`cl-fable-5-1`、`cl-opus-5`、`cl-sonnet-5`、`cl-fable-5`、`cl-opus-4-8`、`cl-opus-4-7`
- `cl-opus-4-6`、`cl-sonnet-4-6`、`cl-haiku-4-5`、`doubao-seed-2-1-pro`、`doubao-seed-2-0-pro`、`kimi-k3.1-pro`、`kimi-k3`、`qwen3.8-max`
- `qwen3.8-omni-flash`、`glm-5.3`、`minimax-m3.1-flash`、`minimax-m3`、`hy4`、`gm-3.7-flash`、`gm-3.6-flash`、`gm-3.5-flash-lite`
- `gm-3.1-pro`、`gm-3.1-flash-lite`、`gm-3-pro`、`gm-3-flash`、`gk-4.6`、`gk-4.5`、`gk-4-20-non-reasoning`、`mu-spark-1.3`
- `qwen3.7-flash`、`qwen3.7-max`、`qwen3.7-plus`、`qwen3.6-plus`、`qwen3.5-omni-flash`、`glm-5.2`、`minimax-m4`

</details>

## 验证及回滚

- 变更前 15 个目录、连接及合同测试文件通过 1,073 项。变更后把 RunningHub 请求和旧合同快照纳入同一轮回归，17 个文件通过 1,159 项。相关命令均由 `node ./node_modules/vitest/vitest.mjs run --dir tests` 运行。记录标识分别为 `2132241180` 与 `1342887765`，基线提交 `2b4f601b`。
- 应用类型检查 `node ./node_modules/typescript/bin/tsc -b`、改动文件 ESLint、UTF-8 和 Git 差异检查通过。未执行真实模型生成或桌面实机验收。
- 桌面验收时打开已有缓存的连接，核对新增候选及原勾选状态。按账号权限选中一个媒体型号并保存，确认新型号出现在对应节点和对话入口。按国内、国际和分组连接复查账号目录的筛选行为。
- 回滚可撤销本次目录与适配代码。已保存连接、已生成文件或历史任务均无数据迁移。
