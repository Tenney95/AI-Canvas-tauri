import { act, type ComponentProps, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHostRenderer, node, nodes, text, type HostNode } from './reactHostRenderer';
import AntigravityAgentCard from '../../src/components/settings/AntigravityAgentCard';
import ChatInput from '../../src/components/chat/ChatInput';
import type { ModelMenuProps } from '../../src/components/shared/ModelPicker';
import {
  ANTIGRAVITY_EXTERNAL_CAPABILITIES,
  readExternalAgentCatalog,
  unavailableAntigravityAgentStatus,
} from '../../src/services/chat/externalAgents/externalAgentRegistry';
import { normalizeExecutionSelection } from '../../src/services/chat/teams/teamProfileService';
import type { ExternalAgentDescriptor } from '../../src/types/externalAgent';

const host = vi.hoisted(() => ({ invoke: vi.fn(), open: vi.fn(), write: vi.fn(), remove: vi.fn(), t: (key: string) => key }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args?: unknown) => (args === undefined ? host.invoke(command) : host.invoke(command, args)),
}));
vi.mock('../../src/services/fs/core', () => ({ isTauriEnv: () => true }));
vi.mock('../../src/i18n', () => ({ useT: () => host.t, t: (key: string) => key }));
vi.mock('../../src/services/providerSecretService', () => ({ writeAppSecret: host.write, deleteAppSecret: host.remove }));
vi.mock('../../src/components/settings/providerConnection/providerConnectionShared', () => ({ openExternal: host.open }));
vi.mock('@iconify/react', () => ({ Icon: () => null }));
vi.mock('../../src/services/performanceModeRuntime', async (original) => ({
  ...await original<typeof import('../../src/services/performanceModeRuntime')>(), getPerformanceModeEnabled: () => true,
}));
vi.mock('../../src/components/shared/ModelPicker', async (original) => ({
  ...await original<typeof import('../../src/components/shared/ModelPicker')>(),
  ModelMenuPortal: ({ open, children }: { open: boolean; children?: ReactElement<ModelMenuProps> }) =>
    open ? <div data-model-menu={children?.props} /> : null,
}));
vi.mock('../../src/components/chat/ChatComposerEditor', () => ({
  getChatComposerNodeIds: () => [],
  default: ({ onSubmit }: { onSubmit: () => void }) => <button data-keyboard-submit onClick={onSubmit} />,
}));

const renderer = createHostRenderer();
let container: HostNode;
let root: ReturnType<typeof renderer.createRoot>;
const fingerprint = 'c'.repeat(64);
const initial = unavailableAntigravityAgentStatus('ANTIGRAVITY_NOT_REGISTERED');
const registered = {
  ...initial,
  registered: true,
  compatible: true,
  version: '0.24.0',
  errorCode: 'ANTIGRAVITY_ACCOUNT_REQUIRED',
};
const connected = {
  ...registered,
  enabled: true,
  available: true,
  configured: true,
  authMode: 'google' as const,
  accountConnected: true,
  accountLabel: 'g***@example.com',
  apiKeyConfigured: false,
  executionFingerprint: fingerprint,
  models: [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro', isDefault: true, reasoningEfforts: ['Low', 'High'], defaultReasoningEffort: 'Low' }],
  errorCode: undefined,
};

function buttonByText(label: string) {
  const match = nodes(container).find((value) => value.type === 'button' && text(value) === label);
  expect(match, label).toBeDefined();
  return match!;
}

async function clickText(label: string) {
  const target = buttonByText(label);
  expect(target.props.disabled).toBeFalsy();
  await act(async () => { (target.props.onClick as () => void)(); });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location: { search: '' } }));
  vi.stubGlobal('document', Object.assign(new EventTarget(), {
    documentElement: { dataset: {} },
    getElementById: (id: string) => id === 'metal-fx-styles' ? node('style') : null,
  }));
  container = node('root');
  root = renderer.createRoot(container);
  host.invoke.mockReset().mockResolvedValue(initial);
  host.open.mockReset();
  host.write.mockReset().mockResolvedValue(true);
  host.remove.mockReset().mockResolvedValue(true);
});

afterEach(async () => {
  await act(async () => { renderer.updateContainer(null, root, null); });
  vi.unstubAllGlobals();
});

