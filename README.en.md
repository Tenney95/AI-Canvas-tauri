# AI Canvas Tauri — AI Canvas, Short Drama & Asset Management

![AI Canvas Tauri — From idea to storyboard to video](doc/images/github-social-preview.jpg)

**Bring ideas, characters, storyboards and videos onto one canvas, with ComfyUI, AI agents and MCP.**

[![GitHub Stars](https://img.shields.io/github/stars/Tenney95/AI-Canvas-tauri?style=flat&label=Star%20on%20GitHub)](https://github.com/Tenney95/AI-Canvas-tauri/stargazers)

**[Live demo](https://tenney95.github.io/AI-Canvas-tauri/) · [Download desktop app](https://github.com/Tenney95/AI-Canvas-tauri/releases) · [Share your work](https://github.com/Tenney95/AI-Canvas-tauri/discussions) · [Support on Afdian](https://ifdian.net/a/AI-Canvas) · [Contribute](#contributors)**

[简体中文](README.md) · **English** · [日本語](README.ja.md) · [한국어](README.ko.md)

> A local-first AI canvas and visual workflow desktop app for **AI short drama creation, AI asset management, image/video generation and storyboarding**, with **ComfyUI, conversational AI agents and MCP**, built on **Tauri 2 + React 19 + React Flow 12**.

AI Canvas Tauri organizes text, images, video, audio, frame-by-frame animation, Markdown, shot lists, 360° panoramas and hand-drawn notes into connectable canvas nodes. In a single project you can orchestrate generation pipelines, manage characters, scenes, props and local media assets, run ComfyUI workflows, and use the conversational assistant to query or modify the canvas, generate media, dispatch read-only sub-agents, read authorized files, and accumulate project memory. Projects can also be split into series and episodes — each episode of an AI short drama gets its own canvas, while the character library and assets are shared across the whole series.

![Version](https://img.shields.io/badge/version-0.12.2-6366f1)
![Tauri](https://img.shields.io/badge/Tauri-2-24c8db)
![React](https://img.shields.io/badge/React-19-61dafb)
![React Flow](https://img.shields.io/badge/React_Flow-12-ff0072)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178c6)
![License](https://img.shields.io/badge/license-source--available-f59e0b)

**Live demo:** <https://tenney95.github.io/AI-Canvas-tauri/> (try it right on the landing page, with a built-in demo canvas)

**Download:** <https://github.com/tenney95/AI-Canvas-tauri/releases> (desktop installers)

[Live demo](https://tenney95.github.io/AI-Canvas-tauri/) · [Download](https://github.com/tenney95/AI-Canvas-tauri/releases) · [Sponsors](#sponsors) · [Capabilities](#capabilities) · [Getting Started](#getting-started) · [Contribute](#contributors) · [Documentation](#documentation) · [License](#license)

> The web version is ideal for exploring the canvas and interface. File system, credential storage, separate windows, the 3D director desk and local models depend on the Tauri desktop environment; for the full experience, launch the desktop app using the steps below.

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

## Capabilities

| Capability | Description |
| --- | --- |
| Project folders | Open a project folder or `project.aicproj` in place. Back up before upgrading. To move a project, close it and copy the entire folder, including the hidden `.aicanvas` directory. |
| [Project packages](site/manual.html#project-upgrade) | Import v4 packages directly. For v1–v3, keep the original and convert a copy with a compatible release first. |
| [Codex for text](site/manual.html#assistant-external) | Chat with local Codex and switch models in the same thread. You can also select Codex for text nodes, the script workbench or the project default text model. Direct chat cannot use canvas tools. |
| [AI cinematic animation](site/manual.html#cinema-workflow) | Open a local example or describe an editable 3D shot in a director node. Compare changes to individual parts and export an MP4 with stereo audio. Use a local Blender installation for optional Cycles rendering. |
| [3D models and camera views](site/manual.html#model-studio) | Import a GLB, save camera angles, and use rendered views as image or video references. Optional cloud modeling is experimental and may incur provider charges. |
| Antigravity assistant | Connect to Antigravity ACP through the local `agy` CLI for text chat or assign it a role on a multi-model team. |
| Multimodal node canvas | Connect text, images, video, audio, animation, Markdown, storyboards, panoramas, director nodes and canvas notes. Select a Markdown node to use the text toolbar, run quick commands or generate a storyboard grid. |
| [Web preview](site/manual.html#web-preview) | Save a static site containing a root `index.html` to your project, or preview a public HTTPS page that allows embedding. Start the preview manually after reopening the project. |
| AI layers in the multi-image editor | Use Nano Banana 3 to separate subjects from the background. Move and reorder layers, hold to compare with the original, then save the composite as a new image. |
| Web image drag and drop on Windows | Drop a supported image from your browser onto an empty part of the main canvas to create an image node. You can also copy and paste it or save it and drag in the file. |
| Group collapse spacing | Double-click a group header to collapse it or its folder to expand it. Content on the same row to the right moves with it, preserving spacing and manual moves. |
| Frame animation editing & export | Import or generate sprite sheets, edit animation frames and playback, and export GIFs, PNG sequences or atlases. |
| AI & workflows | Connect cloud and custom models, ImagineArt, CCC, LibAPI text/image/video/audio models, multiple ComfyUI servers, RunningHub, generic workflow APIs, Dreamina and local ONNX models. |
| Workflow parameters | Local ComfyUI and RunningHub share a parameter popover with declared ratios, resolution, steps and schedulers. Fields show `C#` node IDs and detected prompt roles. The default prompt and references remain in the node composer. For each local ComfyUI workflow, you can choose which parameters to show. Hidden parameters keep their values on each node. |
| Cloud workflow input mentions | After choosing a RunningHub workflow or AI app, type `@` and use the ComfyUI tab to select a targeted input by type, name or original node ID. RefMod role packs remain limited to local ComfyUI. |
| Workflow seeds & download recovery | Choose random or fixed numeric seeds and reuse the last workflow and dimensions for new empty nodes. Retry downloads from output history using the original task; project export handles nested Windows asset paths and reports missing references. |
| Preset workflows & sharing | Reference the original input or the previous step, run advanced steps sequentially or by dependency, and copy, export or import JSON as independent presets. |
| Video parameter retention | Keep the chosen aspect ratio and compatible resolution, frame rate, duration and audio settings when switching video models. Review them against the selected model before generating. |
| Metaso video estimates and media | View official credit estimates and reference prices in CNY for MiniMax H3 and Seedance in video nodes. Seedance 2.0 Mini can upload local images and audio used as standard references through the selected Metaso connection. |
| Shot cinematography and H3 polishing | Add cinematography and asset references to script-generated shot lists. Video nodes choose the H3 format from the duration and references and use the current camera settings at submission. |
| Video replication | On Windows builds with native depth support, download the depth model for the source orientation or use a configured ReShot environment. Review each segment and its prompt before generating it manually. |
| User plugins | Install plugins from local files, the marketplace or GitHub Releases to extend tools, nodes and interfaces. JavaScript runs with restricted capabilities; trusted Python plugins run with your user permissions. |
| Scripts & source writing | Write outlines, episode scripts and source material in the main or separate workbench, with tools that follow the active tab. The plain text source editor supports AI openings, continuation and polishing; review candidates and save explicitly. Source material and episode scripts are saved as TXT files in the project's `manuscripts` folder. |
| [Series asset extraction](site/manual.html#script-asset-extraction) | Save the full script in the series sidebar, select an episode and open its script tab. Use the right panel to extract characters, settings and props from the entire series. Review the results, add selected assets to the library and link them to each episode’s roster. |
| Story relationships | Organize characters, events, foreshadowing and relationships in graph, timeline or list views, with source evidence. Preview AI extraction results before adding them to the graph. |
| Built-in video editing | Arrange multiple tracks and edit clips, transitions, captions, stickers and volume in a separate editor. Supports video export and MCP control. |
| Conversational Agent & collaboration | The assistant and script workbench can select authorized agents and Skills for the task, with multi-model teams and reviewable results. Configure execution, members, models and task permissions through the workbench's Agent collaboration button, within the existing Plan/B/C, project memory and read-only sub-agent boundaries. |
| Assistant windows & recent Skills | Hand off conversation drafts between windows and restore editing if closing fails. Node `/` menus offer the 5 most recent available uploaded or package Skills; selections in the main or separate assistant update the same record. Selecting a Skill adds a reference without starting generation. |
| AI app nodes | Create interactive apps through the Agent or MCP. Apps access only bound canvas assets, run read-only actions and save results. |
| Project asset cloud sync | Connect a shared project through S3-compatible storage, preview and manually sync project media, characters, scenes, props and related data. Cloud-only clearing and deletion keep local assets; global assets and automatic sync are not included. |
| RelayOnAPI groups | Manage separate connections and API keys by group, and choose supported text, image and video models. |
| Characters & creative assets | Manage project and global characters, scenes, props and weapons. Bind voices, actions and multiple same-library weapons to a character; asset packages, copies and project cloud sync preserve weapon links. Scenes and props support multiple reference images and precise individual-image references. |
| [External MCP control](site/manual.html#mcp-inbound) | Off by default. Prefer stdio locally and use plain HTTP only on a trusted network. A client with the token can edit projects and invoke paid models. |
| Local storage | Save projects and media locally, with a separate credential store for API keys. Media nodes distinguish storage timeouts and write failures from interrupted downloads. Storage health separates file usage from app data quota and checks unreferenced ordinary originals in old and new projects before confirmed cleanup. New-project immutable media, imports and ranges with unfinished operations remain protected. |
| Lossless image compression | Compress PNG / JPEG images from an image node. Create a separate copy only when it is smaller, keeping the original image. |
| Series & episodes | Give each episode its own canvas while sharing characters, project memory and assets across the series. AI extracts episode characters and props into a reviewable list; add or bind them to the library explicitly. |
| Asset library & editing | Preview and edit media, prompts, tags, text and Markdown, with batch prompt extraction from images. Select creative assets in bulk, copy them between projects and the global library, transfer asset packages, find usage locations, reconnect missing files and explicitly clean up missing records. Record cleanup cannot be undone and keeps disk files. |
| Multilingual interface | Use Simplified Chinese, English, Japanese or Korean while keeping user content and editing drafts when switching the interface language. |
| 3D director desk | Build scenes, preview shots and produce video with the lightweight director desk, Blender editing and AI shot previs. In **AI staging**, describe the layout and props, preview the 3D blockout and import it into Blender. |
| Appearance customization | Apply appearance presets across pages, canvas, nodes and edges. Create custom themes and import or export presets. |
| Windows glass frame | Choose a frame material independently in Settings → Appearance. Live refraction processes the desktop area near the window edges locally, without saving or uploading it. Choose frosted glass to keep live refraction off. |
| Video batches & usage tracking | Manage video generation batches and export local usage reports for Volcengine Ark image/video nodes. Usage estimates are not official bills. |

Available features depend on the desktop app version. See the [user manual](site/manual.html) for operations and the [module index](doc/文档导航.md) for development and integration documentation (both in Chinese).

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

## Getting Started

### Prerequisites

- Node.js: meet Vite 8 runtime requirements; current LTS recommended
- npm
- Rust stable toolchain
- **Blender editing** supports stable Blender 4.5 / 5.0 / 5.1 / 5.2 / 5.3 on Windows x86_64 or macOS Intel/Apple Silicon. The lightweight director desk does not require Blender.
- Only **AI staging** requires a separate installation of the official [Sculta CLI 0.4.7](https://github.com/wrong-nebula/sculta/releases/tag/v0.4.7). Your text model provider may charge for generation.
- Platform-specific [Tauri system dependencies](https://v2.tauri.app/start/prerequisites/)

Windows builds additionally require Visual Studio Build Tools 2022 with the "Desktop development with C++" workload installed.

### Install dependencies

```bash
npm install
```

### Start the development environment

```bash
# Start the web frontend only, available at http://localhost:1420 by default
npm run dev

# Start the full Tauri desktop app
npm run tauri dev
```

Web mode is suited for UI development; native dialogs, local file tools, separate windows, local models and the 3D director desk require the Tauri desktop environment.

### Check and build

```bash
# TypeScript type checking
npm run typecheck

# ESLint
npm run lint

# Unit tests (Vitest)
npm run test

# lint + type check + tests
npm run check

# Frontend production build
npm run build

# Desktop app build
npm run tauri build
```

## Documentation

- [User manual (Chinese)](site/manual.html)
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
