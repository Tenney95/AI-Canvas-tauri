import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHostRenderer, node, nodes, text, type HostNode } from './reactHostRenderer';
import ExternalAgentSettings from '../../src/components/settings/ExternalAgentSettings';
import {
  readExternalAgentCatalog,
  unavailableAntigravityAgentStatus,
  unavailableExternalAgentStatus,
  unavailableGenericExternalAgentStatus,
} from '../../src/services/chat/externalAgents/externalAgentRegistry';
import type { GenericExternalAgentProviderId } from '../../src/types/externalAgent';

const host = vi.hoisted(() => ({ invoke: vi.fn(), open: vi.fn(), write: vi.fn(), remove: vi.fn(), t: (key: string) => key }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args?: unknown) => {
    if (command.startsWith('antigravity_runtime_')) {
      return Promise.resolve(unavailableAntigravityAgentStatus('ANTIGRAVITY_NOT_REGISTERED'));
    }
    if (command.startsWith('external_agent_runtime_')) {
      const providerId = (args as { providerId?: GenericExternalAgentProviderId } | undefined)?.providerId ?? 'claude-code';
      return Promise.resolve(unavailableGenericExternalAgentStatus(providerId, 'EXTERNAL_AGENT_RUNTIME_PENDING'));
    }
    return args === undefined ? host.invoke(command) : host.invoke(command, args);
  },
}));
vi.mock('@iconify/react', () => ({ Icon: () => null }));
vi.mock('../../src/components/shared/ModalOverlay', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children?: ReactNode }) => (isOpen ? <div data-modal="true">{children}</div> : null),
}));
vi.mock('../../src/services/fs/core', () => ({ isTauriEnv: () => true }));
vi.mock('../../src/i18n', () => ({ useT: () => host.t }));
vi.mock('../../src/services/providerSecretService', () => ({ writeAppSecret: host.write, deleteAppSecret: host.remove }));
vi.mock('../../src/components/settings/providerConnection/providerConnectionShared', () => ({ openExternal: host.open }));

const renderer = createHostRenderer();
let container: HostNode;
let root: ReturnType<typeof renderer.createRoot>;
const initial = unavailableExternalAgentStatus('CODEX_NOT_REGISTERED');
const registered = { ...initial, registered: true, compatible: true, version: '0.180.0-alpha.5', errorCode: 'CODEX_KEY_NOT_CONFIGURED' };
const label = process.env.CODEX_CONNECTION_TEST_ID?.match(/^SETTINGS_\d+_\d+$/)?.[0] ?? 'Test account';
const connected = {
  ...registered, enabled: true, available: true, configured: true, authMode: 'chatgpt',
  chatgptConnected: true, accountLabel: label, apiKeyConfigured: false, errorCode: undefined,
};

async function render() {
  await act(async () => { renderer.updateContainer(<ExternalAgentSettings />, root, null); });
  const codexCard = nodes(container).find((value) => value.type === 'article' && value.props['aria-label'] === 'Codex App Server');
  expect(codexCard, 'Codex card').toBeDefined();
  const configBtn = nodes(codexCard!).find((value) => value.type === 'button' && text(value) === '配置');
  expect(configBtn, 'Codex 配置按钮').toBeDefined();
  await act(async () => { (configBtn!.props.onClick as () => void)(); });
}
function codexSection() {
  const section = nodes(container).find((value) => value.type === 'section' && value.props['aria-label'] === '外部执行器');
  expect(section, 'Codex section').toBeDefined();
  return section!;
}
function button(name: string) {
  const match = nodes(codexSection()).find((value) => value.type === 'button' && text(value) === name);
  expect(match, name).toBeDefined();
  return match!;
}
async function click(name: string) {
  const target = button(name);
  expect(target.props.disabled).toBeFalsy();
  await act(async () => { (target.props.onClick as () => void)(); });
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = node('root');
  root = renderer.createRoot(container);
  host.invoke.mockReset().mockResolvedValue(initial);
  host.open.mockReset();
  host.write.mockReset();
  host.remove.mockReset();
});
afterEach(async () => {
  await act(async () => { renderer.updateContainer(null, root, null); });
  vi.unstubAllGlobals();
});

