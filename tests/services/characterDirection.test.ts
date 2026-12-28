import { describe, expect, it, vi } from 'vitest';
import { fillTemplate, getSlashCommands } from '../../src/components/nodes/shared/slashCommands';
import { createPresetNode, resolvePresetAction } from '../../src/components/nodes/shared/toolbar/presetAction';
import { resolveCharacterDirection } from '../../src/services/ai/characterDirection';
import { buildImageCapabilityRequest, resolveImageParameterCapability } from '../../src/services/ai/mediaModelCapabilities';
import { createCharacterDirectionGrid } from '../../src/services/onnxService';
import { invoke } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(),
}));

function direction(action: 'walk' | 'run') {
  const preset = getSlashCommands('ai-image').flatMap((entry) => entry.children ?? [])
    .find((entry) => entry.id === 'char-8dir-' + action);
  expect(preset).toMatchObject({ postProcess: 'character-8-direction-grid', imageSize: '2K', aspectRatio: '9:16' });
  return fillTemplate(preset!.promptTemplate!, '绿色衣服 @{ref:栗生}');
}

describe('角色八向的内置提示', () => {
  it.each(['walk', 'run'] as const)('%s 工具栏新建保留原图和手工引用，背景设置只影响本次提交', (action) => {
    const selected = resolvePresetAction('char-8dir-' + action, 'ai-image', '绿色衣服 @{ref:栗生}', [])!;
    expect(selected.postProcess).toBe('character-8-direction-grid');
    const source = { id: 'source', position: { x: 0, y: 0 }, data: { type: 'ai-image' as const,
      provider: 'apimart', model: 'seedream-5-5', label: '角色', imageBackground: 'opaque' } };
    const { node, edge } = createPresetNode(source, selected);
    expect(edge.source).toBe('source');
    expect(node.data).toMatchObject({ model: 'seedream-5-5', imageSize: '2K', aspectRatio: '9:16' });
    expect(node.data.prompt).toBe('@{source:角色}\n' + direction(action));
    expect(source.data.imageBackground).toBe('opaque');
  });

  it.each(['walk', 'run'] as const)('%s 默认透明，仍保留方向、动作和图片引用', (action) => {
    const prompt = direction(action);
    expect(prompt).toContain(action === 'walk' ? '角色行走动作' : '角色奔跑动作');
    expect(prompt).toContain('Facing bottom-right');
    expect(prompt).toContain('绿色衣服 @{ref:栗生}');
    expect(prompt).toContain('transparent');
    expect(prompt).not.toContain('#00B140');
  });
});

const config = {
  providers: {
    own: { name: '连接一', catalogId: 'cccapi', apiKey: '' },
    cccapi: { name: 'CCC GPT Image 2.6', catalogId: 'custom-openai', apiKey: '' },
  },
  generalModels: [
    { id: 'a', name: '标准', category: 'image' as const, providerConfigId: 'own', modelId: 'gpt-image-2.6' },
    { id: 'b', name: '同名', category: 'image' as const, providerConfigId: 'cccapi', modelId: 'gpt-image-2.6' },
    { id: 'c', name: 'GPT Image 2.6', category: 'image' as const, providerConfigId: 'own', modelId: 'gpt-image-2.5' },
  ],
};
const storedClause = 'Background: solid pure chroma green #00B140, completely flat and unlit, no gradient, no shadow, no vignette; keep this exact color out of the character itself.';

describe('按本次生图节点选择背景', () => {
  const selection = (model: string, provider = 'general') => ({
    model, provider, config, capability: resolveImageParameterCapability(model, provider, config),
  });

  it.each(['walk', 'run'] as const)('%s 切模型可往返，还原旧版内置背景句，不改用户引用', (action) => {
    const input = direction(action);
    const green = resolveCharacterDirection(selection('general/b'));
    const legacy = green.applyPrompt(input);
    expect(legacy).toContain(storedClause);
    expect(legacy).not.toContain('transparent');
    expect(green.requireAlpha).toBe(false);
    const alpha = resolveCharacterDirection({ ...selection('apimart/seedream-5-5', 'apimart'), imageBackground: '' });
    expect(alpha.applyPrompt(legacy)).toBe(input);
    expect(alpha.applyPrompt(input)).toBe(input);
    expect(alpha.requireAlpha).toBe(true);
    const body = buildImageCapabilityRequest('apimart/seedream-5-5', alpha.applyPrompt(legacy), {
      imageBackground: alpha.imageBackground, resolution: '2K', ratio: '9:16',
    })?.body;
    expect(body).toMatchObject({ background: 'transparent', output_format: 'png', prompt: input });
    if (process.env.GALLERY_CHECK) console.info('AC-1 AC-4', action, body?.background, body?.output_format, process.env.GALLERY_CHECK);
  });

  it('CCC 只对精确型号要求透明，未声明背景选项时不发送该参数', () => {
    for (const input of [selection('general/a'), selection('own/gpt-image-2.6', 'own')]) {
      const alpha = resolveCharacterDirection(input);
      expect(alpha.requireAlpha).toBe(true);
      expect(alpha.imageBackground).toBeUndefined();
      const prompt = alpha.applyPrompt(storedClause + ' @{ref:绿色衣服}');
      expect(prompt).toContain('transparent');
      expect(prompt).not.toContain('#00B140');
      expect(prompt).toContain('@{ref:绿色衣服}');
    }
  });

  it('同名网关、相似型号和工作流保持兼容，不借用其他厂商参数', () => {
    for (const input of [selection('general/b'), selection('general/c'), selection('general/missing'),
      { ...selection('general/a'), workflowId: 'saved-workflow', capability: undefined }]) {
      const legacy = resolveCharacterDirection(input);
      expect(legacy).toMatchObject({ requireAlpha: false, imageBackground: undefined });
      expect(legacy.applyPrompt(direction('walk'))).toContain(storedClause);
      expect(legacy.applyPrompt('保留原自定义提示')).toBe('保留原自定义提示');
    }
  });

  it.each(['transparent', 'opaque'])('已有固定协议 %s 优先于提示兼容，无效的旧选项不泄漏', (background) => {
    const capability = { modelId: 'gpt-image-2.6', resolutionStyle: 'none' as const,
      backgrounds: [background], defaultBackground: background, backgroundIsFixed: true };
    const result = resolveCharacterDirection({ ...selection('general/a'), capability, imageBackground: 'auto' });
    expect(result).toMatchObject({ imageBackground: background, requireAlpha: background === 'transparent' });
    expect(result.applyPrompt(direction('run')).includes(storedClause)).toBe(background === 'opaque');
  });

  it('按单次调用携带透明校验，旧参数形状仍兼容', async () => {
    const inputPath = '/project/character.png';
    const grid = { grid_path: '/project/grid.png', cell_size: 512, grid_size: 1536 };
    vi.mocked(invoke).mockResolvedValue(JSON.stringify(grid));
    expect(await createCharacterDirectionGrid(inputPath, true)).toEqual(grid);
    expect(await createCharacterDirectionGrid(inputPath)).toEqual(grid);
    expect(vi.mocked(invoke).mock.calls).toEqual([
      ['character_direction_grid', { inputPath, requireAlpha: true }],
      ['character_direction_grid', { inputPath }],
    ]);
  });
});
