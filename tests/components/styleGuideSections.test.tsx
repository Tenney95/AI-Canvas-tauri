import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { StyleGuideContent, STYLE_GUIDE_GROUPS } from '../../src/components/styleGuide/StyleGuideSections';
import { createHostRenderer, node, nodes } from './reactHostRenderer';

// 只隔离各分区内依赖真实 DOM、Store 和渲染引擎的演示，保留实际的分区树和输入框。
const { demo, themedDemo } = vi.hoisted(() => ({
  demo: () => null,
  themedDemo: ({ theme }: { theme: string }) => <span data-demo-theme={theme} />,
}));
vi.mock('../../src/store/useAppStore', () => ({ useAppStore: () => demo }));
vi.mock('../../src/components/styleGuide/StyleGuideFormExamples', () => ({
  ControlComparisonDemo: demo, CustomSelectDemo: demo, DropdownMenuDemo: demo, MotionComparisonDemo: demo, NumberStepperDemo: demo,
}));
vi.mock('../../src/components/styleGuide/StyleGuidePickerExamples', () => ({
  ExpandableSearchDemo: demo, ModelPickerDemo: demo, ReferenceChipsDemo: demo,
}));
vi.mock('../../src/components/styleGuide/StyleGuideMascot', () => ({ default: themedDemo }));
vi.mock('../../src/components/styleGuide/StyleGuideAIInput', () => ({ default: themedDemo }));
vi.mock('../../src/components/styleGuide/StyleGuideGenerationEffects', () => ({ default: themedDemo }));
vi.mock('../../src/components/shared/ProviderBadge', () => ({ default: themedDemo }));
vi.mock('../../src/components/styleGuide/StyleGuideDialogs', () => ({ default: demo }));
vi.mock('../../src/components/styleGuide/StyleGuideReferencePreview', () => ({ default: demo }));
vi.mock('../../src/components/shared/Timeline', () => ({ default: demo }));
vi.mock('../../src/components/shared/VideoPlayer', () => ({ default: demo }));
vi.mock('../../src/components/shared/MarkdownEditor', () => ({ default: demo }));
vi.mock('../../src/components/shared/Tabs', () => ({ default: demo }));
vi.mock('../../src/components/shared/PopupCloseButton', () => ({ default: demo }));
vi.mock('../../src/components/shared/FileUploadButton', () => ({ default: demo }));
vi.mock('../../src/components/nodes/shared/CloudWorkflowParameterField', () => ({ default: demo }));
vi.mock('../../src/components/Toast', () => ({ default: demo }));

it('keeps the UI Kit inputs mounted and only re-renders previews that consume the theme', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // 滚动条示例使用真实 Select，需要外观快照和键盘事件目标。
  vi.stubGlobal('document', { documentElement: { dataset: { liquidGlass: 'off' } } });
  vi.stubGlobal('window', new EventTarget());
  const renderer = createHostRenderer();
  const container = node('root');
  const root = renderer.createRoot(container);
  async function render(theme: 'dark' | 'light') {
    await act(async () => { renderer.updateContainer(<StyleGuideContent theme={theme} />, root, null); });
    const tree = nodes(container);
    const sections = tree.filter(item => item.type === 'section' && item.props.id);
    expect(sections).toHaveLength(STYLE_GUIDE_GROUPS.reduce((total, group) => total + group.sections.length, 0));
    const previews = tree.filter(item => item.props['data-demo-theme']);
    expect(previews.length).toBeGreaterThanOrEqual(4);
    for (const item of previews) expect(item.props['data-demo-theme']).toBe(theme);
    return new Map(sections.map(item => [item.props.id, item.props]));
  }
  try {
    const dark = await render('dark');
    const input = nodes(container).find(item => item.props.id === 'sg-input-md');
    expect(input).toBeDefined();
    const episodeSelect = () => nodes(container).find(item => item.type === 'button' && item.props['aria-label'] === '选择分集');
    const trigger = episodeSelect();
    expect(trigger).toBeDefined();
    const light = await render('light');
    expect(nodes(container).find(item => item.props.id === 'sg-input-md')).toBe(input);
    expect(episodeSelect()).toBe(trigger);
    const updated = [...light.keys()].filter(id => light.get(id) !== dark.get(id));
    expect(updated.sort()).toEqual(['sg-ai-input', 'sg-generation-effects', 'sg-mascot', 'sg-models']);
  } finally {
    await act(async () => { renderer.updateContainer(null, root, null); });
  }
});
