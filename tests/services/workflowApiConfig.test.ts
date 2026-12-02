/**
 * workflowApiConfig — 回归测试：工作流 API 配置与目录。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseConnectionShare, serializeConnection } from '../../src/services/ai/providerConnectionTransfer';
import { getProviderDefinition, fetchProviderModelCatalog } from '../../src/services/ai/providerCatalogService';
import { testProviderConnection } from '../../src/services/testConnection';
import { saveWorkflowApiDrafts, parseWorkflowApiFields } from '../../src/services/workflowApi/workflowApiConfig';
import { useAppStore } from '../../src/store/useAppStore';
import { findMediaModelOption, getMediaModelOptions } from '../../src/services/ai/modelCatalog';
import { workflowExecution } from '../../src/services/workflowExecutionService';
import { createWorkflowApiDraft } from '../../src/services/workflowApi/workflowApiDefinition';
import { WORKFLOW_RANDOM_SEED } from '../../src/services/workflowSeed';

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), save: vi.fn() }));
vi.mock('../../src/services/ai/httpTransport', () => ({ corsSafeFetch: mocks.fetch }));
vi.mock('../../src/services/fileService', async (original) => ({ ...await original<typeof import('../../src/services/fileService')>(), saveWorkflow: mocks.save }));
const connection = { name: 'AutoDL', catalogId: 'autodl-workflow', apiKey: 'private-token', baseUrl: 'https://autodl.art' };

beforeEach(() => { useAppStore.setState(useAppStore.getInitialState(), true); vi.clearAllMocks(); mocks.save.mockResolvedValue(undefined); });

describe('工作流 API 配置与目录', () => {
  it('声明式种子默认随机，在别名转型前识别随机标记；固定零及大整数保留', () => {
    const { manifest } = createWorkflowApiDraft();
    manifest.parameters = { seed: { type: 'integer', label: '随机种子', default: 42, min: 0, max: 99 } };
    const random = vi.spyOn(Math, 'random').mockReturnValueOnce(0.1).mockReturnValueOnce(0.9);
    try {
      expect(parseWorkflowApiFields({}, manifest)).toEqual({ seed: 10 });
      expect(parseWorkflowApiFields({ 'workflow::seed': WORKFLOW_RANDOM_SEED }, manifest)).toEqual({ seed: 90 });
      random.mockClear();
      expect(parseWorkflowApiFields({ seed: '0' }, manifest)).toEqual({ seed: 0 });
      manifest.parameters.seed.max = undefined;
      expect(parseWorkflowApiFields({ 'workflow::seed': '110761519084224' }, manifest)).toEqual({ seed: 110761519084224 });
      expect(random).not.toHaveBeenCalled();
      expect(() => parseWorkflowApiFields({ seed: '' }, manifest)).toThrow('安全整数');
      expect(() => parseWorkflowApiFields({ seed: '1', 'workflow::seed': '2' }, manifest)).toThrow('重复');
    } finally { random.mockRestore(); }
  });

  it('独立类别不请求模型目录，配置检查不声称验证 Token 或提交任务', async () => {
    expect(getProviderDefinition('autodl-workflow')).toMatchObject({ kind: 'workflow-api', catalogAdapter: 'local-manifest' });
    expect((await fetchProviderModelCatalog({ providerId: 'autodl-workflow', config: connection })).models).toEqual([]);
    expect(await testProviderConnection('autodl-workflow', connection.apiKey, connection.baseUrl)).toMatchObject({ success: false, unsupported: true });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it('模板保存复用工作流 Store，编辑保持同一 ID，视频菜单使用正确执行类型', async () => {
    const draft = createWorkflowApiDraft('autodl');
    await saveWorkflowApiDrafts('autodl-workflow', [draft]);
    const first = useAppStore.getState().workflows[0];
    const edited = structuredClone(draft);
    edited.manifest.parameters.duration.default = 7;
    await saveWorkflowApiDrafts('autodl-workflow', [edited]);
    const workflows = useAppStore.getState().workflows;
    expect(workflows).toHaveLength(1); expect(workflows[0].id).toBe(first.id);
    expect(workflows[0].workflowApi).toMatchObject({ version: 2, parameters: { duration: { default: 7 } } });
    expect(workflowExecution(workflows[0])).toMatchObject({ provider: 'workflow-api', workflowId: first.id, workflowInputs: {} });
    expect(findMediaModelOption(`workflow-api/${first.id}`, [], undefined, workflows)).toMatchObject({ provider: 'workflow-api', groupName: '工作流 API', providerConfigId: 'autodl-workflow', mediaKind: 'video' });
  });
  it('删除连接后重新加载工作流库，媒体目录只保留现有连接下的同名模板', async () => {
    const { saveWorkflow } = await vi.importActual<typeof import('../../src/services/fileService')>('../../src/services/fileService');
    const kept = createWorkflowApiDraft('autodl');
    const removed = createWorkflowApiDraft('autodl');
    const store = useAppStore.getState();
    store.saveProviderConfig('workflow-api-a', connection);
    store.saveProviderConfig('workflow-api-b', connection);
    mocks.save.mockImplementationOnce(saveWorkflow).mockImplementationOnce(saveWorkflow);
    await saveWorkflowApiDrafts('workflow-api-a', [kept]);
    await saveWorkflowApiDrafts('workflow-api-b', [removed]);
    const options = () => {
      const { config, workflows } = useAppStore.getState();
      return getMediaModelOptions([], config, workflows).filter((model) => model.provider === 'workflow-api');
    };
    expect(options().map((model) => [model.label, model.workflowId])).toEqual([[kept.name, kept.id], [kept.name, removed.id]]);

    await store.removeProviderConfig('workflow-api-b');
    useAppStore.setState({ workflows: [] });
    await store.loadWorkflows();
    expect(useAppStore.getState().workflows.some((workflow) => workflow.id === removed.id)).toBe(true);
    expect(options().map((model) => model.workflowId)).toEqual([kept.id]);
  });
  it('旧版分享导入为 V2 草稿，保留默认值、绑定新连接并排除 Token', async () => {
    const text = serializeConnection(connection);
    expect(text).not.toContain(connection.apiKey);
    const share = JSON.parse(text);
    share.workflowApi.defaults = { seed: 0, duration: 15, resolution: '480p', ratio: '1:1' };
    const parsed = parseConnectionShare(JSON.stringify(share))!;
    expect(parsed.config.apiKey).toBe(''); expect(parsed.config.selectedModels).toEqual([]);
    const parameters = { seed: { default: 0 }, duration: { default: 15 }, resolution: { default: '480p(1:1)' } };
    expect(parsed.workflowApiDrafts?.[0].manifest).toMatchObject({ version: 2, parameters });
    await saveWorkflowApiDrafts('new-connection', parsed.workflowApiDrafts!);
    expect(useAppStore.getState().workflows[0].workflowApi).toMatchObject({ version: 2, connectionId: 'new-connection', parameters });
  });
  it.each(['unknown-workflow', '../../other'])('导入拒绝未知工作流 %s，不回退到普通模型', (workflowId) => {
    const share = JSON.parse(serializeConnection(connection)); share.workflowApi.workflowId = workflowId;
    expect(parseConnectionShare(JSON.stringify(share))).toBeNull();
  });
  it('损坏的地址、manifest、默认值和重复参数在保存前拒绝', () => {
    for (const patch of [{ token: 'secret' }, { defaults: { duration: null } }, { defaults: { duration: 16 } }, { adapter: 'other' }]) {
      const share = JSON.parse(serializeConnection(connection)); Object.assign(share.workflowApi, patch);
      expect(parseConnectionShare(JSON.stringify(share))).toBeNull();
    }
    const share = JSON.parse(serializeConnection(connection)); share.connection.baseUrl = 'https://user:password@autodl.art/v1';
    expect(parseConnectionShare(JSON.stringify(share))).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(parseWorkflowApiFields({ 'workflow::seed': '0' })).toEqual({ seed: 0 });
    expect(() => parseWorkflowApiFields({ seed: '1', 'workflow::seed': '2' })).toThrow('重复');
  });
});
