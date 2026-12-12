/**
 * ComposerSidePanel — 右侧属性面板
 *
 * 分区：图层列表（可拖拽换序 / 显隐 / 锁定 / 改名）→ 变换（位置、尺寸、旋转、
 * 翻转、对齐）→ 外观（混合模式、透明度、类型专属属性）→ 调整（图片调色滤镜）
 * → 画布尺寸 → 连线文件。可整体折叠，把工作区还给画面。
 */
import { t as translate, useT } from '../../../../../i18n';
import Select from '../../../../shared/Select';
import { useMemo, useState } from 'react';
import AnimatedButton from '../../../../shared/AnimatedButton';
import { useAppStore } from '../../../../../store/useAppStore';
import { BLEND_MODES, isDefaultAdjustments } from '../../../../../types/composerTypes';
import { NumField, RangeField } from './composerUi';
import type { BaseNodeData } from '../../../../../types';
import type { AlignDir, BlendMode, ImageAdjustments, ImageLayer, Layer, ShapeLayer } from '../../../../../types/composerTypes';
import type { ComposerApi } from './useComposer';
import type { ComposerLayerOptions } from './composerLayerGeneration';

/** 有自然宽高、可按像素设定尺寸的图层 */
const isBoxedLayer = (l: Layer): l is ImageLayer | ShapeLayer =>
  l.type === 'image' || l.type === 'rect' || l.type === 'ellipse';

/** 带描边的图层 */
const isStrokedLayer = (l: Layer): l is Exclude<Layer, ImageLayer> => l.type !== 'image';

interface Props {
  composer: ComposerApi;
  nodeId: string;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  /** 首次打开才播入场动画；折叠过一次后关掉，避免每次展开都要等动画 */
  animateIn: boolean;
  /** 对选中图片图层识别主体 */
  onMatteSubject: () => void;
  /** 正在识别主体的图层 id（用于按钮 loading 态） */
  mattingLayerId: string | null;
  connections: readonly { id: string; name: string }[];
  splittingLayerId: string | null;
  onDecompose: (options: ComposerLayerOptions) => void;
  /** 相对画布对齐选中图层 */
  onAlign: (dir: AlignDir) => void;
  /** 选中图层适配 / 铺满画布 */
  onFitLayer: (mode: 'contain' | 'cover') => void;
}

const FONT_FAMILIES = [
  { value: 'sans-serif', label: '无衬线' },
  { value: 'serif', label: '衬线' },
  { value: 'monospace', label: '等宽' },
  { value: 'PingFang SC, Microsoft YaHei, sans-serif', label: '苹方 / 雅黑' },
  { value: 'Songti SC, SimSun, serif', label: '宋体' },
];

const ALIGN_BUTTONS: { dir: AlignDir; icon: string; tip: string }[] = [
  { dir: 'left', icon: '⇤', tip: '左对齐' },
  { dir: 'hcenter', icon: '⇔', tip: '水平居中' },
  { dir: 'right', icon: '⇥', tip: '右对齐' },
  { dir: 'top', icon: '⤒', tip: '顶对齐' },
  { dir: 'vcenter', icon: '⇕', tip: '垂直居中' },
  { dir: 'bottom', icon: '⤓', tip: '底对齐' },
];

const ADJUST_SLIDERS: { key: keyof ImageAdjustments; label: string; min: number; max: number; step: number }[] = [
  { key: 'brightness', label: '亮度', min: -1, max: 1, step: 0.01 },
  { key: 'contrast', label: '对比度', min: -100, max: 100, step: 1 },
  { key: 'saturation', label: '饱和度', min: -2, max: 2, step: 0.02 },
  { key: 'hue', label: '色相', min: 0, max: 359, step: 1 },
  { key: 'luminance', label: '明度', min: -1, max: 1, step: 0.01 },
  { key: 'blur', label: '模糊', min: 0, max: 40, step: 1 },
];

