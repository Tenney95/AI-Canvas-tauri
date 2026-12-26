# AI Canvas 官网

线上地址：<https://tenney95.github.io/AI-Canvas-tauri/>

首页、关于页和手册是静态文件，使用仓库内的资源。浏览器试用另行加载 Web 构建，只有试用功能需要生成 `site/app/`。

```text
site/
├── index.html      # 产品首页
├── about.html      # 关于页，样式和动效见 about.css 与 about-silk.js
├── manual.html     # 中文操作说明书（独立 HTML，内嵌样式、脚本与截图）
├── manual.js       # 手册交互脚本源文件，由同步脚本写入 manual.html
├── styles.css      # 首页样式
├── vendor/         # 站点本地依赖
├── script.js       # 滚动进场、平台识别、导航交互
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
└── app/            # Web 构建产物，由 workflow 生成，已 gitignore
```

## 操作说明书

[manual.html](./manual.html) 可直接离线打开，也可在本地服务的 `/manual.html` 访问；通过应用开发服务预览时路径为 `/site/manual.html`。它不依赖 `site/app/` 构建，支持章节搜索、锚点导航、复制示例、图片放大、明暗主题与打印。

[从任务找入口](./manual.html#reading)，例如[全剧资产提取](./manual.html#script-asset-extraction)、[批量生成恢复](./manual.html#image-batch)、[电影动画](./manual.html#cinema-workflow)和[项目包升级](./manual.html#project-upgrade)。手册以 [v0.12.2](./manual.html#updates-0-12-2) 为基础，核对日期为 2026-12-26。[后续源码变化](./manual.html#source-additions)与正式版分开说明。安装包以 [GitHub Releases](https://github.com/Tenney95/AI-Canvas-tauri/releases) 为准。

- 修改正文时保留已有章节 ID，新增小节显式指定 ID。调整标题后也要检查原先自动生成的 `章节-part-序号` 链接，避免旧书签定位到别处。
- 保留 11 张内嵌截图。纯文案调整应逐张比对 Data URL。示例只用占位凭据。单独分发 HTML 时，页面内搜索、图片和示例可离线使用，返回官网和访问外部资料另需对应页面或网络。
- 交互代码维护在 [manual.js](./manual.js)。改动后从仓库根目录运行 `node scripts/sync-site-manual.mjs` 写回手册。核对同步状态用 `node scripts/sync-site-manual.mjs --check`，专项测试用 `npm run test -- tests/scripts/siteManualOffline.test.mjs`。参见[文档导航](../doc/文档导航.md)。

## 浏览器试用是怎么工作的

点击「在浏览器里试用」后，[demo.js](./demo/demo.js) 读取 [canvas.json](./demo/canvas.json)，准备好演示项目后再创建应用 iframe。

1. 脚本打开浏览器本地的 `ai-canvas-native-projects-v2` 数据库，当前结构版本为 4。演示使用固定的项目与画布 ID，只补建缺少的记录。
2. 已存在演示画布时保留用户编辑。脚本只为仍引用原始 SVG 占位图的对应节点更新图片地址。
3. 写入成功后，iframe 使用 `?demoProject=aicanvas-web-demo` 打开演示项目。读取演示数据或写库失败时，改为加载默认应用入口。

浏览器数据与本机桌面项目互相独立。变更应用的 Web 项目库结构时，要同时核对演示建库、写入与旧数据兼容。

### 更换演示图片

将 PNG、JPEG 或 WebP 放到 `site/demo/`，文件名使用英文字母、数字、连字符或下划线。在 `canvas.json` 里把对应节点的 `data.imageUrl` 写成相对于 `site/app/` 的路径，例如 `../demo/scene-gate.png`。查看新模板时可用新的浏览器配置文件，已有演示画布会保留原先的编辑。

## 本地预览

演示需要先构建一次应用（产物不入库）：

```bash
npx vite build --base=./ --outDir site/app --emptyOutDir
```

再起任意静态服务器：

```bash
python3 -m http.server 4321 --directory site
```

然后访问 <http://localhost:4321>。只预览首页与手册时，可直接启动静态服务器。要体验演示画布，请先确认 `site/app/` 已生成。

## 部署

`.github/workflows/pages.yml` 会在 `site/**` 或 `src/**` 变更推送到 `master` 时构建 Web 应用并部署到 GitHub Pages，也可以在 Actions 页面手动触发。

首次部署前需要在仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。

## 维护约定

- 页面文案以 `README.md` 与 `.release-notes.md` 的既有描述为准，不要写入未实现的能力。
- 首页 hero、下载区、四种语言 README 和说明书分别核对版本；说明书同时维护核对日期和后续功能范围。`sync-version` 不会自动同步这些全部位置。
- 应用截图更新后，重新从 `public/screenshot.png` 复制到 `site/assets/`。
- 保持零外部依赖：不要引入 CDN 字体、脚本或分析代码。