describe('Antigravity ACP 设置与对话入口', () => {
  it('Continue with Google 先登记本机 agy 再发起登录，且公开目录不暴露账号标签', async () => {
    host.invoke.mockResolvedValueOnce(initial).mockResolvedValueOnce(registered).mockResolvedValueOnce(connected);
    await act(async () => { renderer.updateContainer(<AntigravityAgentCard />, root, null); });
    expect(text(container)).toContain('Antigravity ACP');
    expect(host.invoke.mock.calls).toEqual([['antigravity_runtime_status']]);

    await clickText('Continue with Google');
    expect(host.invoke.mock.calls.slice(1)).toEqual([
      ['antigravity_runtime_register', { autoDetect: true }],
      ['antigravity_runtime_account', { action: 'login' }],
    ]);
    expect(text(container)).toContain('已连接 Google');
    expect(text(container)).toContain('g***@example.com');
    const catalog = readExternalAgentCatalog();
    const antigravity = catalog.find((entry) => entry.id === 'antigravity-acp');
    expect(antigravity).toMatchObject({ id: 'antigravity-acp', authMode: 'google', available: true });
    expect(JSON.stringify(catalog)).not.toContain('g***@example.com');
  });

  it('未检测到 agy 时在提示中提供安装说明入口且不继续登录', async () => {
    await act(async () => { renderer.updateContainer(<AntigravityAgentCard />, root, null); });
    host.invoke.mockRejectedValueOnce('ANTIGRAVITY_NOT_DETECTED');
    await clickText('Continue with Google');
    const alert = nodes(container).find((value) => value.props.role === 'alert');
    expect(alert && text(alert)).toContain('未检测到本机 agy');
    expect(host.invoke.mock.calls.slice(1)).toEqual([
      ['antigravity_runtime_register', { autoDetect: true }],
      ['antigravity_runtime_status'],
    ]);
    await clickText('查看安装文档');
    expect(host.open).toHaveBeenCalledWith('https://antigravity.google/docs/getting-started');
  });

  it('助手底部模型菜单可选择 Antigravity 模型并切换思考强度，隐藏画布工具入口', async () => {
    const onCodexChange = vi.fn();
    const onRefreshAntigravity = vi.fn();
    const onSend = vi.fn();
    const provider: ExternalAgentDescriptor = {
      id: 'antigravity-acp',
      name: 'Antigravity',
      authMode: 'google',
      available: true,
      executionFingerprint: fingerprint,
      capabilities: ANTIGRAVITY_EXTERNAL_CAPABILITIES,
      models: [
        { id: 'gemini-3-pro', name: 'Gemini 3 Pro', isDefault: true, reasoningEfforts: ['Low', 'High', 'Extra'], defaultReasoningEffort: 'Low' },
      ],
    };
    const renderInput = async (overrides: Partial<ComponentProps<typeof ChatInput>> = {}) => {
      nodes(container).filter((item) => item.type === 'button').forEach((item) => Object.assign(item, { querySelector: () => null }));
      await act(async () => {
        renderer.updateContainer(
          <ChatInput
            executionSelection={{ kind: 'single' }}
            antigravityProvider={provider}
            onRefreshAntigravity={onRefreshAntigravity}
            onCodexChange={onCodexChange}
            appearanceMode="light"
            onAssistantModelChange={vi.fn()}
            assistantModelGroups={[]}
            mediaModelOptions={[]}
            mediaModelAvailability={{}}
            mediaModels={[]}
            inputValue="你好"
            onInputChange={vi.fn()}
            onSend={onSend}
            onAuthorizeLocalFiles={vi.fn()}
            {...overrides}
          />,
          root,
          null,
        );
      });
    };

    await renderInput();
    const trigger = nodes(container).find((item) => String(item.props.className).startsWith('model-selector-trigger'))!;
    nodes(container).filter((item) => item.type === 'div').forEach((item) => Object.assign(item, { querySelector: () => null }));
    await act(async () => {
      (trigger.props.onClick as (event: unknown) => void)({ currentTarget: { closest: () => null }, stopPropagation: vi.fn() });
    });
    const popup = nodes(container).find((item) => item.props['data-model-menu'])!.props['data-model-menu'] as ModelMenuProps;
    const agGroup = popup.groups.find((group) => group.id === 'antigravity-acp');
    expect(agGroup).toBeDefined();
    expect(agGroup?.items.map((item) => item.value)).toEqual(['antigravity-acp/gemini-3-pro']);
    await act(async () => { popup.onChange('antigravity-acp/gemini-3-pro'); });
    expect(onCodexChange).toHaveBeenCalledExactlyOnceWith({
      kind: 'antigravity',
      modelId: 'gemini-3-pro',
      executionFingerprint: fingerprint,
      effort: 'Low',
    });

    await renderInput({
      executionSelection: { kind: 'antigravity', modelId: 'gemini-3-pro', executionFingerprint: fingerprint, effort: 'Low' },
    });
    const effortSelect = nodes(container).find((item) => item.type === 'select')!;
    expect(effortSelect.props.value).toBe('Low');
    expect(effortSelect.children.map((option) => option.props.value)).toEqual(['Low', 'High', 'Extra']);
    expect(nodes(container).some((item) => item.props['aria-label'] === '添加图片或文本附件')).toBe(false);
    await act(async () => {
      (effortSelect.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'High' } });
    });
    expect(onCodexChange).toHaveBeenLastCalledWith({
      kind: 'antigravity',
      modelId: 'gemini-3-pro',
      executionFingerprint: fingerprint,
      effort: 'High',
    });
  });

  it('会话选择归一化保留合法 Antigravity 绑定，损坏绑定重置为空待重选', () => {
    const valid = { kind: 'antigravity', modelId: 'gemini-3-pro', effort: 'High', executionFingerprint: fingerprint };
    expect(normalizeExecutionSelection({ ...valid, secret: 'drop-me' })).toEqual(valid);
    expect(normalizeExecutionSelection({ ...valid, executionFingerprint: 'bad' })).toEqual({
      kind: 'antigravity',
      modelId: '',
      executionFingerprint: '',
    });
  });
});
