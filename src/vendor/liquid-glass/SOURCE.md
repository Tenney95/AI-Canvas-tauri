# Liquid Glass UI

上游为 [bilalgursen/liquid-glass](https://github.com/bilalgursen/liquid-glass/tree/ce60ac1563d41a28db965233eeb793e6608b7774)。2026-12-13 从 [Select](https://liquidglass.onemorethink.dev/r/select.json) 和 [Tabs](https://liquidglass.onemorethink.dev/r/tabs.json) 注册清单取源码，2026-12-14 补充 [Slider](https://liquidglass.onemorethink.dev/r/slider.json) 的 GlassCounter，保留 [MIT 许可](./LICENSE)。下表为清单中原始 content 字段的 UTF-8 SHA-256。

| 文件 | 原始摘要 |
| --- | --- |
| engine.ts | 59740922602553684212aded79fae149e0284843b67629c0f46af0b89c3686d1 |
| dom-snapshot.ts | b3a0eadfa044915a5ce15e12cc755da16353a5ca182a461326e27b3fea2d3dad |
| glass-layer.tsx | 700aff9aeb168bcaa4a7e533ee5843f725902adab9f635f44620eb3ec23167c7 |
| glass-popup.tsx | a3c67faf6c6d0a4e43bb36ddc8f62c7526afa24646bbfb2654e82247eb3988f4 |
| glass-select.tsx（适配到 shared/Select.tsx） | c8980ad251e0508c926aeef0f64af637309c491575e7dfa01da1f5a48f27a81f |
| glass-lens.tsx | 3eea7db919cba35a28b29cf6c2847f2568988e9935b814220dcc0ee84f44d0d9 |
| glass-counter.tsx | 949b4bf5ef509876afdd1f1307c5d5a98baaef9f9036bea65097554cce9bb13e |

## 本地适配

- 参照 [Layout](https://liquidglass.onemorethink.dev/docs/layout) 区分布局和内容层。普通操作使用 [Button](https://liquidglass.onemorethink.dev/docs/button) 的 tinted 模式，嵌套层从触发器直接采样颜色，取消大范围镜面采样和常驻投影。颜色映射到应用主题令牌，默认尺寸和内边距来自原控件。原生字段、选择控件和密集表面使用 CSS 适配。
- GlassSelect 的视觉结构由共享 Select 提供。Portal 实现 matchWidth 并兼顾窄按钮的长标签，沿用原表单接口、禁用组和自定义值。GlassLens 支持应用的分段按钮，读取轨道上的选中项与高亮颜色。
- 保留 WebGL2 着色器和物理参数。引擎记录缩放的目标，Portal 脱离后仍能清除悬停变换。移除无用赋值，拆开逗号表达式，动态参数在 React 提交后同步。
- 保留 GlassLayer、GlassPopupAnchor 和 GlassPopupSurface。移除未使用的文字切换、跟随和菜单接口，合并快照排队逻辑到 dom-snapshot。GlassSelectSurface 把锚点与弹层挂到已有 DOM，键盘、滚动、表单提交与位置继续由应用处理。
- 背景采样只用已加载且可读的图像和本地背景，不为跨域图片发第二个请求。没有外部脚本和 UI SDK 依赖。
- 移除上游样式的强制优先级。应用配色、焦点、降级、可见数量和挂载范围由 shared/LiquidGlass.tsx 与 styles/liquid-glass.css 管理。
- GlassCounter 沿用上游数字滚动、模糊、回弹与中途改向算法。显示文本由调用方提供，保留输入精度和读屏语义。仅数值变化期间创建可见数位并复用，编辑草稿、性能模式和减少动态效果时直接显示实值。