function LayerDecomposition({
  connections, onDecompose, busy, disabled,
}: Pick<Props, 'connections' | 'onDecompose'> & { busy: boolean; disabled: boolean }) {
  const t = useT();
  const [chosenId, setChosenId] = useState('');
  const [imageSize, setImageSize] = useState<'1K' | '2K'>('1K');
  const [instruction, setInstruction] = useState('');
  const connectionId = connections.find((c) => c.id === chosenId)?.id ?? connections[0]?.id;
  return (
    <details className="composer-split">
      <summary className="crop-aspect-btn">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 3 2 8l10 5 10-5-10-5Zm-10 9 10 5 10-5M2 16l10 5 10-5" />
        </svg>
        {t(busy ? '正在分层…' : 'AI 分层')}
      </summary>
      {!connectionId ? (
        <p className="composer-split-note">{t('请先启用 Google 官方分层编辑模型')}</p>
      ) : (
        <div className="composer-split-options">
          <Select fixedMenu className="min-w-0" value={connectionId} disabled={disabled}
            aria-label={t('Google 连接')} onChange={setChosenId}>
            {connections.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
          <div className="composer-field">
            {t('分层分辨率')}
            <div className="composer-seg">
              {(['1K', '2K'] as const).map((size) => (
                <button type="button" key={size} disabled={disabled} aria-pressed={size === imageSize}
                  className={size === imageSize ? 'active' : ''} onClick={() => setImageSize(size)}>{size}</button>
              ))}
            </div>
          </div>
          <textarea className="ui-textarea" rows={2} aria-label={t('分层说明（选填）')}
            placeholder={t('如：人物、道具、背景')} value={instruction} disabled={disabled}
            onChange={(event) => setInstruction(event.target.value)} />
          <p className="composer-split-note">{t('仅发送当前图片图层，Google 可能收取费用。')}</p>
          <AnimatedButton type="button" className="ui-btn ui-btn--primary ui-btn--sm" disabled={disabled}
            onClick={() => onDecompose({ connectionId, imageSize, instruction: instruction.trim() })}>
            {t(busy ? '正在分层…' : '开始分层')}
          </AnimatedButton>
        </div>
      )}
    </details>
  );
}

export default function ComposerSidePanel({
  composer, nodeId, collapsed, onToggleCollapsed, animateIn, onMatteSubject, mattingLayerId, onAlign, onFitLayer,
  connections, splittingLayerId, onDecompose,
}: Props) {
  const t = useT();
  const {
    layers, selectedId, setSelectedId, selectedLayer, canvas, updateCanvas,
    updateLayer, removeLayer, duplicateLayer, reorderLayer, moveLayerToIndex,
    addImageLayer, addText, flipLayer, resetTransform, setAdjustments, resetAdjustments,
  } = composer;

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);

  /* ── 连线节点内容 ── */
  const nodes = useAppStore((s) => s.nodes);
  const edges = useAppStore((s) => s.edges);
  const connected = useMemo(() => {
    const ids = new Set<string>();
    for (const e of edges) {
      if (e.source === nodeId) ids.add(e.target);
      if (e.target === nodeId) ids.add(e.source);
    }
    return nodes
      .filter((n) => ids.has(n.id))
      .map((n) => {
        const d = n.data as BaseNodeData;
        const img = (d.imageUrl || d.thumbnailUrl) as string | undefined;
        const text = (d.output || d.prompt) as string | undefined;
        return { id: n.id, label: (d.label as string) || '节点', img, text };
      })
      .filter((c) => c.img || c.text);
  }, [nodes, edges, nodeId]);

  const patch = (p: Partial<Layer>, tag?: string) => selectedLayer && updateLayer(selectedLayer.id, p, tag);
  const shapeLayer = selectedLayer && (selectedLayer.type === 'rect' || selectedLayer.type === 'ellipse') ? selectedLayer : null;
  const strokedLayer = selectedLayer && isStrokedLayer(selectedLayer) ? selectedLayer : null;
  const boxedLayer = selectedLayer && isBoxedLayer(selectedLayer) ? selectedLayer : null;

  /** 按显示宽度反推缩放（保留翻转符号） */
  const setBoxSize = (axis: 'w' | 'h', px: number) => {
    if (!boxedLayer || px <= 0) return;
    const natural = axis === 'w' ? boxedLayer.width : boxedLayer.height;
    if (!natural) return;
    const current = axis === 'w' ? boxedLayer.scaleX : boxedLayer.scaleY;
    const next = (px / natural) * (current < 0 ? -1 : 1);
    patch(axis === 'w' ? { scaleX: next } : { scaleY: next });
  };

  const handleDrop = (displayIndex: number) => {
    if (dragIndex === null) return;
    // 列表倒序展示（顶层在上），换算回 layers 数组下标
    const from = layers.length - 1 - dragIndex;
    const to = layers.length - 1 - displayIndex;
    setDragIndex(null);
    moveLayerToIndex(from, to);
  };

  const addConnectedImage = (src: string, label: string) => {
    void addImageLayer(src, label).catch((error) => {
      useAppStore.getState().showToast(
        error instanceof Error ? error.message : translate('图片导入失败'),
        'error',
      );
    });
  };

  const fontStyle = selectedLayer?.type === 'text' ? selectedLayer.fontStyle : '';
  const toggleFontStyle = (flag: 'bold' | 'italic') => {
    const has = fontStyle.includes(flag);
    const parts = new Set(fontStyle.split(' ').filter(Boolean));
    if (has) parts.delete(flag); else parts.add(flag);
    patch({ fontStyle: parts.size ? Array.from(parts).join(' ') : 'normal' } as Partial<Layer>);
  };

  return (
    <>
      {collapsed && (
        <button type="button" className="composer-side-expand" data-tooltip={t('展开属性面板')} aria-label={t('展开属性面板')} onClick={onToggleCollapsed}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
      )}

      {/* 折叠时只隐藏不卸载：保住滚动位置，也不会每次展开都重播入场动画 */}
      <div className={`composer-side${collapsed ? ' collapsed' : ''}${animateIn ? '' : ' no-enter'}`}>
      <div className="composer-side-head">
        <span className="composer-side-heading">{t('属性')}</span>
        <button type="button" className="composer-icon-btn" data-tooltip={t('收起面板')} aria-label={t('收起面板')} onClick={onToggleCollapsed}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="14" height="14">
            <path d="M9 18l6-6-6-6" />
          </svg>
        </button>
      </div>

      {/* 图层列表（顶层在上，可拖拽换序） */}
      <div className="composer-side-section">
        <div className="composer-side-title">{t('图层')}</div>
        <div className="composer-layer-list">
          {layers.length === 0 && <div className="composer-menu-empty">{t('还没有图层')}</div>}
          {layers.slice().reverse().map((l, i) => (
            <div
              key={l.id}
              draggable
              onDragStart={() => setDragIndex(i)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => handleDrop(i)}
              onDragEnd={() => setDragIndex(null)}
              className={`composer-layer-item${l.id === selectedId ? ' active' : ''}${dragIndex === i ? ' dragging' : ''}`}
              onClick={() => setSelectedId(l.id)}
              onDoubleClick={() => setRenamingId(l.id)}
            >
              <button
                type="button"
                className="composer-icon-btn"
                data-tooltip={t(l.visible ? '隐藏' : '显示')}
                onClick={(e) => { e.stopPropagation(); updateLayer(l.id, { visible: !l.visible }); }}
              >
                {l.visible ? '👁' : '🚫'}
              </button>
              {l.type === 'image' && <img className="composer-layer-thumb" src={l.src} alt="" />}
              {renamingId === l.id ? (
                <input
                  className="composer-layer-rename"
                  autoFocus
                  defaultValue={l.name}
                  onClick={(e) => e.stopPropagation()}
                  onBlur={(e) => { updateLayer(l.id, { name: e.target.value.trim() || l.name }); setRenamingId(null); }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    else if (e.key === 'Escape') setRenamingId(null);
                  }}
                />
              ) : (
                <span className="composer-layer-name">{l.name}</span>
              )}
              <button
                type="button"
                className={`composer-icon-btn${l.locked ? ' on' : ''}`}
                data-tooltip={t(l.locked ? '解锁' : '锁定')}
                onClick={(e) => { e.stopPropagation(); updateLayer(l.id, { locked: !l.locked }); }}
              >
                {l.locked ? '🔒' : '🔓'}
              </button>
              <button type="button" className="composer-icon-btn danger" data-tooltip={t('删除')} onClick={(e) => { e.stopPropagation(); removeLayer(l.id); }}>✕</button>
            </div>
          ))}
        </div>
      </div>

      {selectedLayer && (
        <>
          {selectedLayer.type === 'image' && (
            <div className="composer-side-section">
              <AnimatedButton
                className="crop-aspect-btn composer-matte-btn"
                disabled={mattingLayerId === selectedLayer.id || splittingLayerId === selectedLayer.id}
                onClick={onMatteSubject}
              >
                {t(mattingLayerId === selectedLayer.id ? '识别主体中…' : '识别主体（抠图）')}
              </AnimatedButton>
              <LayerDecomposition key={selectedLayer.id} connections={connections} onDecompose={onDecompose}
                busy={splittingLayerId === selectedLayer.id}
                disabled={!!splittingLayerId || mattingLayerId === selectedLayer.id || selectedLayer.locked || !selectedLayer.visible} />
            </div>
          )}

          {/* 变换 */}
          <div className="composer-side-section">
            <div className="composer-side-title">{t('变换')}</div>
            <div className="composer-num-grid">
              <NumField label="X" value={selectedLayer.x} onCommit={(v) => patch({ x: v })} />
              <NumField label="Y" value={selectedLayer.y} onCommit={(v) => patch({ y: v })} />
              {boxedLayer && (
                <>
                  <NumField label={t('宽')} value={boxedLayer.width * Math.abs(boxedLayer.scaleX)} min={1} onCommit={(v) => setBoxSize('w', v)} />
                  <NumField label={t('高')} value={boxedLayer.height * Math.abs(boxedLayer.scaleY)} min={1} onCommit={(v) => setBoxSize('h', v)} />
                </>
              )}
              <NumField label={t('旋转')} value={selectedLayer.rotation} min={-360} max={360} onCommit={(v) => patch({ rotation: v })} />
            </div>

            <div className="composer-field">
              <span>{t('翻转')}</span>
              <div className="composer-seg">
                <button type="button" data-tooltip={t('水平翻转')} onClick={() => flipLayer(selectedLayer.id, 'x')}>⇋</button>
                <button type="button" data-tooltip={t('垂直翻转')} onClick={() => flipLayer(selectedLayer.id, 'y')}>⇵</button>
                <button type="button" data-tooltip={t('重置旋转与缩放')} onClick={() => resetTransform(selectedLayer.id)}>↺</button>
              </div>
            </div>

            <div className="composer-field">
              <span>{t('对齐')}</span>
              <div className="composer-seg wrap">
                {ALIGN_BUTTONS.map((b) => (
                  <button key={b.dir} type="button" data-tooltip={t(b.tip)} onClick={() => onAlign(b.dir)}>{b.icon}</button>
                ))}
              </div>
            </div>

            <div className="composer-side-actions">
              <AnimatedButton className="crop-aspect-btn" data-tooltip={t('等比放入画布')} onClick={() => onFitLayer('contain')}>{t('适配画布')}</AnimatedButton>
              <AnimatedButton className="crop-aspect-btn" data-tooltip={t('等比铺满画布')} onClick={() => onFitLayer('cover')}>{t('铺满画布')}</AnimatedButton>
            </div>
          </div>

          {/* 外观 */}
          <div className="composer-side-section">
            <div className="composer-side-title">{t('外观')}</div>

            <RangeField
              label={t('透明度')}
              value={selectedLayer.opacity}
              min={0}
              max={1}
              step={0.01}
              display={`${Math.round(selectedLayer.opacity * 100)}%`}
              onChange={(v) => patch({ opacity: v }, `opacity:${selectedLayer.id}`)}
            />

            <label className="composer-field">
              <span>{t('混合')}</span>
              <Select fixedMenu
                className="min-w-0"
                value={selectedLayer.blendMode}
                onChange={(selectedOptionValue) => patch({ blendMode: selectedOptionValue as BlendMode })}
              >
                {BLEND_MODES.map((m) => <option key={m.value} value={m.value}>{t(m.label)}</option>)}
              </Select>
            </label>

            {selectedLayer.type === 'text' && (
              <>
                <label className="composer-field">
                  <span>{t('字体')}</span>
                  <Select fixedMenu className="min-w-0" value={selectedLayer.fontFamily} onChange={(selectedOptionValue) => patch({ fontFamily: selectedOptionValue } as Partial<Layer>)}>
                    {FONT_FAMILIES.map((f) => <option key={f.value} value={f.value}>{t(f.label)}</option>)}
                  </Select>
                </label>
                <div className="composer-num-grid">
                  <NumField label={t('字号')} value={selectedLayer.fontSize} min={8} max={600} onCommit={(v) => patch({ fontSize: v } as Partial<Layer>)} />
                  <NumField label={t('行高')} value={selectedLayer.lineHeight} min={0.5} max={4} step={0.05} onCommit={(v) => patch({ lineHeight: v } as Partial<Layer>)} />
                  <NumField label={t('字距')} value={selectedLayer.letterSpacing} min={-20} max={100} onCommit={(v) => patch({ letterSpacing: v } as Partial<Layer>)} />
                  <NumField label={t('框宽')} value={selectedLayer.width} min={20} onCommit={(v) => patch({ width: v } as Partial<Layer>)} />
                </div>
                <label className="composer-field">
                  <span>{t('颜色')}</span>
                  <input type="color" value={selectedLayer.fill} onChange={(e) => patch({ fill: e.target.value } as Partial<Layer>, `fill:${selectedLayer.id}`)} />
                </label>
                <div className="composer-field">
                  <span>{t('样式')}</span>
                  <div className="composer-seg">
                    <button type="button" className={fontStyle.includes('bold') ? 'active' : ''} onClick={() => toggleFontStyle('bold')}><b>B</b></button>
                    <button type="button" className={fontStyle.includes('italic') ? 'active' : ''} onClick={() => toggleFontStyle('italic')}><i>I</i></button>
                    <button type="button" className={selectedLayer.shadow ? 'active' : ''} data-tooltip={t('投影')} onClick={() => patch({ shadow: !selectedLayer.shadow } as Partial<Layer>)}>◍</button>
                  </div>
                </div>
                <div className="composer-field">
                  <span>{t('对齐')}</span>
                  <div className="composer-seg">
                    {(['left', 'center', 'right'] as const).map((a) => (
                      <button key={a} type="button" className={selectedLayer.align === a ? 'active' : ''} onClick={() => patch({ align: a } as Partial<Layer>)}>
                        {t(a === 'left' ? '左' : a === 'center' ? '中' : '右')}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}

            {shapeLayer && (
              <label className="composer-field">
                <span>{t('填充')}</span>
                <input
                  type="color"
                  value={shapeLayer.fill}
                  onChange={(e) => patch({ fill: e.target.value } as Partial<Layer>, `fill:${shapeLayer.id}`)}
                />
              </label>
            )}

            {strokedLayer && (
              <>
                <label className="composer-field">
                  <span>{t('描边色')}</span>
                  <input
                    type="color"
                    value={strokedLayer.stroke}
                    onChange={(e) => patch({ stroke: e.target.value } as Partial<Layer>, `stroke:${strokedLayer.id}`)}
                  />
                </label>
                <RangeField
                  label={t('描边宽')}
                  value={strokedLayer.strokeWidth}
                  min={0}
                  max={80}
                  onChange={(v) => patch({ strokeWidth: v } as Partial<Layer>, `strokeWidth:${strokedLayer.id}`)}
                />
              </>
            )}

            {selectedLayer.type === 'rect' && (
              <RangeField
                label={t('圆角')}
                value={selectedLayer.cornerRadius}
                min={0}
                max={400}
                onChange={(v) => patch({ cornerRadius: v } as Partial<Layer>, `radius:${selectedLayer.id}`)}
              />
            )}

            <div className="composer-field">
              <span>{t('层级')}</span>
              <div className="composer-seg">
                <button type="button" onClick={() => reorderLayer(selectedLayer.id, 'bottom')} data-tooltip={t('置底')}>⤓</button>
                <button type="button" onClick={() => reorderLayer(selectedLayer.id, 'down')} data-tooltip={t('下移 (⌘[)')}>▽</button>
                <button type="button" onClick={() => reorderLayer(selectedLayer.id, 'up')} data-tooltip={t('上移 (⌘])')}>△</button>
                <button type="button" onClick={() => reorderLayer(selectedLayer.id, 'top')} data-tooltip={t('置顶')}>⤒</button>
              </div>
            </div>

            <div className="composer-side-actions">
              <AnimatedButton className="crop-aspect-btn" data-tooltip={t('复制图层 (⌘D)')} onClick={() => duplicateLayer(selectedLayer.id)}>{t('复制')}</AnimatedButton>
              <AnimatedButton className="crop-aspect-btn danger" data-tooltip={t('删除图层 (Delete)')} onClick={() => removeLayer(selectedLayer.id)}>{t('删除')}</AnimatedButton>
            </div>
          </div>

          {/* 调整 — 图片调色 */}
          {selectedLayer.type === 'image' && (
            <div className="composer-side-section">
              <div className="composer-side-title">
                {t('调整')}
                {!isDefaultAdjustments(selectedLayer.adjustments) && (
                  <button type="button" className="composer-title-action" onClick={() => resetAdjustments(selectedLayer.id)}>{t('复位')}</button>
                )}
              </div>

              {ADJUST_SLIDERS.map((s) => (
                <RangeField
                  key={s.key}
                  label={t(s.label)}
                  value={selectedLayer.adjustments[s.key] as number}
                  min={s.min}
                  max={s.max}
                  step={s.step}
                  onChange={(v) => setAdjustments(selectedLayer.id, { [s.key]: v } as Partial<ImageAdjustments>, `adj:${s.key}:${selectedLayer.id}`)}
                />
              ))}

              <div className="composer-field">
                <span>{t('效果')}</span>
                <div className="composer-seg">
                  <button type="button" className={selectedLayer.adjustments.grayscale ? 'active' : ''} onClick={() => setAdjustments(selectedLayer.id, { grayscale: !selectedLayer.adjustments.grayscale })}>{t('黑白')}</button>
                  <button type="button" className={selectedLayer.adjustments.sepia ? 'active' : ''} onClick={() => setAdjustments(selectedLayer.id, { sepia: !selectedLayer.adjustments.sepia })}>{t('怀旧')}</button>
                  <button type="button" className={selectedLayer.adjustments.invert ? 'active' : ''} onClick={() => setAdjustments(selectedLayer.id, { invert: !selectedLayer.adjustments.invert })}>{t('反相')}</button>
                </div>
              </div>

            </div>
          )}
        </>
      )}

      {/* 画布尺寸 */}
      <div className="composer-side-section">
        <div className="composer-side-title">{t('画布')}</div>
        <div className="composer-num-grid">
          <NumField label={t('宽')} value={canvas.width} min={16} max={8192} onCommit={(v) => updateCanvas({ width: Math.round(v) })} />
          <NumField label={t('高')} value={canvas.height} min={16} max={8192} onCommit={(v) => updateCanvas({ height: Math.round(v) })} />
        </div>
      </div>

      {/* 连线节点内容 — 点击加入图层 */}
      <div className="composer-side-section composer-files">
        <div className="composer-side-title">{t('连线文件')}</div>
        {connected.length === 0 && <div className="composer-menu-empty">{t('没有连线的节点')}</div>}
        <div className="composer-file-grid">
          {connected.map((c) => (
            <button
              key={c.id}
              type="button"
              className="composer-file-card"
              data-tooltip={t('{name}（点击加入图层）', { name: c.label })}
              onClick={() => (c.img ? addConnectedImage(c.img, c.label) : c.text && addText(c.text, c.label))}
            >
              {c.img ? (
                <img src={c.img} alt={c.label} />
              ) : (
                <span className="composer-file-text">{c.text}</span>
              )}
              <span className="composer-file-label">{c.label}</span>
            </button>
          ))}
        </div>
      </div>
      </div>
    </>
  );
}
