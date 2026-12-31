import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import CharacterAssetDialog from '../../src/components/CharacterAssetDialog';
import { createEmptyCharacter } from '../../src/components/character/characterAssetFields';
import { buildCharacterVideoReferences } from '../../src/components/nodes/shared/VideoParamSelector';
import * as library from '../../src/services/ai/providers/volcengineAssetLibrary';
import * as secrets from '../../src/services/providerSecretService';
import { useAppStore, type AppState } from '../../src/store/useAppStore';
import { createHostRenderer, node, nodes, text, type HostNode } from './reactHostRenderer';

vi.mock('@iconify/react', () => ({ Icon: () => null }));
vi.mock('../../src/components/shared/ModalOverlay', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children: ReactNode }) => isOpen ? children : null,
}));
vi.mock('../../src/components/shared/PopupCloseButton', () => ({ default: 'close-button' }));
vi.mock('../../src/components/shared/Select', () => ({ default: 'select' }));
vi.mock('../../src/components/nodes/shared/MentionEditor', () => ({ default: 'mention-editor' }));
vi.mock('../../src/components/assets/ComfyRefmodPicker', () => ({ default: () => null }));

const renderer = createHostRenderer();
let container: HostNode;
let root: ReturnType<typeof renderer.createRoot>;
const save = vi.fn<AppState['saveCharacterCard']>();
const initial = useAppStore.getInitialState();
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  save.mockReset().mockResolvedValue(true);
  vi.spyOn(secrets, 'readAppSecret').mockResolvedValue('fixture');
  vi.spyOn(library, 'listAssetGroups').mockResolvedValue({ items: [{ id: 'group', name: '分组' }] });
  vi.spyOn(library, 'listAssets').mockResolvedValue({ items: [{
    id: 'fresh', groupId: 'group', name: '新素材', status: 'Active', assetType: 'Image',
  }] });
  container = node('root');
  root = renderer.createRoot(container);
});
afterEach(async () => {
  await act(async () => { renderer.updateContainer(null, root, null); });
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useAppStore.setState(initial, true);
});

async function click(label: string) {
  const target = nodes(container).reverse().find((item) => item.type === 'button' && text(item).includes(label))!;
  expect(target.props.disabled).not.toBe(true);
  await act(async () => { (target.props.onClick as () => void)(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
}
function projectField() {
  return nodes(container).find((item) => item.type === 'input' && item.props.placeholder === 'default')!;
}

it.each([
  ['project', '  青衫医师，银色短发。\n全身像，干净的浅色背景。  '],
  ['global', ''],
] as const)('%s 角色编辑或清空生图提示词后，保存时保留方舟绑定与原始资料', async (scope, value) => {
  const character = {
    ...createEmptyCharacter(), name: '沈砚', voiceNotes: '轻声', visualNotes: '银色短发', imagePrompt: '原定妆提示词',
    volcengineBinding: { projectName: '项目甲', imageAssetId: 'old', imageAssetName: '旧素材', imageAssetStatus: 'Active' },
  };
  useAppStore.setState({
    ...initial, currentProjectId: 'canvas', projectLoadStatus: 'ready',
    dramaAssets: { ...initial.dramaAssets, characters: [character] }, globalCharacters: [character], saveCharacterCard: save, showToast: vi.fn(),
  }, true);
  await act(async () => {
    renderer.updateContainer(<CharacterAssetDialog isOpen scope={scope} character={character} focusImagePrompt onClose={vi.fn()} onSaved={vi.fn()} />, root, null);
  });
  const field = () => nodes(container).find((item) => item.type === 'label' && text(item).includes('角色生图提示词'))!
    .children.find((item) => item.type === 'textarea')!;
  expect(field().props).toMatchObject({ value: character.imagePrompt, autoFocus: true });
  await act(async () => { (field().props.onChange as (e: unknown) => void)({ target: { value } }); });
  expect(field().props.value).toBe(value);
  expect(save).not.toHaveBeenCalled();
  await click('保存角色');
  expect(save).toHaveBeenCalledTimes(1);
  const [target, saved] = save.mock.calls[0];
  expect(target).toBe(scope);
  expect(saved.imagePrompt).toBe(value.trim() || undefined);
  expect(saved).toMatchObject({ voiceNotes: '轻声', visualNotes: '银色短发', volcengineBinding: character.volcengineBinding });
  expect(character.imagePrompt).toBe('原定妆提示词');
});

it.each([
  ['project', '  项目乙  ', '绑定', '项目乙'],
  ['global', '项目乙', '绑定', '项目乙'],
  ['project', '   ', '绑定', 'default'],
  ['global', '项目乙', '手动修改', '手动项目'],
  ['project', '项目乙', '取消', '项目甲'],
] as const)('%s 角色从“%s”选择方舟素材后%s，保存和视频参考使用 %s', async (scope, projectName, mode, expected) => {
  const character = {
    ...createEmptyCharacter(), name: '甲', voiceNotes: '轻声',
    volcengineBinding: { projectName: '项目甲', imageAssetId: 'old', imageAssetName: '旧素材', imageAssetStatus: 'Active' },
  };
  useAppStore.setState({
    ...initial, currentProjectId: 'canvas', projectLoadStatus: 'ready',
    config: { ...initial.config, providers: { volcengine: { name: '方舟', apiKey: '', assetLibrary: { enabled: true, projectName } } } },
    dramaAssets: { ...initial.dramaAssets, characters: [character] }, globalCharacters: [character], saveCharacterCard: save, showToast: vi.fn(),
  }, true);
  await act(async () => {
    renderer.updateContainer(<CharacterAssetDialog isOpen scope={scope} character={character} onClose={vi.fn()} onSaved={vi.fn()} />, root, null);
  });
  await click('选择视觉资产');
  expect(library.listAssets).toHaveBeenCalledTimes(1);
  expect(vi.mocked(library.listAssets).mock.calls[0][0].projectName).toBe(projectName.trim() || 'default');
  await click('新素材');
  await click(mode === '取消' ? '取消' : '绑定此素材');
  expect(projectField().props.value).toBe(mode === '取消' ? '项目甲' : projectName.trim() || 'default');
  if (mode === '手动修改') {
    await act(async () => { (projectField().props.onChange as (e: unknown) => void)({ target: { value: expected } }); });
  }
  await click('保存角色');
  expect(save).toHaveBeenCalledTimes(1);
  const [target, saved] = save.mock.calls[0];
  const assetId = mode === '取消' ? 'old' : 'fresh';
  expect(target).toBe(scope);
  expect(saved.volcengineBinding).toMatchObject({ projectName: expected, imageAssetId: assetId, imageAssetStatus: 'Active' });
  const [ref] = buildCharacterVideoReferences({ id: saved.id, label: saved.name, url: 'data:,', character: saved }, 'volcengine');
  expect(ref).toMatchObject({ projectName: expected, assetId, url: 'asset://' + assetId });
  expect(character.volcengineBinding).toMatchObject({ projectName: '项目甲', imageAssetId: 'old' });
});
