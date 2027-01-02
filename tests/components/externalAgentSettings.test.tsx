import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHostRenderer, node, nodes, text, type HostNode } from './reactHostRenderer';

const host = vi.hoisted(() => ({
  status: vi.fn(),
  write: vi.fn(),
  remove: vi.fn(),
  register: vi.fn(),
  configure: vi.fn(),
  removeRuntime: vi.fn(),
  genericStatus: vi.fn(),
  copy: vi.fn(),
  t: (key: string, params?: Record<string, string | number>) =>
    params ? key.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? '')) : key,
}));
vi.mock('../../src/i18n', () => ({ useT: () => host.t }));
vi.mock('@iconify/react', () => ({ Icon: () => null }));
vi.mock('../../src/services/providerSecretService', () => ({ writeAppSecret: host.write, deleteAppSecret: host.remove }));
vi.mock('../../src/services/clipboardService', () => ({ copyText: host.copy }));
vi.mock('../../src/components/shared/ModalOverlay', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children?: ReactNode }) => (isOpen ? <div data-modal="true">{children}</div> : null),
}));
vi.mock('../../src/services/chat/externalAgents/externalAgentRegistry', () => ({
  getExternalAgentStatus: host.status,
  registerCodexRuntime: host.register,
  configureCodexRuntime: host.configure,
  removeCodexRuntime: host.removeRuntime,
  updateCodexAccount: vi.fn(),
  getAntigravityAgentStatus: vi.fn(async () => ({
    providerId: 'antigravity-acp', registered: false, enabled: false, configured: false, compatible: false,
    available: false, version: null, executionFingerprint: null, activeRuns: 0, models: [], errorCode: 'ANTIGRAVITY_NOT_REGISTERED',
  })),
  registerAntigravityRuntime: vi.fn(),
  configureAntigravityRuntime: vi.fn(),
  removeAntigravityRuntime: vi.fn(),
  updateAntigravityAccount: vi.fn(),
  getGenericExternalAgentStatus: host.genericStatus,
  registerExternalAgentRuntime: vi.fn(),
  configureExternalAgentRuntime: vi.fn(),
  removeExternalAgentRuntime: vi.fn(),
}));
import ExternalAgentSettings from '../../src/components/settings/ExternalAgentSettings';

const renderer = createHostRenderer();
let container: HostNode;
let root: ReturnType<typeof renderer.createRoot>;

async function render() {
  await act(async () => { renderer.updateContainer(<ExternalAgentSettings />, root, null); });
}

function card(name: string) {
  const match = nodes(container).find((value) => value.type === 'article' && value.props['aria-label'] === name);
  expect(match, `Missing card ${name}`).toBeDefined();
  return match!;
}

function buttonIn(scope: HostNode, label: string) {
  const match = nodes(scope).find((value) => value.type === 'button' && text(value) === label);
  expect(match, `Missing button ${label}`).toBeDefined();
  return match!;
}

async function clickIn(scope: HostNode, label: string) {
  const target = buttonIn(scope, label);
  expect(target.props.disabled).toBeFalsy();
  await act(async () => { (target.props.onClick as () => void)(); });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = node('root');
  root = renderer.createRoot(container);
  host.status.mockReset().mockResolvedValue({
    providerId: 'codex-app-server', registered: true, version: '0.167.0',
    configured: true, compatible: true, available: false, enabled: false, models: [],
  });
  host.genericStatus.mockReset().mockImplementation(async (providerId: string) => ({
    providerId, authMode: 'cli', registered: false, enabled: false, configured: false, compatible: false,
    available: false, version: null, executionFingerprint: null, activeRuns: 0, models: [],
    errorCode: 'EXTERNAL_AGENT_RUNTIME_PENDING',
  }));
  host.configure.mockReset();
  host.write.mockReset().mockResolvedValue(true);
  host.remove.mockReset().mockResolvedValue(true);
  host.register.mockReset();
  host.removeRuntime.mockReset();
  host.copy.mockReset().mockResolvedValue(true);
});

afterEach(async () => {
  await act(async () => { renderer.updateContainer(null, root, null); });
  vi.unstubAllGlobals();
});

describe('外部执行器设置', () => {
  it('紧凑双列卡片展示全部 10 个主流外部 Agent，支持按状态筛选与打开配置弹窗', async () => {
    await render();
    const cards = nodes(container).filter((value) => value.type === 'article');
    expect(cards).toHaveLength(10);
    expect(cards.map((item) => item.props['aria-label'])).toEqual([
      'Codex App Server', 'Antigravity ACP', 'Claude Code', 'OpenCode',
      'Cursor CLI', 'GitHub Copilot CLI', 'Kimi Code CLI', 'Cline',
      'WorkBuddy / CodeBuddy', '豆包 CLI',
    ]);

    await clickIn(container, '已登记');
    expect(nodes(container).filter((value) => value.type === 'article')).toHaveLength(1);
    await clickIn(container, '全部');
    expect(nodes(container).filter((value) => value.type === 'article')).toHaveLength(10);

    await clickIn(card('Claude Code'), '配置');
    expect(text(container)).toContain('npm i -g @anthropic-ai/claude-code');
    expect(text(container)).toContain('claude auth login');

    await clickIn(card('WorkBuddy / CodeBuddy'), '配置');
    expect(text(container)).toContain('npm i -g @tencent-ai/codebuddy-code');
    expect(text(container)).toContain('codebuddy');

    await clickIn(card('豆包 CLI'), '配置');
    expect(text(container)).toContain('npm i -g @bytedance/doubao-cli');
    expect(text(container)).toContain('doubao login');
    expect(text(container)).toContain('doubao login --qr=png');
    expect(text(container)).toContain('Windows Terminal');
  });

  it('显式说明费用边界，启用仅发送布尔开关', async () => {
    await render();
    await clickIn(card('Codex App Server'), '配置');
    expect(text(container)).toContain('不复用 ChatGPT 订阅额度');
    const enableButton = buttonIn(container, '启用执行器');
    expect(enableButton.props.disabled).toBe(false);
    host.configure.mockResolvedValue({
      providerId: 'codex-app-server', registered: true, enabled: true, available: true,
      configured: true, compatible: true, version: '0.167.0', models: [],
    });
    await clickIn(container, '启用执行器');
    expect(host.configure).toHaveBeenCalledWith(true);
    expect(host.status.mock.calls).toHaveLength(1);
  });

  it('写入新凭据前先停用执行器，成功后清空输入', async () => {
    host.status.mockResolvedValue({
      providerId: 'codex-app-server', registered: true, version: '0.167.0',
      configured: true, compatible: true, available: true, enabled: true, models: [],
    });
    await render();
    await clickIn(card('Codex App Server'), '配置');
    const input = nodes(container).find((element) => element.type === 'input' && element.props.type === 'password')!;
    await act(async () => {
      (input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'demo-key' } });
    });
    host.configure.mockResolvedValue({ providerId: 'codex-app-server', registered: true, enabled: false, models: [] });
    await clickIn(container, '保存凭据');
    expect(host.configure).toHaveBeenCalledWith(false);
    expect(host.write).toHaveBeenCalledOnce();
    expect(host.configure.mock.invocationCallOrder[0]).toBeLessThan(host.write.mock.invocationCallOrder[0]);
    expect(nodes(container).find((element) => element.type === 'input' && element.props.type === 'password')?.props.value).toBe('');
  });
});
