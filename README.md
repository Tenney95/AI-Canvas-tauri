# AI Canvas Tauri

**简体中文** · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

![AI Canvas Tauri — 从创意、分镜到视频的本地优先创作画布](doc/images/github-social-preview.jpg)

**AI Canvas 是一款本地优先的桌面创作工具。你可以在画布上整理剧本和素材，用 AI 生成图像和视频，再把镜头剪成短片。**

把一张角色参考图连到多个图像节点，就能对比不同构图，挑出喜欢的画面放进分镜表。制作短剧时，每集都有独立画布，全剧共用人物、场景和道具。

**[官网](https://aicanvasai.top/) · [在线体验](https://tenney95.github.io/AI-Canvas-tauri/#shotWrap) · [下载桌面版](https://github.com/Tenney95/AI-Canvas-tauri/releases/latest) · [操作手册](https://tenney95.github.io/AI-Canvas-tauri/manual.html) · [分享作品与交流](https://github.com/Tenney95/AI-Canvas-tauri/discussions) · [爱发电支持](https://ifdian.net/a/AI-Canvas) · [参与开发](#代码贡献)**

[![GitHub Stars](https://img.shields.io/github/stars/Tenney95/AI-Canvas-tauri?style=flat&label=Star%20on%20GitHub)](https://github.com/Tenney95/AI-Canvas-tauri/stargazers)
![Version](https://img.shields.io/badge/version-0.12.3-6366f1)
![Tauri](https://img.shields.io/badge/Tauri-2-24c8db)
![React](https://img.shields.io/badge/React-19-61dafb)
![React Flow](https://img.shields.io/badge/React_Flow-12-ff0072)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178c6)
![License](https://img.shields.io/badge/license-source--available-f59e0b)

> ⭐ **开源计划：** 当本项目的 GitHub Stars 达到 **10,000（10k）** 时，项目自有代码将转用 **[MIT License（MIT 许可证）](https://opensource.org/license/mit)**，允许自由使用、修改、分发和商用，须保留版权声明和许可文本。在此之前，仍以 [LICENSE](LICENSE) 中的当前许可条款为准。

[核心能力](#核心能力) · [快速开始](#快速开始) · [界面预览](#界面预览) · [赞助支持](#赞助支持) · [从源码运行](#从源码运行) · [项目文档](#项目文档) · [License](#license)

## 核心能力

| 创作环节 | 可以做什么 |
| --- | --- |
| [画布与素材](https://tenney95.github.io/AI-Canvas-tauri/manual.html#canvas) | 把文字、图片、音视频和笔记放在一起，用连线传递提示词和参考素材。按文件夹和标签整理常用素材。 |
| [剧本与分集](https://tenney95.github.io/AI-Canvas-tauri/manual.html#script-asset-extraction) | 写大纲和分集剧本，梳理人物关系。从剧本中提取角色、场景和道具，确认入库后为每集安排出场人物和所需道具。 |
| [分镜与取景](https://tenney95.github.io/AI-Canvas-tauri/manual.html#director) | 按镜头安排画面、动作、对白和时长。用 3D 模型试机位，在导演台预演镜头，也可以用 Blender 细化场景。 |
| [生成与工作流](https://tenney95.github.io/AI-Canvas-tauri/manual.html#comfy) | 连接模型服务、本地 ComfyUI 或云端工作流，批量出图，为镜头生成视频、配音和音乐。 |
| [动画与剪辑](https://tenney95.github.io/AI-Canvas-tauri/manual.html#shotlist-timeline) | 编辑逐帧动画，导出 GIF 或序列帧。将完成的视频片段按分镜顺序送入时间轴，调整字幕、配音和转场后导出成片。 |
| [AI 助手](https://tenney95.github.io/AI-Canvas-tauri/manual.html#assistant) | 让助手根据项目资料整理剧本、检查分镜或操作画布。按任务选择只读规划、逐步确认或自主执行。 |
| [插件与 MCP](https://tenney95.github.io/AI-Canvas-tauri/manual.html#plugins) | 用插件扩展节点和工具。助手可以连接外部 MCP 服务，也可以授权外部客户端操作画布。 |
| [项目与交接](https://tenney95.github.io/AI-Canvas-tauri/manual.html#storage) | 在本地文件夹保存工程和素材，导出项目包交给他人，或通过兼容 S3 的存储手动同步项目资产。 |

> **连接外部工具前请核对权限。** Python 插件以当前用户权限运行。MCP 外部控制默认关闭，持有令牌的客户端可以修改或删除项目、调用付费模型。

## 快速开始

- **先试画布**　在[浏览器演示](https://tenney95.github.io/AI-Canvas-tauri/#shotWrap)里点「在浏览器里试用」，拖动节点、连线或添加笔记。生成和本机文件操作需要桌面版。
- **做第一张分镜表**　在[桌面版](https://github.com/Tenney95/AI-Canvas-tauri/releases/latest)新建项目，用图像节点导入一张参考图。添加分镜表，按「到站、交信、列车开走」写三行，再把图像节点拖进第一行的画面格。[完整练习](https://tenney95.github.io/AI-Canvas-tauri/manual.html#first-try-no-key)无需 API Key。
- **生成第一张图**　在「设置 → API Key」添加服务商、勾选模型并保存，再用[生成图像节点](https://tenney95.github.io/AI-Canvas-tauri/manual.html#first-try-generate)试一张。调用云端模型会向服务商发送所选输入，可能产生费用。

## 界面预览

![AI Canvas Tauri Screenshot](public/screenshot.png)

### 资源库

统一浏览项目文件与全局资产，按类型、文件夹和标签筛选素材。

![资源库：全局资产、文件夹与标签筛选](doc/images/asset-library.jpg)

### 资产详情与提示词

全屏预览图片，查看与编辑提示词、参考图和标签，并查看图片尺寸、文件大小与来源。

![资产详情：图片预览、提示词、标签与文件信息](doc/images/asset-preview.jpg)

### 帧动画编辑

逐帧预览与编辑动画，调整帧顺序、偏移、播放帧率和角色对齐。

![帧动画编辑：逐帧预览、偏移调整与角色对齐](doc/images/animation-editor.jpg)

## 赞助支持

### 为项目与贡献者发电

如果 AI Canvas 帮到了你，欢迎通过[爱发电支持项目](https://ifdian.net/a/AI-Canvas)。赞助自愿，量力而行；反馈问题、分享作品、点一颗 Star 或贡献代码，同样都是支持。

**我会留出大部分赞助收入，与优秀的代码贡献者一起分红，让认真参与开发的人也能分享项目成长的收益。具体评选与分配方式后续公开。**

[了解项目与贡献者分红的想法](https://ifdian.net/p/172129e4e27a11f1b27452540025c377) · [一起参与开发](#代码贡献)

### 项目赞助方

<table>
  <tr>
    <td align="center" width="140">
      <a href="https://www.runninghub.ai/call-api?source=github"><img src="doc/images/sponsors/runninghub-logo.png" alt="RunningHub API" width="80" height="80"></a><br>
      <a href="https://www.runninghub.ai/call-api?source=github"><strong>RunningHub API</strong></a>
    </td>
    <td>
      <strong>感谢 <a href="https://www.runninghub.ai/call-api?source=github">RunningHub API</a> 支持本项目！</strong>
      <ul>
        <li><strong>400+ 主流模型、8000+ 版本</strong>，覆盖 Seedance、Kling、MiniMax、Nano Banana、Veo 等，并支持国际版模型访问。</li>
        <li><strong>高并发、按量付费</strong>，随用随充；Seedance 在线工具低至 <strong>0.21 元/秒</strong>。</li>
        <li><strong>从剧本到成片</strong>：无限画布、ComfyUI 与 Agent 等在线工具协同完成创作。</li>
        <li><strong>统一 API 接入</strong>：LLM、多模态、工作流 API 与 AI 应用。</li>
      </ul>
      <a href="https://www.runninghub.ai/call-api?source=github">查看模型与 API</a> · 折扣与免费测试请联系 <a href="mailto:zhenyuedong@haima.me">zhenyuedong@haima.me</a>。<br>
      <sub>模型、版本、价格、优惠及可用权限以 RunningHub 官方页面和实际开通情况为准。</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="140">
      <a href="https://metaso.cn/minimax-h3/?s=tauri"><img src="doc/images/sponsors/metasota-logo.png" alt="秘塔科技" width="120"></a><br>
      <a href="https://metaso.cn/minimax-h3/?s=tauri"><strong>秘塔科技</strong></a>
    </td>
    <td>
      <strong>MiniMax H3 视频生成 API｜秘塔科技</strong>
      <ul>
        <li>由 <strong>8,000 张 GPU</strong> 提供算力，768p 低至 <strong>0.01 元/秒</strong>，1080p 低至 <strong>0.016 元/秒</strong>。</li>
        <li>支持直接生成最长 <strong>30 秒</strong>的视频，API 兼容 OpenAI 协议、ComfyUI，比本地部署还便宜。</li>
        <li>【HappyWan】限时折扣：5.8折！</li>
      </ul>
      通过 <a href="https://metaso.cn/minimax-h3/?s=tauri">专属链接注册</a>，即可享受赠送额度及专属优惠。
    </td>
  </tr>
</table>

## 技术栈

| 技术 | 用途 |
| --- | --- |
| [Tauri 2](https://tauri.app/) + Rust | 桌面壳、窗口、文件、更新、本地模型与系统能力 |
| [React 19](https://react.dev/) + TypeScript 6 | UI、领域类型和严格类型检查 |
| [React Flow 12](https://reactflow.dev/) | 节点画布、连线与视图控制 |
| [Zustand 5](https://zustand.docs.pmnd.rs/) | Slice 化全局状态管理 |
| [Tailwind CSS 3](https://tailwindcss.com/) | 组件样式与 `canvas-*` 设计 token |
| [Vitest](https://vitest.dev/) | 自动化测试 |
| SQLite | 桌面项目、画布、剪辑工程与项目对话 |
| IndexedDB | 本机配置与全局数据 |

## 从源码运行

### 环境要求

在仓库根目录执行以下命令。前端需要 npm 和 Node.js，建议使用 22.x（至少 22.13.0）或 24.x。桌面开发还需要 Rust 和 [Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)。Windows 还需 CMake 和 Visual Studio 的「使用 C++ 的桌面开发」工作负载。

[开发指南](doc/开发指南.md)列出了工具链和常见问题。轻量导演台无需安装 Blender。Blender 编辑和 AI 搭景的可选依赖见[导演台与 Blender](doc/导演台与Blender模块.md#手动安装)。

### 安装依赖

```bash
# 按锁文件安装依赖
npm ci
```

### 启动开发环境

```bash
# 启动桌面应用，自动启动前端
npm run tauri dev

# 仅开发网页时改用此命令 (http://localhost:1420)
npm run dev
```

### 检查与构建

```bash
# 代码规范、应用与测试类型检查、单元测试
npm run check

# 前端构建
npm run build

# 桌面打包，已包含前端和 MCP 适配器构建
npm run tauri build
```

## 项目文档

- [在线操作手册](https://tenney95.github.io/AI-Canvas-tauri/manual.html) · [离线版 HTML](site/manual.html) · [各版本更新记录](https://github.com/Tenney95/AI-Canvas-tauri/releases)
- [MCP 与命令行工具](doc/MCP控制模块.md)
- [模块文档导航](doc/文档导航.md)
- [开发指南](doc/开发指南.md)：环境、命令、目录、开发约定、调试和常见问题
- [架构说明](doc/架构说明.md)：核心模块、数据流、安全边界和性能设计
- [插件开发规范](doc/插件开发规范.md)：Manifest、JavaScript/Python 运行时、自定义节点、权限、安全边界、安装更新与发布规范
- [开源插件开发示例：逐帧拉片](https://github.com/luckcatlin2000/ai-canvas-video-frame-review-plugin)：参考自定义界面、授权视频抽帧、模型分析、线稿转换与分镜节点输出；插件需用户单独安装。
- [ComfyUI 工作流集成说明](doc/ComfyUI工作流集成说明.md)：导入、IO 节点识别、内容与参数注入、结果取回
- [对话式画布助手功能方案](doc/对话式画布助手-功能方案.md)
- [对话助手 Agent 能力实施方案](doc/对话助手-Agent能力实施方案.md)
- [打包与发版流程](doc/打包与发版流程.md)

长期工程边界以仓库内的 [AGENTS.md](AGENTS.md) 为准，架构决策记录位于 [`doc/adr/`](doc/adr/)。

## License

本项目采用 **AI Canvas Tauri Source-Available License**，完整条款见 [LICENSE](LICENSE)。

允许学习、研究、内部使用、修改和集成使用。禁止未经授权的套壳销售、白标分发、源码转售、商业再分发及将本项目作为同类产品进行商业化。

本项目并非 OSI 定义下的开源项目。如需商业授权，请联系版权方。

### 第三方素材

画布笔记的工具条与属性面板视觉设计参考自 [Excalidraw](https://github.com/excalidraw/excalidraw)，其许可证见 [doc/licenses/excalidraw-MIT.txt](doc/licenses/excalidraw-MIT.txt)。

## Contact

Discord: [加入 AI Canvas 社区](https://discord.gg/wZ5Qqab78B)

开发沟通 QQ 群：873354155

## 代码贡献

欢迎开发者一起把 AI Canvas 做得更好。无论你熟悉 React / TypeScript、Tauri / Rust、模型与工作流适配、插件开发，还是文档与多语言，都可以找到参与的方向。

1. 先读[开发指南](doc/开发指南.md)和[模块文档导航](doc/文档导航.md)，了解项目结构与工程边界。
2. 在 [Issues](https://github.com/Tenney95/AI-Canvas-tauri/issues) 提交可复现的问题，在 [Discussions](https://github.com/Tenney95/AI-Canvas-tauri/discussions) 交流想法；较大的功能或结构调整先讨论方案。
3. 从范围明确的小改动开始，通过 [Pull Request](https://github.com/Tenney95/AI-Canvas-tauri/pulls) 提交修复、功能、文档或翻译，并说明解决的问题、改动内容和验证情况。

优秀代码贡献者的赞助收益分享计划见[赞助支持](#赞助支持)，具体评选与分配方式后续公开。

感谢每一位参与项目建设的贡献者：

<p>
  <a href="https://github.com/zhurui0523" title="zhurui0523"><img src="https://images.weserv.nl/?url=github.com/zhurui0523.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="zhurui0523" /></a>
  <a href="https://github.com/stars-one" title="stars-one"><img src="https://images.weserv.nl/?url=github.com/stars-one.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="stars-one" /></a>
  <a href="https://github.com/luckcatlin2000" title="luckcatlin2000"><img src="https://images.weserv.nl/?url=github.com/luckcatlin2000.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="luckcatlin2000" /></a>
  <a href="https://github.com/orlova851986-debug" title="orlova851986-debug"><img src="https://images.weserv.nl/?url=github.com/orlova851986-debug.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="orlova851986-debug" /></a>
  <a href="https://github.com/Lazzz-y" title="Lazzz-y"><img src="https://images.weserv.nl/?url=github.com/Lazzz-y.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="Lazzz-y" /></a>
  <a href="https://github.com/lalanbv" title="lalanbv"><img src="https://images.weserv.nl/?url=github.com/lalanbv.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="lalanbv" /></a>
  <a href="https://github.com/xiaozangao" title="xiaozangao"><img src="https://images.weserv.nl/?url=github.com/xiaozangao.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="xiaozangao" /></a>
  <a href="https://github.com/Voinay" title="Voinay"><img src="https://images.weserv.nl/?url=github.com/Voinay.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="Voinay" /></a>
</p>
