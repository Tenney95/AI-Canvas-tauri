# AI Canvas 官网

AI Canvas 是一款本地优先的多模态创作工具。[官网](https://tenney95.github.io/AI-Canvas-tauri/)展示如何在同一个项目里整理剧本和角色参考图、制作分镜、预演镜头并剪辑成片。访客可以[试用画布](https://tenney95.github.io/AI-Canvas-tauri/#shotWrap)、[查阅手册](https://tenney95.github.io/AI-Canvas-tauri/manual.html)或[下载桌面版](https://github.com/Tenney95/AI-Canvas-tauri/releases/latest)。

## 站点结构

首页、关于页和手册使用仓库内的静态资源。只有浏览器试用需要构建 `site/app/`。

```text
site/
├── index.html      # 产品首页
├── about.html      # 关于页，样式和动效见 about.css 与 about-silk.js
├── manual.html     # 中文操作说明书（独立 HTML，内嵌样式、脚本与截图）
├── manual.js       # 手册交互脚本源文件，由同步脚本写入 manual.html
├── styles.css      # 首页样式
├── vendor/         # 站点本地依赖，含 Three.js
├── script.js       # 导航、平台识别、版本与下载入口
├── motion.js       # 滚动动效，按需加载 scene.js 与 tunnel.js
├── scene.js        # 首页三维场景，含 mascot.js、astronaut.js 与 reel.js
├── tunnel.js       # 隧道场景和影片同步
├── .nojekyll       # 跳过 GitHub Pages 的 Jekyll 处理
├── assets/
│   ├── icon.svg        # 复制自 public/icons.svg
│   ├── favicon.svg     # 复制自 public/favicon.svg
│   ├── screenshot.png  # 产品截图
│   └── …               # 首页、关于页所用图片和视频
├── demo/
│   ├── demo.js               # 准备浏览器演示项目并加载应用
│   ├── canvas.json           # 演示画布的 nodes / edges
│   ├── make-placeholders.mjs # 生成占位素材
│   ├── *.png                 # 演示画布使用的图片
│   └── *.svg                 # 早期占位素材
└── app/            # 试用版 Web 构建产物，不入库
```

[首页](./index.html) 通过 import map 加载本地 Three.js。[动效脚本](./motion.js) 响应系统的减少动态效果偏好，三维场景加载或渲染失败时使用简化动效。

## 操作说明书

[manual.html](./manual.html) 可直接离线打开，支持章节搜索、锚点导航、复制示例、图片放大、明暗主题与打印。用下方静态服务预览时访问 `/manual.html`，用应用开发服务时访问 `/site/manual.html`。

从[任务导航](./manual.html#reading)进入[全剧资产提取](./manual.html#script-asset-extraction)、[批量生成恢复](./manual.html#image-batch)、[电影动画](./manual.html#cinema-workflow)和[项目包升级](./manual.html#project-upgrade)。手册的适用版本与核对日期见[版本范围](./manual.html#about)，[正式版之后的源码变更](./manual.html#source-additions)单独列出。

- 修改正文时保留已有章节 ID，新增小节显式指定 ID。调整标题后也要检查原先自动生成的 `章节-part-序号` 链接，避免旧书签定位到别处。
- 保留 11 张内嵌截图。纯文案调整应逐张比对 Data URL。示例只用占位凭据。单独分发 HTML 时，页面内搜索、图片和示例可离线使用，返回官网和访问外部资料另需对应页面或网络。
- 交互代码维护在 [manual.js](./manual.js)。改动后从仓库根目录运行 `node scripts/sync-site-manual.mjs` 写回手册。核对同步状态用 `node scripts/sync-site-manual.mjs --check`，专项测试用 `npm run test -- tests/scripts/siteManualOffline.test.mjs`。参见[文档导航](../doc/文档导航.md)。

## 浏览器试用是怎么工作的

首页顶部的「在线试用」跳到截图区。点击截图上的「在浏览器里试用」加载应用，可编辑节点、连线和画布笔记。访问本机文件、保存凭据和使用 3D 导演台需要桌面版。生成内容需在桌面版配置模型或工作流。「返回截图」会卸载演示窗口，已保存的编辑留在当前浏览器。

1. [demo.js](./demo/demo.js) 读取 [canvas.json](./demo/canvas.json)，打开浏览器本地的 IndexedDB 数据库 `ai-canvas-native-projects-v2`（结构版本 4）。演示使用固定的项目与画布 ID，只补建缺少的记录。
2. 已存在演示画布时保留用户编辑。脚本只为仍引用原始 SVG 占位图的对应节点更新图片地址。
3. 写入成功后，iframe 使用 `?demoProject=aicanvas-web-demo` 打开演示项目。读取演示数据或写库失败时，改为加载默认应用入口。

浏览器数据与本机桌面项目互相独立。变更 [Web 项目库结构](../src/services/indexedDb/nativeProject/projectRepository.ts)时，同步核对演示建库、写入与旧数据兼容。

### 更换演示图片

将 PNG、JPEG 或 WebP 放到 `site/demo/`，文件名使用英文字母、数字、连字符或下划线。在 `canvas.json` 里把对应节点的 `data.imageUrl` 写成相对于 `site/app/` 的路径，例如 `../demo/scene-gate.png`。查看新模板时可用新的浏览器配置文件，已有演示画布会保留原先的编辑。

## 本地预览

以下命令都从仓库根目录执行。只预览首页、关于页和手册可跳过构建。要试用画布，先安装项目依赖，再构建 Web 应用。构建会清空并重建 `site/app/`。

```bash
npx vite build --base=./ --outDir site/app --emptyOutDir
```

启动静态服务器后访问 <http://localhost:4321>。

```bash
python3 -m http.server 4321 --directory site
```

## 部署

首次部署前需要在仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。

[Pages 工作流](../.github/workflows/pages.yml)在推送到 `master` 的改动涉及 `site/**`、`src/**`、根目录的 `index.html`、`package-lock.json`、`vite.config.ts` 或工作流自身时触发，也可从 Actions 手动启动。工作流使用 Node.js 22 和 `npm ci` 安装依赖，构建 `site/app/` 后部署整个 `site/` 目录。

## 下载与版本

[导航脚本](./script.js)按平台设置下载入口。Windows x64 和 macOS Apple Silicon 指向[最新正式版](https://github.com/Tenney95/AI-Canvas-tauri/releases/latest)。旧款 Windows 处理器可选 Legacy。Intel Mac 和 Linux 用户可查阅[历史发布](https://github.com/Tenney95/AI-Canvas-tauri/releases)，移动端跳到页面下载区。

首屏和下载区的 `[data-version]` 由 GitHub Releases API 返回的稳定版标签填充。离线或遇到限流时保留 HTML 中的入口，无需手填版本号。

## 维护约定

- 官网与四种语言的项目 README 重点介绍从剧本到成片的常用流程。单版变化写入[发布说明](../.release-notes.md)，功能边界对照[模块文档](../doc/文档导航.md)和源码核实。
- 发版时对照 [package.json](../package.json) 核对四种语言的版本徽章。[同步脚本](../scripts/sync-version.js)在 README 中只更新[中文](../README.md)徽章，[英文](../README.en.md)、[日文](../README.ja.md)和[韩文](../README.ko.md)需另行同步。
- 应用截图更新后，重新从 `public/screenshot.png` 复制到 `site/assets/`。
- 字体、脚本和媒体使用站内资源，不引入 CDN 或分析代码。
