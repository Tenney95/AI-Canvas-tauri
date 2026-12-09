# AI 镜头预演视频输入方案

整段视频和抽帧拼图两条路径已实现，待 Tauri 与实际模型验收。2026-12-09 用户追加说明，希望统一支持视频输入和按时间采样分析，并参考 Codex 的分析方式处理音轨。

## 目标和边界

用户可以在导演节点的浮动输入框或镜头预演弹窗中 `@` 一个已有视频的素材节点或生成节点。应用按当前模型和连接选择整段视频，或有时间码的抽帧拼图。模型根据原片时间顺序组织摄影机位置、朝向、景别和人物走位，并返回现有的白模场景 JSON。

复用现有 1–60 秒连续单镜场景。原片有多镜时，输出用户指定的一镜，未指定时选第一镜。重复引用同一节点只发送一次。不同视频节点超过一个时先提示修改引用。输出保留每个原片硬切需要独立的多镜时间线，并验证旧场景、编辑、播放及导出兼容。

整段视频使用两类已有模型连接，并保留原音轨。

- 火山方舟官方北京 Chat Completions，从目录中确认支持视频理解的模型开始，例如 `doubao-seed-2-0-lite-260428`。本地和外部视频沿用当前连接的私有 TOS，使用视频内容部件传入签名 URL，并按方舟视频理解限制检查素材大小。[方舟视频理解](https://console.volcengine.com/ark/region:cn-beijing/docs/video-understanding) · [方舟 Chat API](https://docs.volcengine.com/docs/ark/chat-api?lang=en)
- 已配置 Gemini 原生协议且确认支持视频理解的模型。源视频限制 14 MB，内联请求体限制 20 MB。大文件的 Files API 需要新增上传和处理状态轮询。[Gemini 视频理解](https://aistudio.google.com/docs/video-understanding) · [Gemini Files API](https://ai.google.dev/api/files?authuser=6)

支持图片的模型接收一张最多包含 24 帧的带时间码拼图。拼图的采样跨越原画面轨，最多 4 MiB。干净的图片加文字请求可用于 GPT-6.2 Sol 等视觉模型。应用在内存中采样音轨响度，提供有限的时间窗口用于判断停顿和强弱。已有本地语音模型只接受授权的磁盘文件，当前这条路径没有合适的临时音轨接口，故未启用对白转写，也未调用外部转写服务。[GPT-6.2 Sol 输入模态](https://developers.openai.com/api/docs/models/gpt-6.2-sol)

使用明确的模型和请求协议判断视频能力。模型不兼容或视频不可用时，在推理请求前返回原因。对于原生 Gemini，要在有界读取时提前检查内联预算。视频、签名 URL 和服务端回显不写入节点数据、历史记录及诊断日志。通过已有取消和项目派生守卫中断失效请求，生成失败时保留原场景。

## 实施范围

| 文件 | 改动 |
| --- | --- |
| `src/services/ai/textModelCapabilities.ts` | 识别官方 GPT-6 视觉模型，仍以模型显式声明优先。 |
| `src/services/ai/textVideoInput.ts` | 复用有界素材读取、方舟 TOS 和取消处理，准备协议所需的视频部件和本地错误。 |
| `src/services/ai/modelProtocolMediaFiles.ts` | 复用现有远端有界读取能力，让 Gemini 路径能在读取过程中检查大小。 |
| `src/services/ai/chatApiProtocol.ts` | 编码 Gemini 原生视频部件和方舟视频部件。 |
| `src/services/ai/generateText.ts` | 接收预演显式启用的选项，先校验模型，准备媒体，核对输入仍有效，再发送请求。 |
| `src/services/director/directorPrevisService.ts` | 解析显式视频节点引用，加入按原片时间推导运镜及走位的提示，并复用原场景保存。 |
| `src/services/director/directorPrevisVideoFrames.ts`、`src/services/director/directorPrevisVideoAudio.ts` | 使用已有媒体读取器生成抽帧拼图和局部音轨节奏提示。 |
| `src/services/generationService.ts`、`src/components/director/DirectorPrevisDialog.tsx` | 两个入口显示同样的模型不兼容、视频无法读取和超限提示。 |
| `src/i18n/locales/en-US/nodes.ts`、`src/i18n/locales/ja-JP/nodes.ts`、`src/i18n/locales/ko-KR/nodes.ts` | 同步预演视频提示。 |
| `tests/services/generateTextProtocol.test.ts`、`tests/services/chatApiProtocol.test.ts`、`tests/services/director/directorPrevisService.test.ts` | 添加视频请求结构、抽帧回退和提交前失败的回归断言。 |
| `doc/导演台与Blender模块.md`、本方案 | 记录支持范围、操作顺序和验收缺口。 |

实施顺序为先接引用与协议，再接预演和提示，最后验收两个入口。回滚可以撤销这一阶段的代码和文档改动。现有预演场景无需迁移。

## 验收项

| ID | 桌面路径 | 需求 | 判据 | 来源 | 状态 |
| --- | --- | --- | --- | --- | --- |
| AC-1 | 正常 | 在浮动输入框和预演弹窗 `@` 视频节点即可生成。 | 两入口都通过预演服务，视频素材节点及生成节点可被解析。 | 用户请求 | OPEN |
| AC-2 | 正常 | 将整段视频发送给已支持的模型，同一节点重复引用只发送一次。 | Gemini 请求包含原视频字节的视频部件。方舟请求包含完整视频的 TOS 引用。两路都只有一个视频部件，且保留文字和参考图。 | 用户请求 | OPEN |
| AC-3 | 正常 | 从原片生成运镜与人物走位。 | 白模 JSON 通过现有校验并能播放。实机用带停顿、转向和跟拍的短片核对动作时间与摄影机变化。 | 用户请求 | OPEN |
| AC-4 | 异常 | 不兼容模型、无效视频、超限或多视频输入时说明原因。 | 两入口展示相应提示，且未发出正文推理请求。对不兼容模型，素材读取和上传也未启动。 | 模型与素材边界 | OPEN |
| AC-5 | 异常 | 上传中取消或更换源节点时保护项目与已有场景。 | 过期输入无新推理提交或场景写回，原场景仍可打开。 | 既有派生守卫 | OPEN |
| AC-6 | 正常 | 保留文字、图片和分镜表输入，保持单镜场景的切镜规则。 | 对照无视频的请求与场景。含切镜输入时按所确认的规则选择输出镜头。 | 既有导演台合同 | OPEN |
| AC-7 | 正常 | 图片模型可通过时间码拼图和音轨活动提示分析原片。 | 图片模型收到一张拼图和时间对齐的文字提示，未收到视频地址或音频文件。 | 用户追加要求 | OPEN |
| AC-8 | 异常 | 无音轨或音轨不能解码时仍能提交画面。 | 使用无音轨视频和不可解码的音轨样本，核对模型请求中保留拼图和对应状态。 | 用户追加要求 | OPEN |

本次未运行测试，待用户验收。验收在仓库根目录运行定向测试 `npm test -- tests/services/generateTextProtocol.test.ts tests/services/chatApiProtocol.test.ts tests/services/director/directorPrevisService.test.ts tests/components/directorPrevisDialog.test.tsx`。完整门槛来自 `package.json`，为 `npm run lint`、`npm run typecheck`、`npm run test:typecheck`、`npm test` 和 `npm run build`。实机在 Tauri 中使用带对白、停顿和明确走位的短视频验证不同模型。录像、模型响应和音轨采样只用于核对当前请求，不写入项目验收记录。
