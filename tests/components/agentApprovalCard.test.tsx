/**
 * agentApprovalCard — 回归测试：AgentApprovalCard provider catalog。
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AgentStep, ProviderModelChoice } from '../../src/types/agent';
import type { MediaModelOption } from '../../src/services/ai/modelCatalog';
import AgentApprovalCard from '../../src/components/chat/AgentApprovalCard';
import { queryProviderModels, toggleProviderModelSelection } from '../../src/services/chat/providerModelCatalogService';

const options: ProviderModelChoice[] = Array.from({ length: 1000 }, (_, index) => ({ id: `m-${index}`, name: `Model ${index}`, category: 'text' }));
function step(expiresAt = Date.now() + 60_000): AgentStep {
  return { id: 'step', taskId: 'task', index: 0, kind: 'approval', title: '选择模型', status: 'waiting_approval', createdAt: 1, updatedAt: 1,
    approval: { id: 'approval', kind: 'user_choice', status: 'pending', summary: '选择模型', requestedAt: 1,
      inputRequest: { kind: 'provider_models', options, maxSelection: 16,
        catalog: { catalogId: 'catalog', total: 1000, categoryCounts: { text: 1000, image: 0, video: 0, audio: 0 }, maxSelection: 16, expiresAt } } } };
}
const render = (value: AgentStep) => renderToStaticMarkup(<AgentApprovalCard step={value} mediaModelOptions={[]} mediaModelAvailability={{}} onResolve={vi.fn()} />);
describe('AgentApprovalCard audio model selection', () => {
  function audioCard(audioPurpose?: 'music' | 'speech', selectedModelRef?: string) {
    const value = step();
    value.approval = { ...value.approval!, kind: 'media_generation',
      inputRequest: { kind: 'media_model', mediaKind: 'audio', audioPurpose, selectedModelRef } };
    const media: MediaModelOption[] = (['music', 'speech', undefined] as const).map((purpose) => ({
      value: purpose ?? 'any', label: purpose ?? 'any', audioPurpose: purpose, mediaKind: 'audio',
      groupName: 'Audio', groupId: 'audio', provider: 'general', nodeTypes: [],
    }));
    return renderToStaticMarkup(<AgentApprovalCard step={value} mediaModelOptions={media}
      mediaModelAvailability={{ speech: true, music: true, any: true, removed: true }} onResolve={vi.fn()} />);
  }

  it.each([['music', 'speech'], ['speech', 'music']] as const)('offers %s and unspecified models only', (purpose, other) => {
    const markup = audioCard(purpose, other);
    expect(markup).toContain(`>${purpose}<`);
    expect(markup).toContain('>any<');
    expect(markup).not.toContain(`>${other}<`);
    expect(markup).toMatch(/disabled=""[^>]*>确认生成/);
    expect(audioCard(purpose, 'any')).not.toMatch(/disabled=""[^>]*>确认生成/);
  });

  it('keeps older approvals usable but disables confirmation of a removed model', () => {
    const markup = audioCard(undefined, 'removed');
    expect(markup).toContain('>music<');
    expect(markup).toContain('>speech<');
    expect(markup).toMatch(/disabled=""[^>]*>确认生成/);
  });
});

describe('AgentApprovalCard provider catalog', () => {
  it('renders only one page with search, categories, paging and the selection limit', () => {
    const markup = render(step());
    expect(markup).toContain('搜索模型名称或 ID');
    expect(markup).toContain('全部分类');
    expect(markup).toContain('下一页');
    expect(markup).toContain('每批最多 16 个');
    expect(markup.match(/type="checkbox"/g)).toHaveLength(20);
    expect(markup).not.toContain('Model 999');
    expect(markup).not.toContain('checked=""');
  });
  it('preserves selection across filtered pages and only submits chosen IDs through existing snapshot data', () => {
    const snapshot = JSON.parse(JSON.stringify(step())) as AgentStep;
    const request = snapshot.approval!.inputRequest!;
    if (request.kind !== 'provider_models') throw new Error('wrong request');
    let selected = toggleProviderModelSelection([], [queryProviderModels(request.options).options[0].id]);
    const match = queryProviderModels(request.options, 'm-999', 'text');
    selected = toggleProviderModelSelection(selected, [match.options[0].id]);
    expect(selected).toEqual(['m-0', 'm-999']);
    expect(render(snapshot)).toContain('下一页');
  });
  it('shows expired catalogs and disables confirmation', () => {
    const markup = render(step(1));
    expect(markup).toContain('模型目录已过期');
    expect(markup).toMatch(/disabled=""[^>]*>接入选中的 0 个模型/);
  });
});