describe('Codex 个人连接', () => {
  it('高级设置不限定版本，只有手动点击才自动检测并登记', async () => {
    const future = '1.230.4-beta.3';
    await render();
    expect(text(container)).toContain('打开助手底部的模型菜单，在 Codex 下选择模型');
    expect(text(container)).not.toMatch(/0\.167\.0|0\.180\.0-alpha\.5/);
    expect(host.invoke.mock.calls).toEqual([['codex_runtime_status']]);
    host.invoke.mockResolvedValueOnce({ ...registered, version: future });
    await click('自动检测 Codex');
    expect(host.invoke.mock.calls.slice(1)).toEqual([['codex_runtime_register', { autoDetect: true }]]);
    expect(text(container)).toContain('程序版本');
    expect(text(container)).toContain(future);
    expect(host.open).not.toHaveBeenCalled();
  });

  it.each([
    ['CODEX_VERSION_UNSUPPORTED', '无法识别 Codex 返回的版本信息'],
    ['CODEX_PROTOCOL_INCOMPATIBLE', '协议或安全配置与画布不兼容'],
  ])('登记失败 %s 时给出具体原因，不继续授权', async (code, hint) => {
    await render();
    host.invoke.mockRejectedValueOnce(code);
    await click('Continue with ChatGPT');
    const alert = nodes(container).find((value) => value.props.role === 'alert');
    expect(alert && text(alert)).toContain(hint);
    expect(text(container)).not.toContain(code);
    expect(host.invoke.mock.calls.slice(1)).toEqual([
      ['codex_runtime_register', { autoDetect: true }], ['codex_runtime_status'],
    ]);
    expect(button('选择并登记 Codex').props.disabled).toBeFalsy();
    expect(host.open).not.toHaveBeenCalled();
    expect(host.write).not.toHaveBeenCalled();
  });

  it('先确认本机程序再授权，公开目录不包含账号标签', async () => {
    host.invoke.mockResolvedValueOnce(initial).mockResolvedValueOnce(registered).mockResolvedValueOnce(connected);
    await render();
    const advanced = nodes(codexSection()).find((value) => value.type === 'details');
    expect(advanced).toBeDefined();
    expect(advanced!.props.open).toBeFalsy();
    expect(text(advanced!)).toContain('选择并登记 Codex');
    expect(text(advanced!)).toContain('不复用 ChatGPT 订阅额度');
    expect(host.invoke.mock.calls).toEqual([['codex_runtime_status']]);
    await click('Continue with ChatGPT');
    expect(host.invoke.mock.calls.slice(1)).toEqual([
      ['codex_runtime_register', { autoDetect: true }], ['codex_runtime_account', { action: 'login' }],
    ]);
    const account = nodes(container).find((value) => value.type === 'span' && text(value).includes(label));
    expect(account && text(account)).toBe(`ChatGPT · ${label}`);
    if (label.startsWith('SETTINGS_')) process.stdout.write(`Codex account rendered: ${text(account!)}\n`);
    expect(text(container)).toContain('已连接 ChatGPT');
    expect(text(container)).toContain('0.180.0-alpha.5');
    expect(readExternalAgentCatalog()[0]).toMatchObject({ authMode: 'chatgpt', available: true });
    expect(JSON.stringify(readExternalAgentCatalog())).not.toContain(label);
    expect(button('清除凭据').props.disabled).toBe(true);
    await click('查看用量');
    expect(host.open).toHaveBeenCalledWith('https://chatgpt.com/settings/usage');
  });

  it('无效登记重新探测，未找到时允许手选并继续登录', async () => {
    host.invoke.mockResolvedValue({ ...registered, compatible: false, errorCode: 'CODEX_IDENTITY_CHANGED' });
    await render();
    host.invoke.mockRejectedValueOnce('CODEX_NOT_DETECTED');
    await click('Continue with ChatGPT');
    expect(host.invoke).toHaveBeenCalledWith('codex_runtime_register', { autoDetect: true });
    expect(host.invoke.mock.calls.some(([command]) => command === 'codex_runtime_account')).toBe(false);
    expect(text(container)).toContain('未检测到');
    host.invoke.mockResolvedValueOnce({ ...registered, version: '0.167.0' }).mockResolvedValueOnce(connected);
    await click('选择并登记 Codex');
    expect(host.invoke).toHaveBeenLastCalledWith('codex_runtime_register');
    await click('Continue with ChatGPT');
    expect(host.invoke).toHaveBeenLastCalledWith('codex_runtime_account', { action: 'login' });
  });

  it.each(['取消登录', '关闭设置'])('%s 时取消浏览器授权，不写入 API 凭据', async (action) => {
    let rejectLogin!: (reason: string) => void;
    const pending = new Promise<never>((_, reject) => { rejectLogin = reject; });
    host.invoke.mockResolvedValue(registered).mockResolvedValueOnce(registered)
      .mockReturnValueOnce(pending).mockImplementationOnce(async () => { rejectLogin('CODEX_CANCELLED'); return registered; });
    await render();
    await click('Continue with ChatGPT');
    if (action === '取消登录') {
      await click('取消登录');
      expect(button('Continue with ChatGPT').props.disabled).toBeFalsy();
    } else {
      await act(async () => { renderer.updateContainer(null, root, null); });
    }
    expect(host.invoke.mock.calls.filter(([command]) => command === 'codex_runtime_account'))
      .toEqual([['codex_runtime_account', { action: 'login' }], ['codex_runtime_account', { action: 'cancel' }]]);
    expect(host.write).not.toHaveBeenCalled();
    expect(host.remove).not.toHaveBeenCalled();
  });

  it('登记确认前关闭设置，即使迟到的登记成功也不自动登录', async () => {
    let resolveRegistration!: (value: typeof registered) => void;
    const pending = new Promise<typeof registered>((resolve) => { resolveRegistration = resolve; });
    host.invoke.mockResolvedValueOnce(initial).mockReturnValueOnce(pending);
    await render();
    await click('Continue with ChatGPT');
    expect(host.invoke).toHaveBeenLastCalledWith('codex_runtime_register', { autoDetect: true });
    await act(async () => { renderer.updateContainer(null, root, null); });
    await act(async () => { resolveRegistration(registered); });
    expect(host.invoke.mock.calls.some(([command]) => command === 'codex_runtime_account')).toBe(false);
  });

  it('ChatGPT 模式保存备用 API 凭据时不会切换或停用当前连接', async () => {
    host.invoke.mockResolvedValueOnce(connected).mockResolvedValueOnce({ ...connected, apiKeyConfigured: true });
    host.write.mockResolvedValueOnce(true);
    await render();
    const password = nodes(codexSection()).find((value) => value.type === 'input' && value.props.type === 'password')!;
    await act(async () => {
      (password.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'demo-key' } });
    });
    await click('保存凭据');
    expect(host.invoke.mock.calls).toEqual([['codex_runtime_status'], ['codex_runtime_status']]);
    expect(readExternalAgentCatalog()[0]).toMatchObject({ authMode: 'chatgpt', available: true });
    expect(button('切换至 API Key').props.disabled).toBe(false);
  });

  it.each(['CODEX_OAUTH_DENIED', 'CODEX_OAUTH_INVALID', 'CODEX_OAUTH_EXPIRED', 'unexpected-private-error'])(
    '重新授权出错 %s 时不切换 API Key 或展示原始异常', async (code) => {
      host.invoke.mockResolvedValue({ ...connected, apiKeyConfigured: true });
      await render();
      host.invoke.mockRejectedValueOnce(code);
      await click('重新授权');
      expect(host.invoke.mock.calls.filter(([command]) => command !== 'codex_runtime_status'))
        .toEqual([['codex_runtime_account', { action: 'login' }]]);
      expect(text(container)).not.toContain(code);
      expect(nodes(container).some((value) => value.props.role === 'alert')).toBe(true);
      expect(readExternalAgentCatalog()[0].authMode).toBe('chatgpt');
    },
  );

  it('手动切换与断开均保留原生停用状态，撤销未确认时提示用户', async () => {
    const both = { ...connected, apiKeyConfigured: true, enabled: false, available: false, errorCode: 'CODEX_DISABLED' };
    host.invoke.mockResolvedValueOnce({ ...connected, apiKeyConfigured: true })
      .mockResolvedValueOnce({ ...both, authMode: 'apiKey' }).mockResolvedValueOnce(both)
      .mockResolvedValueOnce({ ...both, configured: false, chatgptConnected: false, accountLabel: undefined, revocationUnconfirmed: true });
    await render();
    await click('切换至 API Key');
    expect(readExternalAgentCatalog()[0]).toMatchObject({ authMode: 'apiKey', available: false });
    await click('切换至 ChatGPT');
    expect(button('启用执行器').props.disabled).toBe(false);
    await click('断开连接');
    expect(host.invoke.mock.calls.slice(1)).toEqual(['useApiKey', 'useChatgpt', 'disconnect'].map((action) => ['codex_runtime_account', { action }]));
    expect(text(container)).not.toContain(label);
    expect(text(container)).toContain('未能确认');
    expect(button('启用执行器').props.disabled).toBe(true);
    expect(button('清除凭据').props.disabled).toBe(false);
  });
});
