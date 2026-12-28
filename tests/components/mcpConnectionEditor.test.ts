import { isValidElement, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import McpConnectionEditor from '../../src/components/settings/McpConnectionEditor';
import type { McpClientConnection } from '../../src/types/mcpClient';

const client = vi.hoisted(() => ({
  saved: [] as McpClientConnection[],
  save: vi.fn(),
  discover: vi.fn(),
}));
vi.mock('../../src/services/mcp/mcpClientService', () => ({
  saveMcpClientConnection: client.save,
  discoverMcpTools: client.discover,
  sanitizeMcpText: (value: string) => value,
}));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: { getState: () => ({ config: { mcpClientConnections: client.saved } }) },
}));
vi.mock('../../src/i18n', () => ({ useT: () => (text: string) => text }));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: <T>(value: T) => [value, vi.fn()],
  useRef: <T>(value: T) => ({ current: value }),
  useEffect: vi.fn(),
}));

function elements(node: unknown): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children)];
}

function button(enabled: boolean, label: string) {
  const connection: McpClientConnection = {
    id: 'catalog', name: '本机目录', url: 'http://127.0.0.1:8080/mcp', enabled,
    revision: 'rev', authHeader: 'authorization', hasSecret: false, tools: {},
  };
  const tree = elements(McpConnectionEditor({ connection, onClose: vi.fn() }));
  const control = tree.find((item) => item.type === 'button' && item.props.children === label);
  if (!control) throw new Error(label);
  return control.props as { disabled?: boolean; onClick: () => void };
}

describe('MCP 连接选择', () => {
  beforeEach(() => {
    client.saved = [];
    client.save.mockReset().mockImplementation(async (item: McpClientConnection) => { client.saved = [item]; });
    client.discover.mockReset().mockResolvedValue([]);
  });

  it('未允许助手选择时禁用读取入口，调用回调也不会保存或发出请求', () => {
    const read = button(false, '保存并读取工具');
    read.onClick();
    expect(read.disabled).toBe(true);
    expect(client.save).not.toHaveBeenCalled();
    expect(client.discover).not.toHaveBeenCalled();
  });

  it('允许保存停用的连接，不读取工具', async () => {
    const save = button(false, '保存连接与授权');
    expect(save.disabled).toBe(false);
    save.onClick();
    await Promise.resolve();
    expect(client.saved[0]?.enabled).toBe(false);
    expect(client.discover).not.toHaveBeenCalled();
  });

  it('勾选后按已保存连接读取一次，不自动授权工具', async () => {
    const read = button(true, '保存并读取工具');
    expect(read.disabled).not.toBe(true);
    read.onClick();
    await vi.waitFor(() => expect(client.discover).toHaveBeenCalledExactlyOnceWith('catalog', expect.any(AbortSignal)));
    expect(client.saved[0]).toMatchObject({ enabled: true, tools: {} });
  });
});
