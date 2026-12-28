/**
 * mcpControlSettings — 回归测试：MCP control settings helpers。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isValidElement, type ReactElement } from 'react';
import { getConfiguredMcpToolExposure } from '../../src/services/mcp/mcpToolCatalog';

const settingsState = vi.hoisted(() => ({
  config: {} as { mcpToolExposure?: string; mcpPort?: number }, updateConfig: vi.fn(), saveConfig: vi.fn(),
}));
const hooks = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[], effects: [] as Array<() => void | (() => void)> }));
const bridgeStarted = vi.hoisted(() => ({ subscribe: vi.fn(), unsubscribe: vi.fn() }));
const runningPortMode = vi.hoisted(() => vi.fn());
const tokenMocks = vi.hoisted(() => ({ start: vi.fn(), rotate: vi.fn(), read: vi.fn(), status: vi.fn(), stop: vi.fn(), persistence: vi.fn() }));
vi.mock('../../src/services/mcp/mcpSessionConfig', async (original) => ({
  ...await original<typeof import('../../src/services/mcp/mcpSessionConfig')>(),
  subscribeMcpBridgeStarted: bridgeStarted.subscribe,
  getRunningMcpPortMode: runningPortMode,
  startConfiguredMcpBridge: tokenMocks.start, rotateMcpSessionToken: tokenMocks.rotate,
  readRunningMcpToken: tokenMocks.read, getMcpTokenPersistence: tokenMocks.persistence,
}));
vi.mock('../../src/services/mcp/mcpBridgeService', () => ({ getMcpBridgeStatus: tokenMocks.status, stopMcpBridge: tokenMocks.stop }));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useEffect: (effect: () => void | (() => void)) => { hooks.effects.push(effect); },
  useMemo: <T>(factory: () => T) => factory(),
  useCallback: <T>(callback: T) => callback,
  useRef: <T>(value: T) => {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = { current: value };
    return hooks.slots[index];
  },
  useState: <T>(initial: T) => {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = initial;
    return [hooks.slots[index], (value: T) => { hooks.slots[index] = value; }];
  },
}));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: Object.assign((selector: (state: unknown) => unknown) => selector(settingsState), { getState: () => settingsState }),
}));
vi.mock('../../src/i18n', () => ({
  useT: () => (text: string, values?: Record<string, string | number>) =>
    text.replace(/\{(\w+)\}/g, (raw, key) => String(values?.[key] ?? raw)),
}));
vi.mock('zustand/react/shallow', () => ({ useShallow: <T>(selector: T) => selector }));

beforeEach(() => {
  hooks.cursor = 0; hooks.slots = []; hooks.effects = [];
  bridgeStarted.subscribe.mockReset().mockReturnValue(bridgeStarted.unsubscribe.mockReset());
  runningPortMode.mockReset();
  vi.stubGlobal('window', { __TAURI__: {} });
  tokenMocks.persistence.mockReset().mockReturnValue('persistent');
  tokenMocks.start.mockReset(); tokenMocks.rotate.mockReset(); tokenMocks.read.mockReset();
  tokenMocks.status.mockReset().mockResolvedValue(null); tokenMocks.stop.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { vi.unstubAllGlobals(); });

async function renderSettings() {
  hooks.cursor = 0; hooks.effects = [];
  const { default: McpControlSettings } = await import('../../src/components/settings/McpControlSettings');
  return elements(McpControlSettings());
}

function click(tree: Array<ReactElement<Record<string, unknown>>>, label: string): Promise<void> {
  const button = tree.find((element) => Array.isArray(element.props.children) && element.props.children.includes(label));
  if (!button) throw new Error(`Missing button: ${label}`);
  return (button.props.onClick as () => Promise<void>)();
}

function elements(root: unknown): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(root)) return root.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(root)) return [];
  return [root, ...elements(root.props.children)];
}
import {
  buildMcpClientConfig,
  buildMcpHttpEndpoint,
  generateMcpSessionToken,
  getConfiguredMcpTransport,
  normalizeMcpPort,
} from '../../src/services/mcp/mcpSessionConfig';
import {
  getMcpConnectionRequirements,
  MCP_CONNECTION_REQUIREMENTS,
} from '../../src/components/settings/mcpConnectionRequirements';

describe('MCP control settings helpers', () => {
  it('marks the complete client config as sensitive for both transports without changing copied content', async () => {
    const token = 'ab'.repeat(32);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    for (const transport of ['stdio', 'streamable-http'] as const) {
      tokenMocks.start.mockResolvedValue({ token, session: {
        sessionId: `sensitive-${transport}`, transport, port: 43123, adapterPath: 'fixture.mjs',
      } });
      await click(await renderSettings(), '开启');
      const tree = await renderSettings();
      const config = tree.find((element) => element.type === 'pre')!;
      expect(config.props['data-mcp-sensitive']).toBe('true');
      expect(config.props.children).toContain(token);
      const copy = tree.find((element) => element.props['aria-label'] === '复制 MCP 客户端配置')!;
      await (copy.props.onClick as () => Promise<void>)();
      expect(writeText).toHaveBeenLastCalledWith(config.props.children);
      await click(tree, '停止');
    }
  });

  it('plays the rooftop tribute only after manually confirming a changed port of 4927', async () => {
    settingsState.config = { mcpPort: 27149 };
    settingsState.updateConfig.mockClear(); settingsState.saveConfig.mockClear();
    const tree = await renderSettings();
    const port = tree.find((element) => element.type === 'input' && element.props.type === 'number')!;
    const blur = port.props.onBlur as (event: { target: { value: string } }) => void;
    expect(tree.some((element) => element.props.isOpen === true)).toBe(false);
    blur({ target: { value: '4927' } });
    expect(settingsState.updateConfig).toHaveBeenCalledExactlyOnceWith({ mcpPort: 4927 });
    const tribute = (await renderSettings()).find((element) => element.props.isOpen === true)!;
    expect(tribute).toBeDefined();
    (tribute.props.onClose as () => void)();
    settingsState.config = { mcpPort: 4927 };
    const closed = await renderSettings();
    expect(closed.some((element) => element.props.isOpen === true)).toBe(false);
    const input = closed.find((element) => element.type === 'input' && element.props.type === 'number')!;
    (input.props.onBlur as typeof blur)({ target: { value: '4927' } });
    expect((await renderSettings()).some((element) => element.props.isOpen === true)).toBe(false);
    expect(tokenMocks.start).not.toHaveBeenCalled();
    expect(tokenMocks.stop).not.toHaveBeenCalled();
  });

  it('does not play on loading 4927, another port or an invalid port, and keeps explicit random mode', async () => {
    settingsState.config = { mcpPort: 4927 };
    settingsState.updateConfig.mockClear();
    const tree = await renderSettings();
    expect(tree.some((element) => element.props.isOpen === true)).toBe(false);
    const input = tree.find((element) => element.type === 'input' && element.props.type === 'number')!;
    const blur = input.props.onBlur as (event: { target: { value: string } }) => void;
    blur({ target: { value: '70000' } });
    expect(settingsState.updateConfig).not.toHaveBeenCalled();
    blur({ target: { value: '27149' } });
    blur({ target: { value: '' } });
    expect(settingsState.updateConfig).toHaveBeenLastCalledWith({ mcpPort: 0 });
    expect((await renderSettings()).some((element) => element.props.isOpen === true)).toBe(false);
  });

  it('uses compact discovery for old settings and preserves full mode when selected', () => {
    expect(getConfiguredMcpToolExposure(undefined)).toBe('compact');
    expect(getConfiguredMcpToolExposure('invalid')).toBe('compact');
    expect(getConfiguredMcpToolExposure('full')).toBe('full');
  });

  it('saves the selected mode through Store actions and explains client refresh', async () => {
    vi.stubGlobal('window', { __TAURI__: {} });
    settingsState.config = {};
    settingsState.updateConfig.mockClear();
    settingsState.saveConfig.mockClear();
    const tree = await renderSettings();
    const select = tree.find((element) => element.props.id === 'mcp-tool-exposure')!;
    expect(select.props.value).toBe('compact');
    expect(select.props.fixedMenu).toBe(true);
    expect(tree.find((element) => element.props.id === 'mcp-tool-exposure-hint')?.props.children).toContain('刷新工具列表');
    (select.props.onChange as (value: string) => void)('full');
    expect(settingsState.updateConfig).toHaveBeenCalledExactlyOnceWith({ mcpToolExposure: 'full' });
    expect(settingsState.saveConfig).toHaveBeenCalledOnce();
    settingsState.config = { mcpToolExposure: 'full' };
    expect((await renderSettings()).find((element) => element.props.id === 'mcp-tool-exposure')?.props.value).toBe('full');
  });

  it('visibly marks a session-only token after starting without durable persistence', async () => {
    const token = 'ab'.repeat(32);
    tokenMocks.start.mockResolvedValue({ token, session: { sessionId: 'started', transport: 'stdio', port: 43123, adapterPath: 'fixture.mjs' } });
    tokenMocks.persistence.mockReturnValue('session-only');
    await click(await renderSettings(), '开启');
    const tree = await renderSettings();
    const notice = tree.find((element) => element.props.id === 'mcp-token-persistence');
    expect(notice?.props.children).toContain('仅本次应用会话有效');
    expect(notice?.props.role).toBe('status');
    expect(notice?.props.className).toBe('ui-alert ui-alert--warning');
    expect(tree.filter((element) => typeof element.props.children === 'string').map((element) => element.props.children).join(' '))
      .not.toContain('重新开启即可继续用同一份配置');
  });

  it('leaves a running session and client configuration intact when rotation fails', async () => {
    const { StorageError } = await import('../../src/services/storageDiagnostics');
    const token = 'cd'.repeat(32);
    tokenMocks.start.mockResolvedValue({ token, session: { sessionId: 'started', transport: 'stdio', port: 43123, adapterPath: 'fixture.mjs' } });
    await click(await renderSettings(), '开启');
    tokenMocks.rotate.mockRejectedValue(new StorageError('secret-write', 'permission'));
    await click(await renderSettings(), '重置令牌');
    const tree = await renderSettings();
    expect(tree.find((element) => element.type === 'pre')?.props.children).toContain(token);
    expect(tokenMocks.stop).not.toHaveBeenCalled();
    expect(tree.some((element) => element.props.children === '凭据：存储访问被拒绝')).toBe(true);
  });

  it('does not create a replacement when the active session token cannot be read', async () => {
    const { StorageError } = await import('../../src/services/storageDiagnostics');
    tokenMocks.status.mockResolvedValue({ sessionId: 'active', transport: 'stdio', port: 43123 });
    tokenMocks.read.mockRejectedValue(new StorageError('secret-read', 'corrupt'));
    await renderSettings();
    hooks.effects[0]();
    await vi.waitFor(() => expect(hooks.slots).toContain('凭据：存储数据格式异常'));
    const tree = await renderSettings();
    expect(tree.find((element) => element.type === 'pre')).toBeUndefined();
    expect(tokenMocks.start).not.toHaveBeenCalled();
    expect(tokenMocks.rotate).not.toHaveBeenCalled();
  });

  it.each([
    ['fixed', 0, '（固定）'],
    ['random', 43123, '（随机）'],
    ['random', 43124, '（随机）'],
  ] as const)('keeps the active %s mode when changing the next port to %i', async (mode, next, label) => {
    settingsState.config = { mcpPort: mode === 'fixed' ? 43123 : 0 };
    runningPortMode.mockReturnValue(mode);
    tokenMocks.start.mockResolvedValue({
      token: 'ca'.repeat(32), session: { sessionId: 'active', transport: 'stdio', port: 43123, adapterPath: 'fixture.mjs' },
    });
    await click(await renderSettings(), '开启');
    const hint = ' 新端口在下次开启会话时生效。';
    const text = (tree: Awaited<ReturnType<typeof renderSettings>>) =>
      tree.flatMap((element) => element.props.children).filter((child) => typeof child === 'string').join('');
    expect(text(await renderSettings())).not.toContain(hint);
    settingsState.config = { mcpPort: next };
    const tree = await renderSettings();
    expect(text(tree)).toContain('回环端口 43123' + label);
    expect(text(tree)).toContain(hint);
    expect(tree.find((element) => element.type === 'pre')?.props.children).toContain('43123');
    expect(runningPortMode).toHaveBeenCalledWith('active');
    expect(tokenMocks.start).toHaveBeenCalledOnce();
  });

  it('shows a running session when auto-start finishes while the settings panel is open', async () => {
    let finish!: (status: null) => void;
    tokenMocks.status.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const token = 'ab'.repeat(32);
    tokenMocks.read.mockResolvedValue(token);
    await renderSettings();
    const cleanup = hooks.effects[0]();
    expect(bridgeStarted.subscribe).toHaveBeenCalledOnce();
    bridgeStarted.subscribe.mock.calls[0][0]({ sessionId: 'auto', transport: 'stdio', port: 43125, adapterPath: 'fixture.mjs' });
    finish(null);
    await vi.waitFor(() => expect(hooks.slots).toContain(token));
    const tree = await renderSettings();
    expect(tree.find((element) => element.type === 'pre')?.props.children).toContain('43125');
    expect(tokenMocks.read).toHaveBeenCalledExactlyOnceWith('auto');
    await click(tree, '停止');
    expect(tokenMocks.stop).toHaveBeenCalledOnce();
    expect(tokenMocks.start).not.toHaveBeenCalled();
    cleanup?.();
    expect(bridgeStarted.unsubscribe).toHaveBeenCalledOnce();
  });

  it('ignores a late automatic session token after the user has stopped it', async () => {
    let finish!: (token: string) => void;
    tokenMocks.read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await renderSettings();
    const cleanup = hooks.effects[0]();
    await Promise.resolve();
    expect(bridgeStarted.subscribe).toHaveBeenCalledOnce();
    bridgeStarted.subscribe.mock.calls[0][0]({ sessionId: 'auto', transport: 'stdio', port: 43125, adapterPath: 'fixture.mjs' });
    await vi.waitFor(() => expect(tokenMocks.read).toHaveBeenCalledWith('auto'));
    await click(await renderSettings(), '停止');
    const token = 'ab'.repeat(32);
    finish(token);
    await Promise.resolve();
    expect(hooks.slots).not.toContain(token);
    expect((await renderSettings()).find((element) => element.type === 'pre')).toBeUndefined();
    cleanup?.();
  });

  it('ignores an old status query completed after a new start', async () => {
    let finish!: (status: unknown) => void;
    tokenMocks.status.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const token = 'ef'.repeat(32);
    tokenMocks.start.mockResolvedValue({ token, session: { sessionId: 'new', transport: 'stdio', port: 43123, adapterPath: 'fixture.mjs' } });
    const tree = await renderSettings();
    hooks.effects[0]();
    await click(tree, '开启');
    finish({ sessionId: 'old', transport: 'stdio', port: 43124 });
    await Promise.resolve();
    expect((await renderSettings()).find((element) => element.type === 'pre')?.props.children).toContain(token);
    expect(tokenMocks.read).not.toHaveBeenCalled();
  });

  it('lists the complete local connection environment requirements', () => {
    expect(MCP_CONNECTION_REQUIREMENTS.map((requirement) => requirement.title)).toEqual([
      'AI Canvas 桌面端',
      'Node.js 运行环境',
      '支持 MCP 的客户端',
      '在同一台电脑连接',
    ]);
    expect(MCP_CONNECTION_REQUIREMENTS.at(-1)?.description).toContain('127.0.0.1');
  });

  it('replaces local Node requirements with remote HTTP security requirements', () => {
    const requirements = getMcpConnectionRequirements('streamable-http');
    expect(requirements.map((requirement) => requirement.title)).toEqual([
      'AI Canvas 桌面端',
      '可达的局域网地址',
      '支持 Streamable HTTP',
      'Bearer Token 鉴权',
    ]);
    expect(requirements.some((requirement) => requirement.title === 'Node.js 运行环境')).toBe(false);
  });

  it('generates a fresh 256-bit hexadecimal session token', () => {
    const first = generateMcpSessionToken();
    const second = generateMcpSessionToken();
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(second).toMatch(/^[a-f0-9]{64}$/);
    expect(second).not.toBe(first);
  });

  it('builds a client config with the token in env, only when the adapter exists', () => {
    const token = 'ab'.repeat(32);
    const config = buildMcpClientConfig({
      sessionId: 'session-1',
      port: 43123,
      transport: 'stdio',
      bindAddress: '127.0.0.1',
      adapterPath: 'D:\\AI Canvas\\scripts\\ai-canvas-mcp.mjs',
    }, token);

    expect(JSON.parse(config ?? '')).toEqual({
      mcpServers: {
        'ai-canvas': {
          command: 'node',
          args: ['D:\\AI Canvas\\scripts\\ai-canvas-mcp.mjs', '--port', '43123'],
          env: { AI_CANVAS_MCP_TOKEN: token },
        },
      },
    });
    // 令牌不能出现在命令行参数里：argv 对本机所有进程可见
    expect(JSON.parse(config ?? '').mcpServers['ai-canvas'].args.join(' ')).not.toContain(token);

    expect(buildMcpClientConfig({
      sessionId: 'session-1',
      port: 43123,
      transport: 'stdio',
      bindAddress: '127.0.0.1',
    }, token)).toBeNull();
  });

  it('builds a bearer-authenticated Streamable HTTP endpoint without persisting the token', () => {
    const token = 'cd'.repeat(32);
    const session = {
      sessionId: 'session-http',
      port: 43124,
      transport: 'streamable-http' as const,
      bindAddress: '0.0.0.0',
      endpointPath: '/mcp',
    } as const;

    expect(buildMcpHttpEndpoint(session)).toBe('http://<AI_CANVAS_IP>:43124/mcp');
    expect(JSON.parse(buildMcpClientConfig(session, token) ?? '')).toEqual({
      mcpServers: {
        'ai-canvas': {
          url: 'http://<AI_CANVAS_IP>:43124/mcp',
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    });
  });

  it('defaults invalid or missing persisted transports to local stdio', () => {
    expect(getConfiguredMcpTransport(undefined)).toBe('stdio');
    expect(getConfiguredMcpTransport('invalid')).toBe('stdio');
    expect(getConfiguredMcpTransport('streamable-http')).toBe('streamable-http');
  });

  it('accepts only user-assignable ports as the fixed port', () => {
    expect(normalizeMcpPort('43123')).toBe(43123);
    expect(normalizeMcpPort(1024)).toBe(1024);
    expect(normalizeMcpPort(65535)).toBe(65535);
    // 非法输入一律回落到随机端口，而不是把 0 / 特权端口传给 bridge
    expect(normalizeMcpPort(80)).toBeUndefined();
    expect(normalizeMcpPort(70000)).toBeUndefined();
    expect(normalizeMcpPort('abc')).toBeUndefined();
    expect(normalizeMcpPort('')).toBeUndefined();
    expect(normalizeMcpPort(undefined)).toBeUndefined();
  });
});
