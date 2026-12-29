/** 独立 Node 进程连接临时回环端口。主窗口使用测试 Store 和内存 IndexedDB。 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isDirectExecution } from '../../scripts/ai-canvas-loopback.mjs';
import { handleMcpBridgeRequest } from '../../src/services/mcp/mcpControlService';
import { useAppStore } from '../../src/store/useAppStore';
import { ensureAgentToolsRegistered, resetAgentToolsRegistrationForTests } from '../../src/services/chat/tools';
import { clearAgentToolRegistryForTests } from '../../src/services/chat/toolRegistry';

const source = fileURLToPath(new URL('../../scripts/ai-canvas-cli.mjs', import.meta.url));
const token = 'ab'.repeat(32);
const projectId = 'cli-fixture';
const clients = new Set();
let folder;
let server;
let env;
let requests;
let reply;

function mockBridge(socket, expectTimeoutReset = false) {
  clients.add(socket);
  socket.on('close', () => clients.delete(socket));
  socket.on('error', () => socket.destroy());
  const incoming = createInterface({ input: socket });
  // On Windows readline forwards the socket error even when the socket itself handles it.
  if (expectTimeoutReset) incoming.on('error', (error) => {
    if (error.code !== 'ECONNRESET') throw error;
    incoming.close();
  });
  incoming.on('line', async (line) => {
    const { version, id, method, params, token: auth } = JSON.parse(line);
    const frame = { version: 1, id };
    requests.push({ method, params });
    if (auth !== token || version !== 1) {
      socket.end(JSON.stringify({ ...frame, ok: false, error: { code: 'MCP_AUTH_FAILED', message: 'private-' + auth } }) + '\n');
      return;
    }
    try {
      const result = await reply({ sessionId: 'cli-bridge', requestId: id, method, params });
      if (!socket.destroyed) socket.write(JSON.stringify({ ...frame, ok: true, result }) + '\n');
    } catch {
      socket.end(JSON.stringify({ ...frame, ok: false, error: { code: 'MCP_FRONTEND_ERROR' } }) + '\n');
    }
  });
}

beforeEach(async () => {
  resetAgentToolsRegistrationForTests();
  clearAgentToolRegistryForTests();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: projectId, projectLoadStatus: 'ready',
    projects: [{ id: projectId, name: '本机测试', createdAt: 1, updatedAt: 1 }],
    nodes: ['n1', 'n2'].map((id, index) => ({ id, type: 'ai-text', position: { x: 400 * index, y: 0 },
      data: { label: '文本' + (index + 1), type: 'ai-text', prompt: '示例', status: 'idle' } })) });
  ensureAgentToolsRegistered();
  requests = [];
  reply = handleMcpBridgeRequest;
  folder = await mkdtemp(join(tmpdir(), 'canvas-cli-'));
  await copyFile(new URL('../../src-tauri/resources/ai-canvas-cli.mjs', import.meta.url), join(folder, 'ai-canvas-cli.mjs'));
  server = net.createServer(mockBridge);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  env = { AI_CANVAS_MCP_PORT: String(server.address().port), AI_CANVAS_MCP_TOKEN: token };
});

afterEach(async () => {
  for (const client of clients) client.destroy();
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  resetAgentToolsRegistrationForTests();
  clearAgentToolRegistryForTests();
  if (folder) await rm(folder, { recursive: true, force: true });
});

async function cli(args, { input, entry = 'ai-canvas-cli.mjs', environment = env, leaveInputOpen = false } = {}) {
  const child = spawn(process.execPath, [entry, ...args], { cwd: folder, env: environment, timeout: 4000 });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  if (!leaveInputOpen) child.stdin.end(input);
  const [code, signal] = await once(child, 'close');
  expect(signal).toBeNull();
  expect(stdout + stderr).not.toContain(token);
  return { code, stdout, stderr, output: stdout ? JSON.parse(stdout) : undefined };
}

describe('CLI and stdio bundles over local TCP', () => {
  it('resolves linked entries on Node without import.meta.main and fails closed on missing paths', async () => {
    const link = join(folder, 'alias');
    await symlink(dirname(source), link, 'junction');
    const entry = join(link, 'ai-canvas-cli.mjs');
    const url = pathToFileURL(source).href;
    expect(isDirectExecution({ url }, entry)).toBe(true);
    expect(isDirectExecution({ url: pathToFileURL(entry).href }, entry)).toBe(true);
    expect(isDirectExecution({ url }, undefined)).toBe(false);
    const missing = join(folder, 'missing.mjs');
    expect(isDirectExecution({ url }, missing)).toBe(false);
    expect(isDirectExecution({ url: pathToFileURL(missing).href }, missing)).toBe(false);
    expect(isDirectExecution({ url: url + '?import' }, entry)).toBe(false);
    expect(isDirectExecution({ url, main: false }, entry)).toBe(false);
  });

  it.each(['cli', 'mcp'])('runs %s through a directory link and stays silent on import', async (name) => {
    const link = join(folder, '脚本 # 目录');
    await symlink(dirname(source), link, 'junction');
    const entry = join(link, 'ai-canvas-' + name + '.mjs');
    if (name === 'cli') {
      const result = await cli(['doctor', '--json'], { entry });
      expect(result).toMatchObject({ code: 0, stderr: '', output: { scope: 'canvas' } });
    } else {
      const result = await cli(['--port', '0'], { entry });
      expect(result).toMatchObject({ code: 1, stdout: '' });
      expect(result.stderr).toContain('会话端口');
    }
    const imported = await cli(['-e', 'await import(process.argv[1])', pathToFileURL(entry).href],
      { entry: '--input-type=module' });
    expect(imported).toMatchObject({ code: 0, stdout: '', stderr: '' });
  });

  it('reads the real registry from the source CLI and the isolated bundle', async () => {
    for (const entry of [source, 'ai-canvas-cli.mjs']) {
      const result = await cli(['doctor', '--json', '--pretty'], { entry });
      expect(result).toMatchObject({ code: 0, stderr: '', output: { exposedToolCount: 3, exposure: 'compact',
        supportsContextV2: true, scope: 'canvas' } });
      expect(result.output.businessToolCount).toBeGreaterThan(3);
      expect(result.stdout).toContain('\n  "');
    }
    const batch = await cli(['tools', 'describe', '--batch', 'project_list', 'project_open', 'canvas_query', 'canvas_update_nodes']);
    expect(batch.output.data.tools).toHaveLength(4);
    expect(batch.output.data.tools.at(-1).context).toMatchObject({ readFirst: 'canvas_query', supportsOperationKey: true });
    expect(requests.filter(({ params }) => params.name === 'tools_describe')).toHaveLength(2);
    const projects = await cli(['project', 'list', '--select', 'data.projects.0.id']);
    expect(projects).toMatchObject({ code: 0, output: projectId });
  });

  it('opens only the selected project from a current startup list across independent CLI processes', async () => {
    const switches = [];
    useAppStore.setState({ currentProjectId: null, switchProject: async (id) => {
      switches.push(id);
      useAppStore.setState({ currentProjectId: id, projectLoadStatus: 'ready' });
      return id;
    } });
    const first = await cli(['project', 'list']);
    expect(first).toMatchObject({ code: 0, output: { data: { currentProjectId: null }, expectedContext: { kind: 'global' } } });
    useAppStore.setState((state) => ({ projects: state.projects.map((item) => ({ ...item, name: '手工改名' })) }));
    const args = ['project', 'open', projectId, '--context', '-'];
    const stale = await cli(args, { input: first.stdout });
    expect(stale.code).toBe(2);
    expect(stale.stdout).toContain('CONTEXT_REFRESH_REQUIRED');
    expect(switches).toEqual([]);
    const current = await cli(['project', 'list', '--select', 'expectedContext']);
    const opened = await cli(args, { input: current.stdout });
    expect(opened).toMatchObject({ code: 0, output: { data: { currentProjectId: projectId } } });
    expect(switches).toEqual([projectId]);
    expect(await cli(['canvas', 'inspect', '--select', 'expectedContext.kind'])).toMatchObject({ code: 0, output: 'canvas' });
  });

  it('passes a generation intent once to a stub and preserves partial status for strict callers', async () => {
    const snapshot = await cli(['node', 'get', 'n1', 'n2']);
    const calls = [];
    reply = async (request) => {
      calls.push(request.params.arguments);
      return { isError: false, content: [
        { type: 'text', text: '{"accepted":true}' },
        { type: 'text', text: JSON.stringify({ operation: { operationId: 'simulated', status: 'partial', requiresReadVerification: true } }) },
      ] };
    };
    const result = await cli(['generate', 'n1', 'n2', '--context', '-', '--operation-key', 'mock.generation', '--require-succeeded'],
      { input: snapshot.stdout });
    expect(result).toMatchObject({ code: 3, output: { operationStatus: 'partial', requiresReadVerification: true } });
    expect(calls).toEqual([{ schemaVersion: 2, name: 'canvas_run_nodes', arguments: { nodeIds: ['n1', 'n2'] },
      expectedContext: snapshot.output.expectedContext, operationKey: 'mock.generation' }]);
  });

  it('reads, updates, verifies a real text node and audits the same operation without submitting a second write', async () => {
    const before = await cli(['node', 'get', 'n1', 'n2']);
    expect(before.output.data.nodes.map((node) => node.id)).toEqual(['n1', 'n2']);
    expect(before.output.data.nodes[0].nodeHash).toMatch(/^[0-9a-f]{64}$/);
    await writeFile(join(folder, 'read.json'), before.stdout, 'utf8');
    const update = await cli(['node', 'update', 'n1', '--context', 'read.json', '--operation-key', 'cli.edit.1', '--require-succeeded'],
      { input: JSON.stringify({ label: '已校对' }) });
    expect(update).toMatchObject({ code: 0, output: { isError: false, operationStatus: 'succeeded', requiresReadVerification: false } });
    const after = await cli(['canvas', 'inspect', '--name', '已校对', '--select', 'data.nodes.0.id']);
    expect(after).toMatchObject({ code: 0, output: 'n1' });
    expect(useAppStore.getState().nodes[1].data.label).toBe('文本2');
    const count = useAppStore.getState().agentTasks.length;
    const audit = await cli(['operation', 'wait', 'cli.edit.1', '--project-id', projectId, '--progress', '--select', 'operation.status']);
    expect(audit).toMatchObject({ code: 0, output: 'succeeded' });
    expect(JSON.parse(audit.stderr)).toEqual({ type: 'operation', status: 'succeeded', total: 1, succeeded: 1 });
    expect(useAppStore.getState().agentTasks).toHaveLength(count);
    expect(requests.filter(({ params }) => params.arguments?.name === 'canvas_update_nodes')).toHaveLength(1);
    const conflict = await cli(['node', 'update', 'n1', '--context', 'read.json', '--operation-key', 'cli.edit.2'],
      { input: '{"label":"过期改动"}' });
    expect(conflict).toMatchObject({ code: 2, output: { isError: true } });
    expect(useAppStore.getState().nodes[0].data.label).toBe('已校对');
  });

  it('starts the standalone stdio adapter and serves a typed read via the SDK', async () => {
    await copyFile(new URL('../../src-tauri/resources/ai-canvas-mcp.mjs', import.meta.url), join(folder, 'ai-canvas-mcp.mjs'));
    const client = new Client({ name: 'cli-bundle-test', version: '1.0.0' });
    const transport = new StdioClientTransport({ command: process.execPath, cwd: folder, env, stderr: 'pipe',
      args: ['ai-canvas-mcp.mjs', '--port', env.AI_CANVAS_MCP_PORT] });
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['tools_search', 'tools_describe', 'tools_call']);
      const result = await client.callTool({ name: 'tools_call', arguments: { schemaVersion: 2, name: 'canvas_query', arguments: {} } });
      expect(JSON.parse(result.content[0].text).nodeCount).toBe(2);
      expect(JSON.parse(result.content.at(-1).text).expectedContext.kind).toBe('canvas');
    } finally { await client.close(); }
  });

  it('keeps invalid files and errors out of diagnostics and never retries auth failures', async () => {
    const invalid = await cli(['call', '--file', join(folder, 'private-fixture.json')]);
    expect(invalid.code).toBe(1);
    expect(JSON.parse(invalid.stderr)).toMatchObject({ error: 'INPUT_UNREADABLE', stage: 'not_sent' });
    expect(invalid.stderr).not.toContain('private-fixture');
    expect(requests).toHaveLength(0);
    const badToken = 'cd'.repeat(32);
    const denied = await cli(['doctor'], { environment: { ...env, AI_CANVAS_MCP_TOKEN: badToken } });
    expect(denied.code).toBe(1);
    expect(JSON.parse(denied.stderr)).toMatchObject({ error: 'MCP_AUTH_FAILED', stage: 'rejected' });
    expect(denied.stderr).not.toContain(badToken);
    expect(requests).toHaveLength(1);
  });

  it('times out an unfinished stdin input before connecting to the bridge', async () => {
    const result = await cli(['call', '--timeout-ms', '150'], { leaveInputOpen: true });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({ error: 'INPUT_TIMEOUT', stage: 'not_sent' });
    expect(requests).toHaveLength(0);
  });

  it('reports a sent request as unknown and only cancels it when the host misses the deadline', async () => {
    server.off('connection', mockBridge);
    server.on('connection', (socket) => mockBridge(socket, true));
    let release;
    const delayed = new Promise((resolve) => { release = resolve; });
    reply = ({ method }) => method === 'requests/cancel' ? { cancelled: true } : delayed;
    try {
      const result = await cli(['call', '--timeout-ms', '300'], { input: JSON.stringify({
        name: 'mock_write', arguments: { value: 'hidden-value' }, operationKey: 'same-intent',
      }) });
      expect(result).toMatchObject({ code: 1, stdout: '' });
      expect(JSON.parse(result.stderr)).toMatchObject({ error: 'MCP_RESPONSE_TIMEOUT', stage: 'unknown' });
      expect(result.stderr).not.toContain('hidden-value');
      expect(requests.map(({ method }) => method)).toEqual(['tools/call', 'requests/cancel']);
    } finally { release({ isError: false, content: [] }); }
  });

  it('waits for the real host task, keeps progress private, and completes within a single interval', async () => {
    const store = useAppStore.getState();
    const task = store.createAgentTask({ projectId, conversationId: 'conv-cli', userMessageId: 'u',
      mode: 'autonomous', goal: 'hidden-task-text' });
    store.updateAgentTask(task.id, { status: 'running' });
    const waitCalls = [];
    reply = async (request) => {
      const waitMs = request.params.arguments?.arguments?.waitMs;
      if (waitMs) waitCalls.push(waitMs);
      if (waitCalls.length === 2) setTimeout(() => store.updateAgentTask(task.id, { status: 'completed' }), 20);
      return handleMcpBridgeRequest(request);
    };
    const result = await cli(['task', 'wait', task.id, '--timeout-ms', '1500', '--progress', '--select', 'data.task.status']);
    expect(result).toMatchObject({ code: 0, output: 'completed' });
    expect(result.stderr).not.toContain('hidden-task-text');
    expect(result.stderr.trim().split('\n').map((line) => JSON.parse(line).status)).toEqual(['running', 'completed']);
    expect(waitCalls).toHaveLength(2);
    expect(waitCalls[0]).toBe(1);
    expect(waitCalls[1]).toBeLessThan(1500);
    expect(requests[1].params.arguments.expectedContext.kind).toBe('project');
  });

  it('preserves the last known state at timeout and does not run the target generator', async () => {
    reply = async () => ({ isError: false, content: [{ type: 'text', text: JSON.stringify({
      operation: { operationId: 'op', toolId: 'canvas_run_nodes', status: 'running' },
    }) }] });
    const result = await cli(['operation', 'wait', 'original', '--project-id', projectId, '--timeout-ms', '350', '--interval-ms', '100', '--progress']);
    expect(result).toMatchObject({ code: 3, output: { timedOut: true, operationStatus: 'running' } });
    expect(result.stderr.trim().split('\n')).toEqual(['{"type":"operation","status":"running"}']);
    expect(requests.length).toBeGreaterThan(0);
    for (const { params } of requests) expect(params.arguments).toEqual({ name: 'mcp_operation_get',
      arguments: { legacyProjectId: projectId, operationKey: 'original' } });
  });
});
