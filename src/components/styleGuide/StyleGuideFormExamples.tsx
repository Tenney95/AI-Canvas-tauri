import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import Select from '../shared/Select';
import NumberStepper from '../shared/NumberStepper';
import GlassCounter from '../shared/GlassCounter';
import Tabs from '../shared/Tabs';

const CONTROL_SIZES = [
  { size: 'sm', label: '紧凑', height: 26, input: 'ui-input--sm', button: 'ui-btn--sm' },
  { size: 'md', label: '常规', height: 32, input: '', button: '' },
  { size: 'lg', label: '大号', height: 40, input: 'ui-input--lg', button: 'ui-btn--lg' },
] as const;

export function ControlComparisonDemo() {
  const [state, setState] = useState('默认');
  const [narrow, setNarrow] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [category, setCategory] = useState('all');
  const [count, setCount] = useState(12);
  const disabled = state === '禁用';
  const invalid = state === '输入错误';
  const options = [
    { value: 'all', label: state === '长名称' ? '全部项目与近期使用的图片、视频和音频资源' : '全部类型' },
    { value: 'image', label: '图片' },
    { value: 'video', label: '视频' },
  ];

  return (
    <div className="ui-stack">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="ui-segmented" role="group" aria-label="控件状态">
          {['默认', '输入错误', '长名称', '禁用'].map(item => (
            <button key={item} type="button" className={`ui-segmented__item ${state === item ? 'is-active' : ''}`}
              aria-pressed={state === item} onClick={() => { setState(item); if (item === '长名称') setCategory('all'); }}>
              {item}
            </button>
          ))}
        </div>
        <button className="ui-btn ui-btn--secondary ui-btn--sm" type="button" aria-pressed={narrow}
          onClick={() => setNarrow(!narrow)}>{narrow ? '恢复宽度' : '窄容器'}</button>
      </div>
      <div className={`ui-stack ${narrow ? 'max-w-xs' : ''}`}>
        {CONTROL_SIZES.map(({ size, label, height, input, button }) => (
          <div key={size} role="group" aria-label={label} className="flex flex-wrap items-center gap-2">
            <span className="w-[68px] shrink-0 text-xs tabular-nums text-canvas-text-secondary">{label} · {height} px</span>
            <div className="ui-input-group min-w-0 flex-[1_1_132px]">
              <span className="ui-input-affix ui-input-affix--leading" aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" />
                </svg>
              </span>
              <input className={`ui-input ${input}`} placeholder="搜索项目" aria-label={`${label}搜索项目`}
                value={keyword} onChange={event => setKeyword(event.target.value)} disabled={disabled}
                aria-invalid={invalid} aria-describedby={invalid ? 'sg-comparison-error' : undefined} />
            </div>
            <Select size={size} className="min-w-0 flex-[1_1_120px]" aria-label={`${label}类型`}
              value={category} onChange={setCategory} options={options} disabled={disabled} />
            <div className="w-24 shrink-0">
              <NumberStepper size={size} min={1} max={99} value={count} onChange={setCount}
                className="w-full" aria-label={`${label}数量`} disabled={disabled} />
            </div>
            <button type="button" disabled={disabled} className={`ui-btn ui-btn--primary min-w-[72px] ${button}`}
              onClick={() => { setKeyword(''); setCategory('all'); setCount(12); setState('默认'); }}>重置</button>
          </div>
        ))}
      </div>
      {invalid && <p id="sg-comparison-error" className="ui-error">错误示例 · 搜索词格式有误，悬停或聚焦时仍保留错误描边。</p>}
      <p className="ui-hint">三行共用输入值。按 Tab 比较键盘焦点，按 Esc 收起下拉菜单。</p>
    </div>
  );
}

