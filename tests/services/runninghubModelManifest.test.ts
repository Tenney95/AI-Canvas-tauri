/**
 * runninghubModelManifest — 回归测试：RunningHub 标准模型目录。
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { RUNNINGHUB_MODEL_MANIFEST, RUNNINGHUB_LEGACY_MODELS, getRunningHubModel, parseRunningHubModelParameter } from '../../src/services/ai/providers/runninghubModelManifest';
import { getImageCapabilityTemplate } from '../../src/services/ai/modelCapabilityTemplates';
import { defaultModelGroups, getConfiguredModelGroups } from '../../src/services/ai/modelCatalog';
import { fetchProviderModelCatalog } from '../../src/services/ai/providerCatalogService';
import { getImageCapability } from '../../src/services/ai/mediaModelCapabilities';
import type { AppConfig } from '../../src/types';

describe('RunningHub 标准模型目录', () => {
  it('公共模板去重保留全部 347 个端点原参数合同', () => {
    // 来自本次去重前的本地 OpenAPI 目录；覆盖字段、枚举顺序、类型、默认值及引用约束。
    const digest = createHash('sha256').update(JSON.stringify(RUNNINGHUB_MODEL_MANIFEST.slice(0, 347))).digest('hex');
    expect(digest).toBe('4e1743a7cf7a677ef355ca1bf4807458f73b77ab238af59f064829d74428f681');
  });

  it('复用整组参数后各端点仍独占参数及全部嵌套对象', () => {
    const owners = new Map<object, string>();
    const visit = (value: unknown, modelId: string): void => {
      if (value === null || typeof value !== 'object') return;
      const owner = owners.get(value);
      if (owner !== undefined) {
        expect(owner, `${modelId} 的参数对象不能与其他端点共享`).toBe(modelId);
        return;
      }
      owners.set(value, modelId);
      for (const child of Object.values(value)) visit(child, modelId);
    };
    for (const model of RUNNINGHUB_MODEL_MANIFEST) visit(model.parameters, model.id);
  });

  it('同型号基础枚举复用后仍保留渠道独有档位、缺档和默认值', () => {
    const field = (model: string, name: string) => getRunningHubModel(model)!.parameters.find((item) => item.name === name)!;
    expect(field('bytedance/seedance-2.0-global/text-to-video', 'resolution').schema.enum)
      .toEqual(['480p', '720p', 'native1080p', 'native4k', '1080p', '2k', '4k']);
    expect(field('bytedance/seedance-2.0-global-fast/text-to-video', 'resolution').schema.enum)
      .toEqual(['480p', '720p', '1080p', '2k', '4k']);
    expect(field('bytedance/seedance-2.5-token/image-to-video', 'ratio').schema.enum).toEqual(['adaptive']);
    expect(field('bytedance/seedance-2.5-token/multimodal-video', 'duration').defaultValue).toBe('25');
    expect(field('bytedance/seedance-2.5-token/multimodal-video', 'duration').schema.enum)
      .toEqual(['-1', ...Array.from({ length: 27 }, (_, index) => String(index + 4))]);
    expect(field('seedream-v5-lite/text-to-image', 'resolution').schema.enum).toEqual(['2k', '3k']);
    expect(field('seedream-v5-pro/text-to-image', 'resolution').schema.enum).toEqual(['1k', '2k']);
    expect(field('rhart-image-n-g31-flash-official/text-to-image', 'resolution').schema.enum).toEqual(['1k', '2k', '4k']);
    expect(field('rhart-image-n-pro-official/text-to-image-ultra', 'resolution').schema.enum).toEqual(['4k', '8k']);
    expect(field('minimax/h3-max-turbo/text-to-video', 'resolution').schema.enum).toEqual(['480p', '768p']);
    expect(field('minimax/hailuo-h3/text-to-video', 'resolution').schema.enum).toEqual(['2K', '768P']);
    expect(field('minimax/hailuo-h3/text-to-video', 'duration').schema.enum)
      .toEqual(Array.from({ length: 11 }, (_, index) => String(index + 5)));
  });

  it('不增加专属参数，不给未知同名端点补模板，各端点保留独立枚举副本', () => {
    const original = getRunningHubModel('rhart-image-v1-official/edit')!;
    expect(original.parameters.some((field) => field.name === 'resolution')).toBe(false);
    expect(getRunningHubModel('runninghub/user/nanobanana-pro')).toBeUndefined();
    expect(getRunningHubModel('runninghub/bytedance/seedance-2.0-global/unknown')).toBeUndefined();
    expect(getImageCapability('runninghub/user/gpt-image-2')).toBeUndefined();
    const generation = getRunningHubModel('rhart-image-n-pro-official/text-to-image')!.parameters.find((field) => field.name === 'resolution')!;
    const edit = getRunningHubModel('rhart-image-n-pro-official/edit')!.parameters.find((field) => field.name === 'resolution')!;
    expect(generation.schema.enum).toEqual(edit.schema.enum);
    expect(generation.schema.enum).not.toBe(edit.schema.enum);
    expect(generation.schema.enum).not.toBe(getImageCapabilityTemplate('nano-banana-pro').resolutions);
  });

  it('385 个媒体操作有唯一合同、官方来源及正确输出菜单', () => {
    expect(RUNNINGHUB_MODEL_MANIFEST).toHaveLength(385);
    expect(new Set(RUNNINGHUB_MODEL_MANIFEST.map((model) => model.id)).size).toBe(385);
    const options = defaultModelGroups.find((group) => group.id === 'runninghub')!.models;
    for (const model of RUNNINGHUB_MODEL_MANIFEST) {
      expect(model.source).toMatch(/^https:\/\/www\.runninghub\.(cn|ai)\//);
      expect(model.id).not.toMatch(/deprecated|voice-clone|kling-elements|files-upload/);
      expect(options.find((option) => option.value === `runninghub/${model.id}`)?.nodeTypes).toEqual([`ai-${model.kind}`]);
      expect(new Set(model.parameters.map((field) => field.name)).size).toBe(model.parameters.length);
    }
  });
  it.each(RUNNINGHUB_MODEL_MANIFEST.map((model) => [model.id, model] as const))('%s 默认值满足声明限制', (_id, model) => {
    for (const field of model.parameters) {
      if (field.defaultValue !== undefined) {
        expect(() => parseRunningHubModelParameter(field), `${model.id}/${field.name}`).not.toThrow();
        expect(JSON.stringify(field.defaultValue)).not.toMatch(/https?:|Bearer /);
      }
    }
  });
  it('七个旧 ID 保留组合模式，新操作不随参考图自动改道', () => {
    for (const [id, variants] of Object.entries(RUNNINGHUB_LEGACY_MODELS)) {
      expect(getRunningHubModel(`runninghub/${id}`)?.id).toBe(variants[0]);
      expect(getRunningHubModel(`runninghub-model/${id}`, true)?.id).toBe(variants.at(-1));
    }
    const id = 'seedream-v5-pro/text-to-image';
    expect(getRunningHubModel(`runninghub/${id}`, true)?.id).toBe(id);
  });
  it('更新目录不全量启用新模型，显式选择跨类型保留', async () => {
    const config: AppConfig = { providers: { 'runninghub-model': { name: 'RH', apiKey: 'test-key' } }, theme: 'dark' };
    expect(getConfiguredModelGroups(config, 'ai-image')[0].models).toHaveLength(7);
    expect(getConfiguredModelGroups(config, 'ai-video')).toEqual([]);
    const catalog = await fetchProviderModelCatalog({ providerId: 'runninghub-model', config: config.providers['runninghub-model'] });
    expect(catalog.models).toHaveLength(392);
    expect(catalog.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'rhart-image-flux-3.1-fast/image-to-image', category: 'image' }),
      expect.objectContaining({ id: 'bytedance/seedance-2.5-flash-token/multimodal-video', category: 'video' }),
      expect.objectContaining({ id: 'alibaba/qwen-audio-3.1-tts-next', category: 'audio' }),
      expect.objectContaining({ id: 'seedream-v5.5/text-to-image', category: 'image' }),
      expect.objectContaining({ id: 'dola-Seedream-5.5/image-to-image', category: 'image' }),
      expect.objectContaining({ id: 'bytedance/doubao-seed-audio-1.5/audio-generation', category: 'audio' }),
      expect.objectContaining({ id: 'alibaba/happywan-standard/text-to-video', category: 'video' }),
      expect.objectContaining({ id: 'alibaba/happywan-prime/reference-to-video', category: 'video' }),
    ]));
    expect(getConfiguredModelGroups(config, 'ai-audio')).toEqual([]);
    const selection = catalog.models.find((model) => model.id === 'minimax/h3-max-turbo/image-to-video')!;
    expect(selection.category).toBe('video');
    config.providers['runninghub-model'].selectedModels = [selection];
    expect(getConfiguredModelGroups(config, 'ai-video')[0].models.map((model) => model.value)).toEqual([`runninghub/${selection.id}`]);
    expect(getConfiguredModelGroups(config, 'ai-image')).toEqual([]);
    expect(config.providers['runninghub-model'].selectedModels).toEqual([selection]);
  });
  it('RunningHub 图像能力来自自己的合同，不套用 APIMart 同名限制', () => {
    expect(getImageCapability('runninghub/gpt-image-2')?.modelId).toBe('rhart-image-g-2-official/image-to-image');
    expect(getImageCapability('apimart/gpt-image-2')?.modelId).toBe('gpt-image-2');
    expect(getImageCapability('runninghub/unknown')).toBeUndefined();
  });
  it('保留 0/false/字符串枚举，拒绝空必填、超范围、类型错误与过量引用', () => {
    const model = getRunningHubModel('minimax/h3-max-turbo/image-to-video')!;
    const duration = model.parameters.find((field) => field.name === 'duration')!;
    expect(parseRunningHubModelParameter(duration, '15')).toBe('15');
    expect(() => parseRunningHubModelParameter(duration, '30')).toThrow();
    const number = { name: 'seed', label: '种子', schema: { type: 'integer' as const, minimum: 0, maximum: 10 }, required: true };
    expect(parseRunningHubModelParameter(number, '0')).toBe(0);
    expect(() => parseRunningHubModelParameter(number, '')).toThrow();
    expect(() => parseRunningHubModelParameter(number, '1.5')).toThrow();
    expect(parseRunningHubModelParameter({ name: 'enabled', label: '开关', schema: { type: 'boolean' } }, 'false')).toBe(false);
    expect(() => parseRunningHubModelParameter({ name: 'refs', label: '参考', schema: { type: 'array', maxItems: 1 } }, '["a","b"]')).toThrow();
  });
});
