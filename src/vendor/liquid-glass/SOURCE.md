# Liquid Glass UI

上游为 [bilalgursen/liquid-glass](https://github.com/bilalgursen/liquid-glass/tree/ce60ac1563d41a28db965233eeb793e6608b7774)。2026-12-13 从 [Select](https://liquidglass.onemorethink.dev/r/select.json) 和 [Tabs](https://liquidglass.onemorethink.dev/r/tabs.json) 注册清单取源码，2026-12-14 补充 [Slider](https://liquidglass.onemorethink.dev/r/slider.json) 的 GlassCounter，同日从 [Sweep](https://liquidglass.onemorethink.dev/r/sweep.json) 取主题切换扫光，并从 [Switch](https://liquidglass.onemorethink.dev/r/switch.json) / [Checkbox](https://liquidglass.onemorethink.dev/r/checkbox.json) / [Slider](https://liquidglass.onemorethink.dev/r/slider.json) 引入物理玻璃控件渲染器 `controls/*`（清单内 engine.ts 与 dom-snapshot.ts 的摘要与下表一致，未更换），保留 [MIT 许可](./LICENSE)。下表为清单中原始 content 字段的 UTF-8 SHA-256。

| 文件 | 原始摘要 |
| --- | --- |
| engine.ts | 59740922602553684212aded79fae149e0284843b67629c0f46af0b89c3686d1 |
| dom-snapshot.ts | b3a0eadfa044915a5ce15e12cc755da16353a5ca182a461326e27b3fea2d3dad |
| glass-layer.tsx | 700aff9aeb168bcaa4a7e533ee5843f725902adab9f635f44620eb3ec23167c7 |
| glass-popup.tsx | a3c67faf6c6d0a4e43bb36ddc8f62c7526afa24646bbfb2654e82247eb3988f4 |
| glass-select.tsx（适配到 shared/Select.tsx） | c8980ad251e0508c926aeef0f64af637309c491575e7dfa01da1f5a48f27a81f |
| glass-lens.tsx | 3eea7db919cba35a28b29cf6c2847f2568988e9935b814220dcc0ee84f44d0d9 |
| glass-counter.tsx | 949b4bf5ef509876afdd1f1307c5d5a98baaef9f9036bea65097554cce9bb13e |
| glass-sweep.ts | 5d84860ff26ca212b1881b25d64f478de28dc1c99ea11a44c1f47efc327a2a7d |
| glass-gather.ts | 88124e11e2e1921835b6776e067a4558ddca9c19fc463c455edbe27d42baf5c1 |
| glass-wave-model.ts | fc3783318dd216818719805ee6663a3c7fb0ded32fbbc8614b108ce2ea6d1404 |
| glass-wave-renderer.ts | a9521f8658633bab086b5ea9c594db53d473e763ff88a92a27440afcb7c06974 |
| controls/runtime.ts | 0517c1c8b9eb28d8d0a87bd345e4500f957ed098923a269559b01ca18ed803f1 |
| controls/physics.ts | bff75e98981989b20adf305e28983ed0adccee2223ef97573b109749f16c62f4 |
| controls/draw.ts | 3252e6996a439af0179579173fafc39cddfd588be8d803f188ad64fa4859ee69 |
| controls/tokens.ts | c627c1be17e2ef26489eba8df7559d3acecf9e7da202f7e66b8df76c373a2d84 |
| controls/useGlassCanvas.ts | 7b3a969204b9b573e116cf65b97d612168729e4187f9d43e02d6823742162926 |

## 本地适配

- 参照 [Layout](https://liquidglass.onemorethink.dev/docs/layout) 区分布局和内容层。中性按钮、按钮组和 Select 使用上游默认的 clear 材质，主操作、危险操作和选中态使用 [Button](https://liquidglass.onemorethink.dev/docs/button) 的 tinted 模式，光学参数接近上游默认。画布浮动栏按 GlassCard 的磨砂参数绘制，色调来自面板令牌，画布视口变化时通过 `glass-measure` 重取背景。颜色映射到应用主题令牌，默认尺寸和内边距来自原控件。原生字段和密集表面使用 CSS 适配。
- GlassSelect 的视觉结构由共享 Select 提供。Portal 实现 matchWidth 并兼顾窄按钮的长标签，沿用原表单接口、禁用组和自定义值。GlassLens 支持应用的分段按钮，读取轨道上的选中项与高亮颜色。与上游 Tabs 一致，选中项静止时为平面色块，只在切换、按住或拖动时显示玻璃透镜；滚动页签轨道（contained）静止时也交回 CSS 色块，计数包在选中块内，透镜不再拆出计数水滴。
- 保留 WebGL2 着色器和物理参数。引擎记录缩放的目标，Portal 脱离后仍能清除悬停变换。移除无用赋值，拆开逗号表达式，动态参数在 React 提交后同步。`surfaceColorOf` 跳过低透明度浅色/暗色底罩（alpha < 0.5）并优先读 `data-theme`，避免暗色设置子卡片上的下拉框误判为白底。
- 保留 GlassLayer、GlassPopupAnchor 和 GlassPopupSurface。移除未使用的文字切换、跟随和菜单接口，合并快照排队逻辑到 dom-snapshot。GlassSelectSurface 把锚点与弹层挂到已有 DOM，键盘、滚动、表单提交与位置继续由应用处理。
- 背景采样只用已加载且可读的图像和本地背景，不为跨域图片发第二个请求。例外是 Tauri asset 协议的本地文件：该协议对窗口来源返回 CORS，`dom-snapshot` 的 `setGlassStandIn` 钩子由 shared/LiquidGlass.tsx 注册，以 CORS 模式重新读取同一本地文件，缩到 512px 后缓存最多 32 张，远程图片仍不重发请求。带 `data-glass-cull` 的容器（画布节点与连线层）先量子元素位置再读样式，区域外的节点不读计算样式。内联 SVG 的缓存键包含 pattern 的位置属性，画布点阵随平移更新。没有外部脚本和 UI SDK 依赖。
- 移除上游样式的强制优先级。应用配色、焦点、降级、可见数量和挂载范围由 shared/LiquidGlass.tsx 与 styles/liquid-glass.css 管理。
- GlassCounter 沿用上游数字滚动、模糊、回弹与中途改向算法。显示文本由调用方提供，保留输入精度和读屏语义。仅数值变化期间创建可见数位并复用，编辑草稿、性能模式和减少动态效果时直接显示实值。
- Sweep 四个文件按清单原样引入。明暗切换由 services/appearance/themeSweep.ts 调用 `sweepPage`：仅在液体玻璃开启、允许动效、非性能模式且明暗实际变化时播放，光带从顶部扫下，配色沿用上游按页面明暗选择的默认色板；不支持视图过渡或 WebGL2 时直接切换。
- 物理玻璃控件渲染器 `controls/*` 由 shared/LiquidGlassControls.tsx 挂载到现有 `.ui-switch`、`.ui-checkbox + label`、`.ui-radio + label` 和单滑块 `input[type="range"]`（跳过 `data-native-range`、双滑块和自定义渐变轨道）。`controls/runtime.ts` 调整了 `engine` 导入路径、监听根元素 `style` 变更、经 `surfaceColorOf` + `resolveColor` 自动识别真实底色，并在首帧绘制后写入 `data-glass-control-ready` 以便 CSS 平滑隐藏静态回退；`controls/useGlassCanvas.ts` 改为在 `useLayoutEffect` 同步 `specRef`。
- 弹窗（`[role="dialog"].ui-dialog-surface`）和吐司（`.app-toast, .assets-toast`）按上游 GlassDialog / GlassToast 参数绘制磨砂折射玻璃（60% 着色、10.25px 磨砂、径向弯折与 0.3px 细亮边）；按钮与下拉触发器文字变化由 shared/LiquidGlass.tsx 以覆盖层播放上游 `@keyframes glass-letter` 逐字模糊淡入，不改写 React 文本节点。
