import { afterEach, expect, it } from 'vitest';
import { listCharacterVisualAnalysisModels } from '../../src/services/characterVisualProjectUpdate';
import { useAppStore } from '../../src/store/useAppStore';
import type { AppConfig } from '../../src/types';

afterEach(() => useAppStore.setState(useAppStore.getInitialState(), true));

it.each(['hidden', 'image', 'text'])('角色识图不依赖节点分类 %s，仍须勾选并支持图片', (mode) => {
  const visibleModelCategories: ('image' | 'text')[] = mode === 'hidden' ? [] : [mode === 'image' ? 'image' : 'text'];
  const config: AppConfig = {
    theme: 'light',
    providers: {
      apimart: { name: '内置', apiKey: 'fixture', visibleModelCategories, selectedModels: [
        { id: 'qa-vision', name: '识图', provider: 'apimart', category: 'text', inputModalities: ['text', 'image'] },
        { id: 'qa-text', name: '文本', provider: 'apimart', category: 'text', inputModalities: ['text'] },
      ] },
      custom: { name: '通用', catalogId: 'custom-openai', apiKey: 'fixture', baseUrl: 'https://example.test/v1', visibleModelCategories },
    },
    generalModels: [
      { id: 'vision', name: '识图', category: 'text', modelId: 'qa-vision', providerConfigId: 'custom', inputModalities: ['text', 'image'] },
      { id: 'text', name: '文本', category: 'text', modelId: 'qa-text', providerConfigId: 'custom', inputModalities: ['text'] },
    ],
  };
  const available = (current: AppConfig) => {
    useAppStore.setState({ config: current });
    return listCharacterVisualAnalysisModels(current).map((m) => m.value);
  };
  expect(available(config)).toEqual(['apimart/qa-vision', 'general/vision']);
  expect(available({ ...config, providers: {
    apimart: { ...config.providers.apimart, selectedModels: [] },
    custom: { ...config.providers.custom, catalogId: 'sora2u' },
  } })).toEqual([]);
});