const MOTION_SAMPLES = [
  ['按下反馈', '100 ms', 'duration-[var(--dur-instant)]', 'ease-[var(--ease-out-strong)]'],
  ['颜色过渡', '135 ms', 'duration-[var(--dur-fast)]', 'ease-[var(--ease-out-expo)]'],
  ['菜单与浮层', '180 ms', 'duration-[var(--dur-normal)]', 'ease-[var(--ease-spring)]'],
  ['松开回弹', '260 ms', 'duration-[var(--dur-slow)]', 'ease-[var(--ease-spring)]'],
] as const;

const MOTION_STOPS = [
  { value: 'start', label: '起点' },
  { value: 'middle', label: '中段' },
  { value: 'end', label: '终点' },
] as const;

export function MotionComparisonDemo() {
  const [stop, setStop] = useState<typeof MOTION_STOPS[number]['value']>('start');
  const [controlCurves, setControlCurves] = useState(true);
  // 两端留出回弹空间，连续点击时由原过渡的当前位置接续。
  const position = stop === 'end' ? 'scale-x-[0.92]' : stop === 'middle' ? 'scale-x-[0.52]' : 'scale-x-[0.12]';
  return (
    <div className="ui-stack">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs items={MOTION_STOPS} size="sm" value={stop} onChange={setStop} aria-label="动效对比位置" />
        <button type="button" role="switch" aria-checked={controlCurves}
          className="inline-flex items-center gap-2 rounded-md text-xs focus-visible:ring-2 focus-visible:ring-brand"
          onClick={() => setControlCurves((current) => !current)}>
          <span className={controlCurves ? 'ui-switch is-on' : 'ui-switch'} aria-hidden="true" />
          使用控件曲线
        </button>
      </div>
      {MOTION_SAMPLES.map(([label, duration, speed, curve]) => (
        <div key={label} className="flex items-center gap-3 text-xs">
          <span className="w-16 shrink-0">{label}</span>
          <div className="flex-1 overflow-hidden rounded-full bg-canvas-hover" aria-hidden="true">
            <div className={`h-1.5 origin-left rounded-full bg-brand transition-transform motion-reduce:transition-none [[data-appearance-motion=reduced]_&]:transition-none ${speed} ${controlCurves ? curve : 'ease-[var(--ease-out-expo)]'} ${position}`} />
          </div>
          <span className="w-14 text-right tabular-nums text-canvas-text-secondary">{duration}</span>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm"
          onClick={() => setStop(stop === 'end' ? 'start' : 'end')}>
          播放对比
        </button>
        <span className="ui-hint">可在移动中切换位置。关闭控件曲线后，四行共用同一条缓出曲线。</span>
      </div>
      <p className="ui-hint">标注为常规时长。开启减少动态效果后直接切换。</p>
    </div>
  );
}

/** 数字微调步进输入框展示：包含实时试验台、尺寸与状态矩阵、单位与联动场景 */
export function NumberStepperDemo() {
  const [val, setVal] = useState(40);
  const [scrubbing, setScrubbing] = useState(false);
  const [opacity, setOpacity] = useState(85);
  const [angle, setAngle] = useState(90);
  const [duration, setDuration] = useState(350);
  const [scale, setScale] = useState(1.2);
  const [draftValue, setDraftValue] = useState(-1.5);

  const clampedSize = Math.max(28, Math.min(val, 96));
  const dynamicRadius = Math.min(val / 3, 20);

  return (
    <div className="ui-stack">
      {/* 实时交互试验台 */}
      <div className="rounded-lg border border-canvas-border bg-canvas-surface p-3">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-canvas-border pb-2.5">
          <div className="text-xs font-semibold text-canvas-text">实时交互试验台</div>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-canvas-text-muted">
            <span>快捷操作：</span>
            <kbd className="ui-kbd">↑ / ↓ (±1)</kbd>
            <kbd className="ui-kbd">Shift + ↑ / ↓ (±10)</kbd>
            <kbd className="ui-kbd">左右拖拽</kbd>
            <kbd className="ui-kbd">滚轮微调</kbd>
          </div>
        </div>

        {/* 视口预览节点 */}
        <div className="mb-3 flex flex-col items-center justify-center rounded-lg border border-dashed border-canvas-border bg-canvas-card/80 p-5">
          <div
            className="flex items-center justify-center bg-gradient-to-tr from-brand to-indigo-500 font-mono text-xs font-bold text-white shadow-md"
            style={{ width: clampedSize, height: clampedSize, borderRadius: dynamicRadius }}
          >
            <GlassCounter value={val} />
          </div>
          <span className="mt-2.5 font-mono text-[11px] text-canvas-text-muted">
            实时尺寸渲染: <strong className="text-canvas-text">{val} × {val} px</strong>
          </span>
        </div>

        {/* 主控 Stepper */}
        <div className="flex flex-col items-center gap-2">
          <NumberStepper
            value={val}
            onChange={setVal}
            min={4}
            max={180}
            step={1}
            unit="px"
            size="lg"
            onScrubStateChange={setScrubbing}
            aria-label="试验台尺寸控制"
          />
          <div className="flex flex-wrap items-center justify-center gap-2 text-[11px] text-canvas-text-muted">
            <span className={`inline-block h-1.5 w-1.5 rounded-full ${scrubbing ? 'bg-brand animate-pulse' : 'bg-canvas-text-muted'}`} />
            <span>{scrubbing ? '左右滑动微调中… (按住 Shift 加速)' : '直接点击数字编辑，或左右拖拽、滚轮、上下按键调节'}</span>
            <button
              type="button"
              onClick={() => setVal(40)}
              className="ui-btn ui-btn--link ml-1"
            >
              重置 40px
            </button>
          </div>
        </div>
      </div>

      {/* 尺寸规格与状态 */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="flex flex-col justify-between gap-3 rounded-lg border border-canvas-border bg-canvas-surface p-3">
          <div>
            <div className="text-xs font-semibold text-canvas-text">紧凑型 · Mini 26px</div>
            <div className="mt-0.5 text-[11px] text-canvas-text-muted">密集浮动弹窗、节点内部</div>
          </div>
          <div className="flex items-center justify-center py-1">
            <NumberStepper value={24} onChange={() => {}} min={0} max={100} unit="px" size="sm" />
          </div>
        </div>

        <div className="flex flex-col justify-between gap-3 rounded-lg border border-canvas-border bg-canvas-surface p-3">
          <div>
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-semibold text-canvas-text">标准型 · 32px</span>
              <span className="ui-badge ui-badge--primary">默认</span>
            </div>
            <div className="mt-0.5 text-[11px] text-canvas-text-muted">侧边属性栏、坐标调节首选</div>
          </div>
          <div className="flex items-center justify-center py-1">
            <NumberStepper value={40} onChange={() => {}} min={0} max={100} unit="px" size="md" />
          </div>
        </div>

        <div className="flex flex-col justify-between gap-3 rounded-lg border border-canvas-border bg-canvas-surface p-3">
          <div>
            <div className="text-xs font-semibold text-canvas-text">突出型 · Prominent 40px</div>
            <div className="mt-0.5 text-[11px] text-canvas-text-muted">全局画布缩放、主工具栏</div>
          </div>
          <div className="flex items-center justify-center py-1">
            <NumberStepper value={100} onChange={() => {}} min={0} max={200} unit="%" size="lg" />
          </div>
        </div>

        <div className="flex flex-col justify-between gap-3 rounded-lg border border-canvas-border bg-canvas-surface p-3">
          <div>
            <div className="text-xs font-semibold text-canvas-text">只读锁定 · Disabled</div>
            <div className="mt-0.5 text-[11px] text-canvas-text-muted">图层锁定或计算只读项</div>
          </div>
          <div className="flex items-center justify-center py-1">
            <NumberStepper value={40} onChange={() => {}} unit="px" disabled />
          </div>
        </div>
      </div>

      <div className="rounded-lg border border-canvas-border bg-canvas-surface p-3">
        <div className="mb-1 text-xs font-semibold text-canvas-text">多尺寸联动与状态响应</div>
        <p className="ui-hint mb-3">各尺寸档位均支持双向受控绑定；微调按钮随主题自动适配背景、描边与悬浮色。</p>
        <div className="flex flex-wrap items-center gap-3">
          <NumberStepper value={val} onChange={setVal} min={4} max={180} unit="px" size="sm" aria-label="紧凑数字微调" />
          <NumberStepper value={val} onChange={setVal} min={4} max={180} unit="px" size="md" aria-label="标准数字微调" />
          <NumberStepper value={val} onChange={setVal} min={4} max={180} unit="px" size="lg" aria-label="突出数字微调" />
          <NumberStepper value={val} onChange={setVal} unit="px" disabled aria-label="禁用数字微调" />
        </div>
      </div>

      <div className="rounded-lg border border-canvas-border bg-canvas-surface p-3">
        <label className="ui-label" htmlFor="sg-number-draft">键入草稿与边界 · 无单位</label>
        <div className="ui-row mt-2">
          <NumberStepper id="sg-number-draft" value={draftValue} onChange={setDraftValue}
            min={-10} max={10} step={0.5} precision={1} />
          <output className="text-xs tabular-nums text-canvas-text-secondary">已提交值：<GlassCounter value={draftValue} text={draftValue.toFixed(1)} /></output>
        </div>
        <p className="ui-hint mt-2">支持负数与小数；编辑时可暂留空值或负号，Enter 或失焦提交并限制在 −10～10，Esc 放弃草稿。可键入 −2.5、99 或无效文本比较结果。</p>
      </div>

      {/* 工程场景与多单位 */}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col justify-between rounded-lg border border-canvas-border bg-canvas-surface p-3">
          <div className="mb-2 text-xs font-semibold text-canvas-text">双向滑块联动 (Slider Sync)</div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-canvas-text-secondary">不透明度</span>
            <NumberStepper value={opacity} onChange={setOpacity} min={0} max={100} unit="%" size="sm" />
          </div>
          <input
            type="range"
            min={0}
            max={100}
            value={opacity}
            aria-label="不透明度滑块"
            style={{ '--range-progress': `${opacity}%` } as CSSProperties}
            onChange={(e) => setOpacity(Number(e.target.value))}
            className="ui-slider mt-3"
          />
        </div>

        <div className="rounded-lg border border-canvas-border bg-canvas-surface p-3">
          <div className="mb-2 text-xs font-semibold text-canvas-text">物理工程单位适配</div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2 rounded-md bg-canvas-card/80 px-2.5 py-1.5">
              <div>
                <span className="text-xs font-medium text-canvas-text">旋转角度</span>
                <span className="ml-1.5 text-[10px] text-canvas-text-muted">0° ~ 360°</span>
              </div>
              <NumberStepper value={angle} onChange={setAngle} min={0} max={360} unit="deg" size="sm" />
            </div>

            <div className="flex items-center justify-between gap-2 rounded-md bg-canvas-card/80 px-2.5 py-1.5">
              <div>
                <span className="text-xs font-medium text-canvas-text">动画过渡</span>
                <span className="ml-1.5 text-[10px] text-canvas-text-muted">步进 50ms</span>
              </div>
              <NumberStepper value={duration} onChange={setDuration} min={50} max={2000} step={50} unit="ms" size="sm" />
            </div>

            <div className="flex items-center justify-between gap-2 rounded-md bg-canvas-card/80 px-2.5 py-1.5">
              <div>
                <span className="text-xs font-medium text-canvas-text">缩放倍率</span>
                <span className="ml-1.5 text-[10px] text-canvas-text-muted">浮点 0.1x</span>
              </div>
              <NumberStepper value={scale} onChange={setScale} min={0.1} max={10} step={0.1} precision={1} unit="x" size="sm" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 两种外观的下拉菜单宽度与原生表单示例 */
export function CustomSelectDemo() {
  const [value, setValue] = useState('flux');
  const [runtime, setRuntime] = useState('blender');
  return (
    <div className="ui-field max-w-60">
      <label className="ui-label" htmlFor="sg-select-custom">图像模型</label>
      <Select id="sg-select-custom" value={value} onChange={setValue}
        options={[
          { value: 'flux', label: 'FLUX.1 [dev]' },
          { value: 'sdxl', label: 'SDXL 1.0' },
          { label: '其他模型', options: [
            { value: 'kolors', label: '可图 Kolors' },
            { value: 'custom', label: '自定义（未配置）', disabled: true },
          ] },
        ]} />
      <p className="ui-hint">当前值：{value}</p>
      <label className="ui-label" htmlFor="sg-select-content-width">窄按钮与长选项</label>
      <Select id="sg-select-content-width" size="sm" className="w-24"
        value={runtime} onChange={setRuntime}
        options={[
          { value: 'light', label: '轻量导演台' },
          { value: 'blender', label: 'Blender' },
          { value: 'extended', label: '带摄影机与灯光配置的导演台' },
        ]} />
      <p className="ui-hint">两种外观的菜单都与按钮对齐。按钮较窄时，菜单可随长选项加宽。</p>
    </div>
  );
}

/** 自定义下拉菜单：带图标、分组、危险项时用它，原生 select 表达不了 */
export function DropdownMenuDemo() {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState('最近修改');
  const [result, setResult] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const closeMenu = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const current = menuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]');
    const first = menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)');
    (current ?? first)?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab' && event.shiftKey) {
      event.preventDefault();
      closeMenu();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
    const current = items.findIndex((item) => item === document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  };

  return (
    <div className="ui-stack ui-stack--tight">
      <div className="ui-dropdown max-w-full self-start" ref={wrapRef}
        onBlur={(event) => {
          // 向前 Tab 保留浏览器原生顺序，焦点离开后收起。
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
        }}>
        <button
          ref={triggerRef}
          id="sg-menu-trigger"
          type="button"
          className="ui-btn ui-btn--secondary max-w-full"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? 'sg-action-menu' : undefined}
          onClick={() => setOpen((v) => !v)}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            setOpen(true);
          }}
        >
          <span className="min-w-0 truncate">{selected}</span>
          <svg className="shrink-0" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </button>
        {open ? (
          <div ref={menuRef} id="sg-action-menu" className="ui-menu w-72 max-w-[calc(100vw-32px)]" role="menu"
            aria-labelledby="sg-menu-trigger" onKeyDown={handleMenuKeyDown}>
            <span className="ui-menu__label" role="presentation">排序</span>
            {['最近修改', '名称 A→Z', '创建时间', '名称包含非常长的项目与工作区描述时，仍保持菜单宽度和完整名称提示'].map((item) => (
              <button
                key={item}
                type="button"
                role="menuitemradio"
                aria-checked={selected === item}
                tabIndex={-1}
                title={item}
                className={`ui-menu__item${selected === item ? ' is-active' : ''}`}
                onClick={() => { setSelected(item); closeMenu(); }}
              >
                <span className="min-w-0 truncate">{item}</span>
              </button>
            ))}
            <button type="button" role="menuitemradio" aria-checked={false} tabIndex={-1} className="ui-menu__item" disabled>按使用频率排序（暂不可用）</button>
            <div className="ui-menu__sep" role="separator" />
            <span className="ui-menu__label" role="presentation">操作</span>
            <button type="button" role="menuitem" tabIndex={-1} className="ui-menu__item"
              onClick={() => { setResult('已触发导出 JSON 样例。'); closeMenu(); }}>
              导出为 JSON
              <span className="ui-menu__shortcut">Ctrl+E</span>
            </button>
            <button type="button" role="menuitem" tabIndex={-1} className="ui-menu__item is-danger"
              onClick={() => { setResult('已触发删除工作区样例。'); closeMenu(); }}>
              删除工作区
            </button>
          </div>
        ) : null}
      </div>
      {result && <p className="ui-hint" role="status">{result}</p>}
    </div>
  );
}
