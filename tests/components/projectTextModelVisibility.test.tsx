import { act, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CanvasProject, GeneralModelConfig, ProviderModelSelection } from '../../src/types';
import type { DramaCharacter } from '../../src/types/dramaAssets';
import { useAppStore } from '../../src/store/useAppStore';
import { getModelProtocolPreset } from '../../src/services/ai/modelProtocolPresets';
import { polishCharacterVisualPrompt } from '../../src/services/characterVisualPromptPolish';
import ProjectSettingsPopover from '../../src/components/ProjectSettingsPopover';
import CharacterVisualWorkbench from '../../src/components/character/CharacterVisualWorkbench';
import type { SelectOptions } from '../../src/components/shared/Select';
import { createHostRenderer, node, nodes, text, type HostNode } from './reactHostRenderer';

vi.mock('@iconify/react', () => ({ Icon: () => null }));
vi.mock('../../src/services/characterVisualPromptPolish', () => ({
  polishCharacterVisualPrompt: vi.fn(async () => '润色稿'),
}));
vi.mock('react-dom', async (original) => ({
  ...await original<typeof import('react-dom')>(), createPortal: (child: ReactElement) => child,
}));
vi.mock('framer-motion', async (original) => ({
  ...await original<typeof import('framer-motion')>(), useReducedMotion: () => true,
  AnimatePresence: ({ children }: { children: ReactElement }) => children, motion: { div: 'div' },
}));
vi.mock('../../src/components/shared/Select', () => ({
  default: (props: { children?: ReactNode }) => <div data-select={props}>{props.children}</div>,
}));
vi.mock('../../src/components/shared/ModalOverlay', () => ({
  default: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../../src/components/nodes/shared/StyleSelector', () => ({ default: () => null }));
vi.mock('../../src/components/nodes/shared/VideoParamSelector', () => ({ default: () => null }));
vi.mock('../../src/components/nodes/shared/QualityRatioSelector', () => ({ default: () => null }));
vi.mock('../../src/services/characterVisualWorkbenchService', async (original) => ({
  ...await original<typeof import('../../src/services/characterVisualWorkbenchService')>(),
  listCharacterVisualRuns: async () => [], listCharacterVisualModels: () => [],
}));

const renderer = createHostRenderer();
let container: HostNode;
let root: ReturnType<typeof renderer.createRoot>;
const initial = useAppStore.getState();
const builtin = 'apimart/gemini-3.8-flash';
const general = 'general/project-vision';
const vision: GeneralModelConfig = { id: 'project-vision', modelId: 'vision', category: 'text',
  name: '识图文本', providerConfigId: 'custom', inputModalities: ['text', 'image'] };
const person: DramaCharacter = { id: 'role', key: 'role', name: '小明', summary: '测试', kind: 'character',
  identity: '学生', visualNotes: '短发', confirmed: true, importance: 'main', createdAt: 1, updatedAt: 1, source: 'manual' };

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location: { search: '' } }));
  vi.stubGlobal('document', Object.assign(new EventTarget(), { documentElement: { dataset: {} } }));
  vi.stubGlobal('HTMLElement', class {});
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  container = node('root');
  root = renderer.createRoot(container);
  const selected: ProviderModelSelection = { provider: 'apimart', id: 'gemini-3.8-flash', name: '已勾选',
    category: 'text', inputModalities: ['text', 'image'], inputModalitiesManual: true };
  useAppStore.setState({ config: { ...initial.config, providers: {
    apimart: { apiKey: 'fixture', name: '内置', selectedModels: [selected], visibleModelCategories: ['image'] },
    custom: { apiKey: 'fixture', name: '项目连接', catalogId: 'custom-openai', visibleModelCategories: [] },
  }, generalModels: [
    vision, { ...vision, id: 'plain', modelId: 'plain', inputModalities: ['text'] },
    { ...vision, id: 'photo', modelId: 'photo', category: 'image' },
  ] } });
});

afterEach(async () => {
  await act(async () => { renderer.updateContainer(null, root, null); });
  useAppStore.setState(initial, true);
  vi.unstubAllGlobals();
});

type Field = { 'aria-label'?: string; value?: string; options?: SelectOptions; onChange: (value: string) => void };
const fields = () => nodes(container).flatMap((item) => item.props['data-select'] ? [item.props['data-select'] as Field] : []);
const button = (label: string) => nodes(container).find((item) => item.type === 'button' && text(item) === label)!;

