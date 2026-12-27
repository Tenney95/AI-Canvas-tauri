# AI Canvas Tauri

[简体中文](README.md) · **English** · [日本語](README.ja.md) · [한국어](README.ko.md)

![AI Canvas Tauri — From idea to storyboard to video](doc/images/github-social-preview.jpg)

**AI Canvas is a local-first desktop app for visual storytelling. Keep scripts and references on a canvas, generate images and video with AI, and cut your shots into a short film.**

Start with a character sketch. Connect it to several image nodes to try different compositions, then drop your favorites into a storyboard. For a series, each episode has its own canvas and shares a library of characters, locations and props with the rest of the show.

**[Website](https://aicanvasai.top/) · [Live demo](https://tenney95.github.io/AI-Canvas-tauri/#shotWrap) · [Download desktop app](https://github.com/Tenney95/AI-Canvas-tauri/releases/latest) · [Manual (Chinese)](https://tenney95.github.io/AI-Canvas-tauri/manual.html) · [Share your work](https://github.com/Tenney95/AI-Canvas-tauri/discussions) · [Support on Afdian](https://ifdian.net/a/AI-Canvas) · [Contribute](#contributors)**

[![GitHub Stars](https://img.shields.io/github/stars/Tenney95/AI-Canvas-tauri?style=flat&label=Star%20on%20GitHub)](https://github.com/Tenney95/AI-Canvas-tauri/stargazers)
![Version](https://img.shields.io/badge/version-0.12.2-6366f1)
![Tauri](https://img.shields.io/badge/Tauri-2-24c8db)
![React](https://img.shields.io/badge/React-19-61dafb)
![React Flow](https://img.shields.io/badge/React_Flow-12-ff0072)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178c6)
![License](https://img.shields.io/badge/license-source--available-f59e0b)

[Capabilities](#capabilities) · [Getting Started](#getting-started) · [Preview](#preview) · [Sponsors](#sponsors) · [Run from source](#run-from-source) · [Documentation](#documentation) · [License](#license)

## Capabilities

| Stage | What you can do |
| --- | --- |
| [Canvas and assets](https://tenney95.github.io/AI-Canvas-tauri/manual.html#canvas) | Keep text, images, video, audio and notes together. Connect nodes to pass prompts and references between them. Organize reusable assets with folders and tags. |
| [Scripts and episodes](https://tenney95.github.io/AI-Canvas-tauri/manual.html#script-asset-extraction) | Write outlines and episode scripts, map character relationships, and extract characters, locations and props from the script. Review them before adding them to the library and choosing a cast and props for each episode. |
| [Storyboards and cameras](https://tenney95.github.io/AI-Canvas-tauri/manual.html#director) | Plan the action, dialogue and duration of each shot. Try camera angles on 3D models, preview shots in the director workspace and refine scenes in Blender. |
| [Generation and workflows](https://tenney95.github.io/AI-Canvas-tauri/manual.html#comfy) | Connect model providers, local ComfyUI servers or cloud workflows to generate batches of images, video clips, voiceovers and music. |
| [Animation and editing](https://tenney95.github.io/AI-Canvas-tauri/manual.html#shotlist-timeline) | Edit animation frames and export GIFs or image sequences. Send finished clips to the timeline in storyboard order, then edit subtitles, voiceovers and transitions before export. |
| [AI assistant](https://tenney95.github.io/AI-Canvas-tauri/manual.html#assistant) | Ask the assistant to use project materials to revise a script, review a storyboard or edit the canvas. Choose read-only planning, approval for each change or autonomous execution. |
| [Plugins and MCP](https://tenney95.github.io/AI-Canvas-tauri/manual.html#plugins) | Extend the app with custom nodes and tools. Connect the assistant to MCP services or give an external client access to the canvas. |
| [Project files and sharing](https://tenney95.github.io/AI-Canvas-tauri/manual.html#storage) | Keep projects and media in local folders. Export a project package for handoff or manually sync project assets through S3-compatible storage. |

> **Review permissions before connecting tools.** Python plugins run with your user privileges. External MCP control is off by default. A client with the token can modify or delete projects and call paid models.

## Getting Started

- **Explore the canvas.** Open the [browser demo](https://tenney95.github.io/AI-Canvas-tauri/#shotWrap) and click “在浏览器里试用” to move nodes, connect them and add notes. Generation and local file access require the desktop app.
- **Make a storyboard.** In the [desktop app](https://github.com/Tenney95/AI-Canvas-tauri/releases/latest), create a project and import a reference image into an image node. Add a storyboard with three rows for arriving at the station, delivering a letter and watching the train leave. Drag the image node into the first row. This [exercise (in Chinese)](https://tenney95.github.io/AI-Canvas-tauri/manual.html#first-try-no-key) needs no API key.
- **Generate an image.** In Settings → API Key, add a provider, select a model and save. Try the [image generation node](https://tenney95.github.io/AI-Canvas-tauri/manual.html#first-try-generate). Cloud services receive the inputs you select and may charge for requests.

## Preview

![AI Canvas Tauri Screenshot](public/screenshot.png)

## Sponsors

### Support the project and its contributors

If AI Canvas helps you create, you can [support the project on Afdian](https://ifdian.net/a/AI-Canvas). Sponsorship is voluntary; give only what you are comfortable with. Reporting issues, sharing your work, leaving a Star and contributing code are all welcome ways to help.

**I will set aside most sponsorship income to share with outstanding code contributors, so people who help build AI Canvas can share in the project's growth. Selection criteria and distribution details will be published later.**

[Read about the project and contributor revenue sharing](https://ifdian.net/p/172129e4e27a11f1b27452540025c377) · [Join development](#contributors)

### Project sponsors

<table>
  <tr>
    <td align="center" width="140">
      <a href="https://www.runninghub.ai/call-api?source=github"><img src="doc/images/sponsors/runninghub-logo.png" alt="RunningHub API" width="80" height="80"></a><br>
      <a href="https://www.runninghub.ai/call-api?source=github"><strong>RunningHub API</strong></a>
    </td>
    <td>
      <strong>Thanks to <a href="https://www.runninghub.ai/call-api?source=github">RunningHub API</a> for supporting this project!</strong>
      <ul>
        <li><strong>400+ models and 8,000+ versions</strong>, including Seedance, Kling, MiniMax, Nano Banana and Veo, with access to international model editions.</li>
        <li><strong>High concurrency and pay-as-you-go billing</strong>; Seedance online tools start at <strong>CNY 0.21/second</strong>.</li>
        <li><strong>From script to finished video</strong> with online tools including an infinite canvas, ComfyUI and AI agents.</li>
        <li><strong>One platform</strong> for LLM, multimodal and workflow APIs, plus AI applications.</li>
      </ul>
      <a href="https://www.runninghub.ai/call-api?source=github">Explore models and APIs</a> · Contact <a href="mailto:zhenyuedong@haima.me">zhenyuedong@haima.me</a> for discounts and free API testing.<br>
      <sub>Models, versions, pricing, offers and access are subject to RunningHub's official information and your account permissions.</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="140">
      <a href="https://metaso.cn/minimax-h3/?s=tauri"><img src="doc/images/sponsors/metasota-logo.png" alt="Meta Sota" width="120"></a><br>
      <a href="https://metaso.cn/minimax-h3/?s=tauri"><strong>Meta Sota</strong></a>
    </td>
    <td>
      <strong>MiniMax H3 Video Generation API | Meta Sota</strong>
      <ul>
        <li>Powered by <strong>8,000 GPUs</strong>, with rates starting at <strong>CNY 0.01/second</strong> for 768p and <strong>CNY 0.016/second</strong> for 1080p.</li>
        <li>Generate videos up to <strong>30 seconds</strong> in a single request, with an OpenAI-compatible API and ComfyUI support. Meta Sota says the service costs less than running the model locally.</li>
        <li>【HappyWan】Limited-time offer: 42% off!</li>
      </ul>
      <a href="https://metaso.cn/minimax-h3/?s=tauri">Sign up through this link</a> to get free credits and exclusive discounts.
    </td>
  </tr>
</table>

## Tech Stack

| Technology | Purpose |
| --- | --- |
| [Tauri 2](https://tauri.app/) + Rust | Desktop shell, windows, files, updates, local models and system capabilities |
| [React 19](https://react.dev/) + TypeScript 6 | UI, domain types and strict type checking |
| [React Flow 12](https://reactflow.dev/) | Node canvas, connections and view controls |
| [Zustand 5](https://zustand.docs.pmnd.rs/) | Slice-based global state management |
| [Tailwind CSS 3](https://tailwindcss.com/) | Component styling and `canvas-*` design tokens |
| [Vitest](https://vitest.dev/) | Automated testing |
| SQLite | Desktop projects, canvases, video edits and project conversations |
| IndexedDB | Local settings and app-wide data |

## Run from source

### Prerequisites

Run the commands below from the repository root. The frontend uses npm with Node.js 22.x (22.13.0 or later) or 24.x. Desktop development also requires Rust and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/). On Windows, install CMake and the Visual Studio “Desktop development with C++” workload.

See the [development guide](doc/开发指南.md) for toolchain details and troubleshooting. The lightweight director workspace works without Blender. See the [Blender guide](doc/导演台与Blender模块.md#手动安装) for optional editing and AI scene setup tools. Both guides are in Chinese.

### Install dependencies

```bash
# Install dependencies from the lockfile
npm ci
```

### Start the development environment

```bash
# Start the desktop app and its frontend
npm run tauri dev

# For web development only, use this command instead (http://localhost:1420)
npm run dev
```

### Check and build

```bash
# Lint, type-check the app and tests, and run unit tests
npm run check

# Build the frontend
npm run build

# Build the desktop app, including the frontend and MCP adapter
npm run tauri build
```

## Documentation

- [Online manual (Chinese)](https://tenney95.github.io/AI-Canvas-tauri/manual.html) · [Offline HTML](site/manual.html) · [Release notes](https://github.com/Tenney95/AI-Canvas-tauri/releases)
- [MCP and command-line tools (Chinese)](doc/MCP控制模块.md)
- [Module documentation (Chinese)](doc/文档导航.md)
- [开发指南](doc/开发指南.md): environment, commands, directories, conventions, debugging and FAQ (in Chinese)
- [架构说明](doc/架构说明.md): core modules, data flow, security boundaries and performance design (in Chinese)
- [Plugin development guide (Chinese)](doc/插件开发规范.md): manifests, JavaScript/Python runtimes, nodes, UI, permissions and releases
- [ComfyUI 工作流集成说明](doc/ComfyUI工作流集成说明.md): import, IO node detection, content/parameter injection and result retrieval (in Chinese)
- [对话式画布助手功能方案](doc/对话式画布助手-功能方案.md)
- [对话助手 Agent 能力实施方案](doc/对话助手-Agent能力实施方案.md)
- [打包与发版流程](doc/打包与发版流程.md)

Long-term engineering boundaries are defined by [AGENTS.md](AGENTS.md); architecture decision records live in [`doc/adr/`](doc/adr/).

## License

This project is licensed under the **AI Canvas Tauri Source-Available License**; see [LICENSE](LICENSE) for the full terms.

Learning, research, internal use, modification and integration use are permitted. Unauthorized rebranding for sale, white-label distribution, source-code resale, commercial redistribution, and commercializing the project as a competing product are prohibited.

This project is not open source under the OSI definition. For commercial licensing, please contact the copyright holder.

### Third-party assets

The toolbar and properties panel of the canvas note visual design reference [Excalidraw](https://github.com/excalidraw/excalidraw); see [doc/licenses/excalidraw-MIT.txt](doc/licenses/excalidraw-MIT.txt) for its license.

## Contact

Discord: [Join the AI Canvas community](https://discord.gg/wZ5Qqab78B)

Development QQ group: 873354155

## Contributors

Help us make AI Canvas better. Contributions are welcome across React / TypeScript, Tauri / Rust, model and workflow integrations, plugins, documentation and translations.

1. Read the [development guide](doc/开发指南.md) and [module documentation index](doc/文档导航.md), both currently in Chinese, to understand the project structure and engineering boundaries.
2. Report reproducible problems in [Issues](https://github.com/Tenney95/AI-Canvas-tauri/issues) and discuss ideas in [Discussions](https://github.com/Tenney95/AI-Canvas-tauri/discussions). Discuss larger features or structural changes before implementing them.
3. Start with a focused change and open a [Pull Request](https://github.com/Tenney95/AI-Canvas-tauri/pulls) for a fix, feature, documentation update or translation. Describe the problem, your changes and what you verified.

The sponsorship income sharing plan for outstanding code contributors is described under [Sponsors](#sponsors). Selection criteria and distribution details will be published later.

Thank you to everyone helping build the project:

<p>
  <a href="https://github.com/zhurui0523" title="zhurui0523"><img src="https://images.weserv.nl/?url=github.com/zhurui0523.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="zhurui0523" /></a>
  <a href="https://github.com/stars-one" title="stars-one"><img src="https://images.weserv.nl/?url=github.com/stars-one.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="stars-one" /></a>
  <a href="https://github.com/luckcatlin2000" title="luckcatlin2000"><img src="https://images.weserv.nl/?url=github.com/luckcatlin2000.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="luckcatlin2000" /></a>
  <a href="https://github.com/Lazzz-y" title="Lazzz-y"><img src="https://images.weserv.nl/?url=github.com/Lazzz-y.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="Lazzz-y" /></a>
  <a href="https://github.com/lalanbv" title="lalanbv"><img src="https://images.weserv.nl/?url=github.com/lalanbv.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="lalanbv" /></a>
  <a href="https://github.com/xiaozangao" title="xiaozangao"><img src="https://images.weserv.nl/?url=github.com/xiaozangao.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="xiaozangao" /></a>
  <a href="https://github.com/orlova851986-debug" title="orlova851986-debug"><img src="https://images.weserv.nl/?url=github.com/orlova851986-debug.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="orlova851986-debug" /></a>
</p>
