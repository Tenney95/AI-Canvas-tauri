/**
 * aiCanvasMcp — 回归测试：AI Canvas MCP stdio adapter。
 */
import net from 'node:net';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
// CLI 适配器由 Node 原生加载；避免 Vite 转换把 shebang 带入执行包装函数。
const {
  LoopbackClient,
  parseCliArgs,
  toMcpToolResult,
  createMcpServer,
} = createRequire(import.meta.url)('../../scripts/ai-canvas-mcp.mjs');
import { handleMcpBridgeRequest } from '../../src/services/mcp/mcpControlService';
import { useAppStore } from '../../src/store/useAppStore';
import { registerAgentTool } from '../../src/services/chat/toolRegistry';
import { resetAgentToolsRegistrationForTests } from '../../src/services/chat/tools';

const TOKEN = 'ab'.repeat(32);
const servers = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => {
    server.close(resolve);
  })));
});

describe('AI Canvas MCP stdio adapter', () => {
  it('supports on-demand discovery and rich results through the existing MCP SDK server', async () => {
    useAppStore.setState(useAppStore.getInitialState(), true);
    useAppStore.setState({ currentProjectId: 'sdk-project', projectLoadStatus: 'ready', projects: [{ id: 'sdk-project', name: 'SDK test', createdAt: 1, updatedAt: 1 }] });
    let sequence = 0;
    const server = createMcpServer({ request: (method, params) => handleMcpBridgeRequest({
      sessionId: 'sdk-session', requestId: `sdk:${sequence++}`, method, params,
    }) });
    const client = new Client({ name: 'catalog-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    let unregisterImage;
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(['tools_search', 'tools_describe', 'tools_call']);
      expect(tools[2].annotations.readOnlyHint).toBe(false);
      const found = await client.callTool({ name: 'tools_search', arguments: { query: 'canvas_query', limit: 1, detail: 'schema' } });
      const target = JSON.parse(found.content[0].text).tools[0];
      expect(target.name).toBe('canvas_query');
      expect(target.inputSchema.type).toBe('object');
      expect(await client.callTool({ name: 'tools_call', arguments: { name: target.name, arguments: {} } })).toMatchObject({ isError: false });

      unregisterImage = registerAgentTool({ id: 'sdk_image_probe', title: 'SDK image', description: 'SDK rich result probe', effect: 'read',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: async () => ({ status: 'success', summary: '已读取图像', modelContent: '已读取图像', mcpContent: [{ type: 'image', data: 'YWJj', mimeType: 'image/png' }] }),
      });
      const image = await client.callTool({ name: 'tools_call', arguments: { name: 'sdk_image_probe', arguments: {} } });
      expect(image.isError).toBe(false);
      expect(image.content).toEqual(expect.arrayContaining([{ type: 'image', data: 'YWJj', mimeType: 'image/png' }]));
      const bad = await client.callTool({ name: 'tools_call', arguments: { name: 'tools_call', arguments: {} } });
      expect(bad.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
      unregisterImage?.();
      resetAgentToolsRegistrationForTests();
    }
  });

  it('requires a valid loopback port and 256-bit token', () => {
    expect(parseCliArgs(['--port', '43123', '--token', TOKEN])).toEqual({
      port: 43123,
      token: TOKEN,
    });
    expect(() => parseCliArgs(['--port', '0', '--token', TOKEN])).toThrow('端口');
    expect(() => parseCliArgs(['--port', '43123', '--token', 'short'])).toThrow('令牌');
  });

  it('takes the token from the environment so it stays out of argv', () => {
    expect(parseCliArgs(['--port', '43123'], { AI_CANVAS_MCP_TOKEN: TOKEN }))
      .toEqual({ port: 43123, token: TOKEN });
    // 已经复制出去的旧命令仍然可用，且显式参数优先
    expect(parseCliArgs(['--port', '43123', '--token', TOKEN], {
      AI_CANVAS_MCP_TOKEN: 'cd'.repeat(32),
    }).token).toBe(TOKEN);
    expect(() => parseCliArgs(['--port', '43123'], {})).toThrow('令牌');
  });

  it('correlates authenticated loopback responses without retrying', async () => {
    let observedRequest;
    const server = net.createServer((socket) => {
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        buffer += chunk;
        const newline = buffer.indexOf('\n');
        if (newline < 0) return;
        observedRequest = JSON.parse(buffer.slice(0, newline));
        socket.write(`${JSON.stringify({
          version: 1,
          id: observedRequest.id,
          ok: true,
          result: { tools: [{ name: 'canvas_query' }] },
        })}\n`);
      });
    });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const client = new LoopbackClient({ port: address.port, token: TOKEN, timeoutMs: 1_000 });

    await expect(client.request('tools/list', {})).resolves.toEqual({
      tools: [{ name: 'canvas_query' }],
    });
    expect(observedRequest).toMatchObject({
      version: 1,
      token: TOKEN,
      method: 'tools/list',
      params: {},
    });
    expect(observedRequest.id).toMatch(/^mcp-/);
    client.close();
  });

  it('maps bridge failures to MCP tool errors', () => {
    expect(toMcpToolResult({
      isError: true,
      summary: '操作被用户拒绝',
    })).toEqual({
      isError: true,
      content: [{ type: 'text', text: '操作被用户拒绝' }],
    });
  });

  it('sends one cancellation when its local deadline expires without retrying the call', async () => {
    const frames = [];
    const client = new LoopbackClient({ port: 43123, token: TOKEN, timeoutMs: 5 });
    client.socket = { destroyed: false, write: (frame) => { frames.push(JSON.parse(frame)); }, destroy() {} };
    try {
      await expect(client.request('tools/call', { name: 'slow-tool', arguments: {} })).rejects.toThrow('等待超时');
      expect(frames).toHaveLength(2);
      expect(frames[0].method).toBe('tools/call');
      expect(frames[1]).toMatchObject({ method: 'requests/cancel', params: { requestId: frames[0].id } });
      expect(client.pending.size).toBe(0);
    } finally {
      client.close();
    }
  });

  it('isolates cancellations on a shared TCP socket and ignores the cancelled request’s late reply', async () => {
    const frames = [];
    let observedBoth;
    const started = new Promise((resolve) => { observedBoth = resolve; });
    const server = net.createServer((socket) => {
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          const frame = JSON.parse(line);
          frames.push(frame);
          if (frames.length === 2) observedBoth();
          if (frame.method !== 'requests/cancel') continue;
          const replies = frames.map(({ id, method, params }) => JSON.stringify({
            version: 1, id, ok: true, result: method === 'requests/cancel' ? { cancelled: true } : { name: params.name },
          }) + '\n');
          socket.write(replies.join(''));
        }
      });
    });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = new LoopbackClient({ port: server.address().port, token: TOKEN, timeoutMs: 2_000 });
    const abort = new AbortController();
    try {
      const first = client.request('tools/call', { name: 'cancel-me' }, { signal: abort.signal });
      const other = client.request('tools/call', { name: 'keep-me' });
      await started;
      abort.abort();
      await expect(first).rejects.toMatchObject({ name: 'AbortError', stage: 'unknown' });
      await expect(other).resolves.toEqual({ name: 'keep-me' });
      expect(frames).toHaveLength(3);
      expect(frames[2]).toMatchObject({ method: 'requests/cancel', params: { requestId: frames[0].id } });
      expect(client.pending.size).toBe(0);
    } finally { client.close(); }
  });

  it('counts the final UTF-8 request including token and newline, keeping other requests alive', async () => {
    const client = new LoopbackClient({ port: 43123, token: TOKEN });
    const frames = [];
    client.socket = { destroyed: false, write: (frame) => frames.push(frame), destroy: vi.fn() };
    const pending = client.request('tools/list', {});
    await Promise.resolve();
    const data = '中'.repeat(Math.floor((1024 * 1024 - 30) / 3));
    await expect(client.request('tools/call', { data })).rejects.toMatchObject({ code: 'REQUEST_TOO_LARGE', stage: 'not_sent' });
    expect(frames).toHaveLength(1);
    expect(client.socket.destroy).not.toHaveBeenCalled();
    client.handleData(JSON.stringify({ version: 1, id: JSON.parse(frames[0]).id, ok: true, result: { tools: [] } }) + '\n');
    await expect(pending).resolves.toEqual({ tools: [] });
    client.close();
  });

  it('applies the larger response budget per frame even when replies arrive in one chunk', async () => {
    const client = new LoopbackClient({ port: 43123, token: TOKEN });
    const frames = [];
    client.socket = { destroyed: false, write: (frame) => frames.push(JSON.parse(frame)), destroy: vi.fn() };
    const pending = Promise.all([client.request('tools/call', {}), client.request('tools/call', {})]);
    await Promise.resolve();
    const result = 'x'.repeat(2_200_000);
    const chunk = frames.map(({ id }) => JSON.stringify({ version: 1, id, ok: true, result }) + '\n').join('');
    client.handleData(chunk.slice(0, 123));
    client.handleData(chunk.slice(123));
    await expect(pending).resolves.toEqual([result, result]);
    client.close();
  });

  it('preserves connection-level and request rejection codes without raw bridge messages', async () => {
    for (const code of ['MCP_CLIENT_LIMIT_REACHED', 'MCP_AUTH_FAILED', 'MCP_REQUEST_LIMIT_REACHED']) {
      const client = new LoopbackClient({ port: 43123, token: TOKEN });
      client.socket = { destroyed: false, destroy: vi.fn(), write: (frame) => {
        const id = code === 'MCP_CLIENT_LIMIT_REACHED' ? 'connect' : JSON.parse(frame).id;
        client.handleData(JSON.stringify({ version: 1, id, ok: false, error: { code, message: TOKEN } }) + '\n');
      } };
      const request = client.request('tools/list', {});
      await expect(request).rejects.toMatchObject({ code, stage: 'rejected' });
      await expect(request).rejects.not.toThrow(TOKEN);
      client.close();
    }
  });
});