async function showWorkbench() {
  await act(async () => {
    renderer.updateContainer(<CharacterVisualWorkbench scope="global" character={person} isNew onClose={vi.fn()}
      onAdopt={vi.fn()} onApplyFields={vi.fn()} onKeepReference={vi.fn()} />, root, null);
  });
  await act(async () => { (button('优化提示词').props.onClick as () => void)(); });
}

it('仅隐藏节点分类时项目文本和视觉菜单保留选中项与连接名称，图片分类仍隐藏', async () => {
  const settings = { defaultModels: { text: builtin }, visionModelId: general };
  const project = { id: 'project', name: '测试', settings } as CanvasProject;
  await act(async () => {
    renderer.updateContainer(<ProjectSettingsPopover isOpen project={project} anchorRef={{ current: null }} onClose={vi.fn()} />, root, null);
  });
  const choices = (value: string) => fields().find((field) => field.value === value)!.options!
    .flatMap((opt) => 'options' in opt ? opt.options : []).map((opt) => [opt.value, opt.label]);
  const textModels = choices(builtin);
  const visualModels = choices(general);
  for (const group of [textModels, visualModels]) {
    expect(group.map(([ref]) => ref)).toContain(builtin);
    expect(group).toContainEqual([general, '识图文本（项目连接）']);
  }
  expect(textModels.map(([ref]) => ref)).toContain('general/plain');
  expect(visualModels.map(([ref]) => ref)).not.toContain('general/plain');
  expect(JSON.stringify(fields().map((field) => field.options))).not.toContain('general/photo');
  expect(project.settings).toEqual({ defaultModels: { text: builtin }, visionModelId: general });
});

it('角色优化可选隐藏分类的文本模型，取消勾选和移除连接后不再列出', async () => {
  await showWorkbench();
  const choices = () => nodes(container).filter((item) => item.type === 'option').map((item) => item.props.value);
  expect(choices()).toEqual(expect.arrayContaining([builtin, general, 'general/plain']));
  expect(choices()).not.toContain('general/photo');
  await act(async () => {
    const { config } = useAppStore.getState();
    useAppStore.setState({ config: { ...config, providers: { apimart: { ...config.providers.apimart, selectedModels: [] } } } });
  });
  expect(choices()).not.toContain(builtin);
  expect(choices()).not.toContain(general);
});

it('角色优化保留不兼容的已选名称和原因，恢复流式声明后仍用原型号', async () => {
  const protocol = getModelProtocolPreset('openai-chat');
  const setCompatible = async (supported: boolean) => {
    await act(async () => {
      const { config } = useAppStore.getState();
      useAppStore.setState({ config: { ...config, generalModels: [
        { ...vision, executionProfile: { preset: 'custom', protocol: supported ? protocol : { ...protocol, streamFormat: undefined } } },
      ] } });
    });
  };
  const selector = () => fields().find((field) => field['aria-label'] === '文本模型')!;
  const option = () => nodes(container).find((item) => item.type === 'option' && item.props.value === general)!;
  const submit = () => button('生成优化建议');
  await setCompatible(true);
  await showWorkbench();
  await act(async () => { selector().onChange(general); });
  expect(submit().props.disabled).toBe(false);
  await setCompatible(false);
  expect(selector().value).toBe(general);
  expect(option().props.disabled).toBe(true);
  expect(text(option())).toContain('识图文本');
  expect(text(option())).toContain('未声明对话兼容');
  expect(submit().props.disabled).toBe(true);
  await act(async () => { (submit().props.onClick as () => void)(); });
  expect(polishCharacterVisualPrompt).not.toHaveBeenCalled();
  await setCompatible(true);
  expect(selector().value).toBe(general);
  expect(option().props.disabled).toBeFalsy();
  expect(text(container)).not.toContain('未声明对话兼容');
  expect(submit().props.disabled).toBe(false);
  await act(async () => { (submit().props.onClick as () => void)(); });
  expect(polishCharacterVisualPrompt).toHaveBeenCalledOnce();
  expect(polishCharacterVisualPrompt).toHaveBeenCalledWith(expect.any(String), undefined, expect.any(AbortSignal), general, person.id);
});
