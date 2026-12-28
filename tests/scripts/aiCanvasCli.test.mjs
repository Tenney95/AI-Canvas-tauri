/** CLI 信封、取消和发现合同；不启动应用或调用模型。 */
import { Readable } from 'node:stream';
import { describe, it, expect, vi } from 'vitest';
import { parseCli, parseEnvelope, readEnvelope, executeCli, operationOutcome, bindShortcut, cliOutcome } from '../../scripts/ai-canvas-cli.mjs';

const env = { AI_CANVAS_MCP_PORT: '49231', AI_CANVAS_MCP_TOKEN: 'a'.repeat(64) };

describe('AI Canvas thin CLI', () => {
  it('keeps the transport loopback-only and credentials out of argv', () => {
    expect(parseCli(['status'], env)).toMatchObject({ port: 49231, command: 'status' });
    expect(() => parseCli(['status', '--host', 'example.com'], env)).toThrow();
    expect(() => parseCli(['status', '--token', env.AI_CANVAS_MCP_TOKEN], env)).toThrow();
    expect(() => parseCli(['status'], { ...env, AI_CANVAS_MCP_TOKEN: 'bad' })).toThrow();
    expect(parseCli(['--help'], {})).toEqual({ help: true });
  });

  it('discovers schemas without reconstructing business tool definitions', async () => {
    const options = parseCli(['tools', 'search', '本集大纲', '--offset', '5', '--detail', 'schema'], env);
    const client = { request: vi.fn().mockResolvedValue({ content: [] }) };
    const controller = new AbortController();
    await executeCli(options, client, undefined, controller.signal);
    expect(client.request).toHaveBeenCalledWith('tools/call', { name: 'tools_search', arguments: { query: '本集大纲', offset: 5, detail: 'schema' } }, { signal: controller.signal });
    expect(() => parseCli(['tools', 'describe', 'a', 'b', 'c', 'd'], env)).toThrow();
  });

  it('preserves the original operation key and project guard in the envelope', async () => {
    const input = { name: 'canvas_update', arguments: { nodeId: 'n1' }, expectedProjectId: 'p1', expectedRevision: 12, operationKey: 'intent:123' };
    const envelope = parseEnvelope(JSON.stringify(input));
    const client = { request: vi.fn().mockRejectedValue(new Error('disconnect')) };
    await expect(executeCli(parseCli(['call'], env), client, envelope)).rejects.toThrow('disconnect');
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(client.request.mock.calls[0][1]).toEqual({ name: 'tools_call', arguments: input });
    const receipt = parseCli(['operation', 'get', input.operationKey, '--project-id', 'p1'], env);
    expect(receipt.request.params.arguments).toEqual({ name: 'mcp_operation_get', arguments: { operationKey: 'intent:123', legacyProjectId: 'p1' } });
  });

  it('rejects invalid UTF-8, oversized input and misplaced envelope fields', async () => {
    await expect(readEnvelope(Readable.from([Buffer.from([0xff])]))).rejects.toThrow('UTF-8');
    await expect(readEnvelope(Readable.from([Buffer.alloc(1024 * 1024 + 1)]))).rejects.toThrow('1 MiB');
    expect(() => parseEnvelope('{"name":"x","arguments":{},"cwd":"secret"}')).toThrow();
    expect(() => parseEnvelope('{"name":"x","arguments":{},"expectedRevision":1}')).toThrow();
    expect(() => parseEnvelope('{"name":"tools_call","arguments":{}}')).toThrow();
    expect(await readEnvelope(Readable.from([Buffer.from('\uFEFF{"name":"canvas_query","arguments":{}}')]))).toEqual({ name: 'canvas_query', arguments: {} });
  });

  it('distinguishes a successful query from a finished operation without changing default exit codes', () => {
    const query = parseCli(['operation', 'get', 'key', '--require-succeeded', '--project-id', 'a'], env);
    expect(query.requireSucceeded).toBe(true);
    expect(() => parseCli(['status', '--require-succeeded'], env)).toThrow();
    for (const status of ['running', 'not_started', 'unknown', 'partial', 'failed', 'succeeded']) {
      const result = { isError: false, content: [{ type: 'text', text: JSON.stringify({ operation: { operationId: 'op', status } }) }] };
      expect(operationOutcome(result, false)).toMatchObject({ output: { operationStatus: status }, exitCode: 0 });
      expect(operationOutcome(result, true).exitCode).toBe(status === 'succeeded' ? 0 : 3);
    }
    expect(operationOutcome({ isError: false }, true).exitCode).toBe(3);
    expect(operationOutcome({ isError: true }, true).exitCode).toBe(2);
  });

  it('passes cancellation without retrying the request', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(readEnvelope(Readable.from([]), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    const client = { request: vi.fn().mockRejectedValue(new DOMException('Aborted', 'AbortError')) };
    await expect(executeCli(parseCli(['status'], env), client, undefined, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it.each([
    { kind: 'global', schemaVersion: 2, modelGeneration: 0, runtimeEpoch: 'runtime-1', catalogRevision: 4 },
    { kind: 'project', schemaVersion: 2, modelGeneration: 0, runtimeEpoch: 'runtime-1', projectId: 'owner', projectEpoch: 2 },
    { kind: 'episode', schemaVersion: 2, modelGeneration: 0, runtimeEpoch: 'runtime-1', projectId: 'owner', projectEpoch: 2, episodeId: 'episode-a', episodeRevision: 3 },
    { kind: 'episode', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'runtime-1', projectId: 'owner', projectEpoch: 2, episodeId: 'episode-a', episodeRevision: 3, episodeContentRevision: 0 },
    { kind: 'canvas', schemaVersion: 2, modelGeneration: 0, runtimeEpoch: 'runtime-1', projectId: 'owner', projectEpoch: 2, canvasId: 'canvas-a', episodeId: null, canvasEpoch: 3, canvasRevision: 9 },
  ])('passes the original $kind context across separate connections without discovering or refreshing it', async (expectedContext) => {
    const input = { schemaVersion: 2, name: 'project_save', arguments: {}, expectedContext };
    const parsed = parseEnvelope(JSON.stringify(input));
    for (const response of [{ content: [] }, { isError: true, content: [{ type: 'text', text: '{"errorCode":"CONTEXT_REFRESH_REQUIRED"}' }] }]) {
      const client = { request: vi.fn().mockResolvedValue(response) };
      expect(await executeCli(parseCli(['call'], env), client, parsed)).toBe(response);
      expect(client.request).toHaveBeenCalledTimes(1);
      expect(client.request).toHaveBeenCalledWith('tools/call', { name: 'tools_call', arguments: input }, { signal: undefined });
    }
    expect(parsed).toEqual(input);
  });

  it('rejects future, mixed and malformed typed contexts without guessing an owner', () => {
    const expectedContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 0, projectId: 'owner', projectEpoch: 0,
      canvasId: 'old-canvas', episodeId: null, canvasEpoch: 0, canvasRevision: 1 };
    const input = { schemaVersion: 2, name: 'canvas_query', arguments: {}, expectedContext };
    for (const changed of [{ ...input, schemaVersion: 3 }, { ...input, expectedProjectId: 'old-canvas' },
      { ...input, schemaVersion: undefined }, { ...input, expectedContext: { ...expectedContext, alias: 'owner' } },
      { ...input, expectedContext: { ...expectedContext, episodeId: undefined } },
      { ...input, expectedContext: { ...expectedContext, runtimeEpoch: 'bad/path' } }]) {
      expect(() => parseEnvelope(JSON.stringify(changed))).toThrow();
    }
    const receipt = parseCli(['operation', 'get', 'original-key', '--project-id', 'deleted-canvas', '--audit-scope', 'deleted-target'], env);
    expect(receipt.request.params.arguments.arguments).toEqual({ operationKey: 'original-key', legacyProjectId: 'deleted-canvas', auditScope: 'deleted-target' });
  });
});

const canvas = { schemaVersion: 2, kind: 'canvas', modelGeneration: 1, runtimeEpoch: 'app-1', projectId: 'series',
  projectEpoch: 2, episodeId: 'ep1', canvasId: 'c1', canvasEpoch: 2, canvasRevision: 7 };
const project = { schemaVersion: 2, kind: 'project', modelGeneration: 1, runtimeEpoch: 'app-1', projectId: 'series', projectEpoch: 2 };
const text = (value) => ({ type: 'text', text: JSON.stringify(value) });
const success = (data, expectedContext) => ({ isError: false, content: [text(data), ...(expectedContext ? [text({ expectedContext })] : [])] });
const operation = (status, more = {}) => success({ operation: { operationId: 'intent-one', status, ...more } });
const hash = 'c'.repeat(64);

describe('AI Canvas CLI commands', () => {
  it('reports exposed entry points separately from currently callable tools', async () => {
    const tools = [{ name: 'tools_call', inputSchema: { properties: { schemaVersion: { enum: [2] }, expectedContext: {} } } },
      { name: 'tools_search' }, { name: 'tools_describe' }];
    const client = { request: vi.fn().mockResolvedValueOnce({ tools }).mockResolvedValueOnce(success({ total: 170, categories: [{}] }, canvas)) };
    expect(await executeCli(parseCli(['doctor'], env), client)).toMatchObject({ available: true, toolCount: 3, exposedToolCount: 3,
      businessToolCount: 170, supportsContextV2: true, exposure: 'compact', scope: 'canvas' });
    expect(client.request.mock.calls.map((args) => args[1])).toEqual([{}, { name: 'tools_search', arguments: {} }]);
    client.request.mockResolvedValueOnce({ tools: [] });
    expect(await executeCli(parseCli(['doctor'], env), client)).toMatchObject({ isError: true, errorCode: 'MISSING_ENTRY_POINTS' });
    client.request.mockResolvedValueOnce({});
    await expect(executeCli(parseCli(['status'], env), client)).rejects.toMatchObject({ code: 'MCP_PROTOCOL_ERROR' });
  });

  it.each([
    [['project', 'list', '--limit', '100', '--offset', '5'], 'project_list', { limit: 100, offset: 5 }],
    [['task', 'list'], 'agent_task_list', { limit: 50 }],
    [['task', 'get', 'task1'], 'agent_task_get', { taskId: 'task1' }],
    [['canvas', 'inspect', '--detail', '--name', '段落', '--offset', '10'], 'canvas_query', { detail: true, name: '段落', offset: 10 }],
    [['node', 'get', 'n1', 'n2'], 'canvas_query', { nodeIds: ['n1', 'n2'], detail: true, limit: 2 }],
  ])('maps %j to a single typed host call', async (args, name, input) => {
    const client = { request: vi.fn().mockResolvedValue(success({}, canvas)) };
    await executeCli(parseCli([...args, '--json', '--pretty'], env), client);
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(client.request.mock.calls[0][1]).toEqual({ name: 'tools_call', arguments: { schemaVersion: 2, name, arguments: input } });
  });

  it('requires the exact context kind for each shortcut, without pre-reading a newer one', async () => {
    const open = parseCli(['project', 'open', 'project-id', '--context', '-'], env);
    const global = { schemaVersion: 2, kind: 'global', modelGeneration: 1, runtimeEpoch: 'app-1', catalogRevision: 7 };
    expect(bindShortcut(open, success({}, global))).toEqual({ schemaVersion: 2, name: 'project_open', arguments: { projectId: 'project-id' }, expectedContext: global });
    expect(() => bindShortcut(open, canvas)).toThrow();
    const generate = parseCli(['generate', 'n1', 'n2', '--context', '-', '--operation-key', 'generation.1'], env);
    expect(() => bindShortcut(generate, success({ nodes: [{ id: 'n1' }] }, canvas))).toThrow('未命中');
    const client = { request: vi.fn().mockRejectedValue(new Error('disconnect')) };
    await expect(executeCli(generate, client)).rejects.toThrow();
    expect(client.request).not.toHaveBeenCalled();
    await expect(executeCli(generate, client, bindShortcut(generate, canvas))).rejects.toThrow('disconnect');
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(client.request.mock.calls[0][1].arguments).toEqual({ schemaVersion: 2, name: 'canvas_run_nodes',
      arguments: { nodeIds: ['n1', 'n2'] }, operationKey: 'generation.1', expectedContext: canvas });
  });

  it('binds a single update to the returned node hash and refuses inconsistent inputs', () => {
    const update = parseCli(['node', 'update', 'n1', '--context', 'snapshot.json', '--operation-key', 'update.1'], env);
    const data = { nodes: [{ id: 'n1', nodeHash: hash }] };
    for (const previous of [success(data, canvas), { data, expectedContext: canvas }]) {
      expect(bindShortcut(update, previous, { label: '新标题' })).toEqual({ schemaVersion: 2, name: 'canvas_update_nodes',
        operationKey: 'update.1', expectedContext: canvas, arguments: { updates: [{ nodeId: 'n1', patch: { label: '新标题', expectedNodeHash: hash } }] } });
      expect(() => bindShortcut(update, previous, { label: '新标题', expectedNodeHash: 'a'.repeat(64) })).toThrow();
    }
    expect(bindShortcut(update, canvas, { label: '新标题', expectedNodeHash: hash }).expectedContext).toBe(canvas);
    expect(() => bindShortcut(update, canvas, { label: '新标题' })).toThrow();
    expect(() => bindShortcut(update, success({ nodes: [] }, canvas), { label: '新标题', expectedNodeHash: hash })).toThrow();
    expect(() => bindShortcut(update, { isError: true, expectedContext: canvas }, { label: '新标题' })).toThrow();
  });

  it('rejects missing, excessive and misplaced arguments before opening the bridge', () => {
    for (const args of [
      ['node', 'get'], ['node', 'get', 'n', 'n'], ['project', 'open', 'a'], ['task', 'list', '--limit', '101'],
      ['node', 'update', 'a', '--context', '-', '--operation-key', 'k'], ['generate', 'n', '--context', '-'],
      ['node', 'get', ...Array.from({ length: 51 }, (_, i) => String(i))],
      ['generate', '1', '2', '3', '4', '5', '6', '--context', '-', '--operation-key', 'k'],
      ['tools', 'describe', '--batch', ...Array.from({ length: 25 }, (_, i) => String(i))],
      ['task', 'get', 't', '--progress'], ['operation', 'wait', 'k'], ['task', 'wait', 't', '--interval-ms', '0'],
      ['call', '--select', 'data.nodes[0]'], ['canvas', 'inspect', '--limit', '51'], ['status', '--pretty', '--pretty'],
    ]) expect(() => parseCli(args, env)).toThrow();
  });

  it('reads complete schema batches in order and rejects mixed snapshots', async () => {
    const options = parseCli(['tools', 'describe', '--batch', 'a', 'b', 'c', 'd', 'a'], env);
    const reply = (names, context) => success({ tools: names.map((name) => ({ name, inputSchema: {} })) }, context);
    const client = { request: vi.fn().mockResolvedValueOnce(reply(['a', 'b', 'c'], canvas)).mockResolvedValueOnce(reply(['d'], canvas)) };
    expect((await executeCli(options, client)).data.tools.map((item) => item.name)).toEqual(['a', 'b', 'c', 'd']);
    expect(client.request.mock.calls.map((args) => args[1].arguments.names)).toEqual([['a', 'b', 'c'], ['d']]);
    client.request.mockResolvedValueOnce(reply(['a', 'b', 'c'], canvas)).mockResolvedValueOnce(reply(['d'], project));
    await expect(executeCli(options, client)).rejects.toMatchObject({ code: 'CONTEXT_REFRESH_REQUIRED' });
  });

  it('supports data and context selectors while preserving failures and raw mixed content', () => {
    const result = success({ nodes: [{ id: 'n1' }] }, canvas);
    const select = (key) => parseCli(['node', 'get', 'n1', '--select', key], env);
    expect(cliOutcome(select('data.nodes.0.id'), result)).toEqual({ output: 'n1', exitCode: 0 });
    expect(cliOutcome(select('expectedContext'), result).output).toEqual(canvas);
    expect(() => cliOutcome(select('data.constructor'), result)).toThrow(expect.objectContaining({ stage: 'received' }));
    expect(cliOutcome(select('data.missing'), { ...result, isError: true })).toMatchObject({ output: { isError: true }, exitCode: 2 });
    const image = { type: 'image', data: 'YWJj' };
    const raw = { content: [image, ...result.content] };
    expect(cliOutcome(parseCli(['call'], env), raw).output).toBe(raw);
    const receipt = success({ operation: { operationId: 'op', status: 'succeeded', requiresReadVerification: true } }, canvas);
    expect(operationOutcome(receipt, true).exitCode).toBe(3);
    expect(operationOutcome(operation('succeeded', { requiresReadVerification: 'false' }), true).exitCode).toBe(3);
  });

  it('waits using only the original read and exits on a non-verifiable receipt', async () => {
    const options = parseCli(['operation', 'wait', 'k', '--project-id', 'original', '--interval-ms', '100'], env);
    const client = { request: vi.fn().mockResolvedValueOnce(operation('running')).mockResolvedValueOnce(operation('partial')) };
    const result = await executeCli(options, client);
    expect(cliOutcome(options, result)).toMatchObject({ output: { operationStatus: 'partial', requiresReadVerification: true }, exitCode: 3 });
    expect(client.request).toHaveBeenCalledTimes(2);
    for (const [, params] of client.request.mock.calls) {
      expect(params.arguments).toEqual({ name: 'mcp_operation_get', arguments: { operationKey: 'k', legacyProjectId: 'original' } });
    }
  });

  it('ends waits at user decisions, preserves project binding, and returns the last state on timeout', async () => {
    const options = parseCli(['task', 'wait', 't', '--interval-ms', '100'], env);
    const task = (status) => success({ task: { id: 't', status } }, project);
    const client = { request: vi.fn().mockResolvedValueOnce(task('running')).mockResolvedValueOnce(task('waiting_approval')) };
    const result = await executeCli(options, client);
    expect(cliOutcome(options, result, options.request.params.arguments)).toMatchObject({ output: { data: { task: { status: 'waiting_approval' } } }, exitCode: 3 });
    expect(client.request.mock.calls[1][1].arguments).toEqual({ schemaVersion: 2, expectedContext: project, name: 'agent_task_get',
      arguments: { taskId: 't', waitMs: 100 } });
    const timed = parseCli(['task', 'wait', 't', '--timeout-ms', '100'], env);
    client.request.mockResolvedValue(task('running'));
    expect(await executeCli(timed, client)).toMatchObject({ timedOut: true });
    expect(client.request).toHaveBeenCalledTimes(3);
  });

  it('keeps the last result when the final timer wakes a fraction of a millisecond early', async () => {
    const options = parseCli(['task', 'wait', 't', '--timeout-ms', '100'], env);
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const client = { request: vi.fn(async () => {
      elapsed = elapsed ? 100 : 99.75;
      return success({ task: { id: 't', status: 'running' } }, project);
    }) };
    try {
      const result = await executeCli(options, client);
      expect(result).toMatchObject({ timedOut: true });
      expect(client.request).toHaveBeenCalledTimes(1);
    } finally { clock.mockRestore(); }
  });

  it('long polls immediately after the initial progress report, even with a short deadline', async () => {
    const task = (status) => success({ task: { id: 't', status, steps: [{ status: 'succeeded', title: 'hidden' }] } }, project);
    const client = { request: vi.fn().mockResolvedValueOnce(task('running')).mockResolvedValueOnce(task('completed')) };
    const options = parseCli(['task', 'wait', 't', '--timeout-ms', '500', '--progress'], env);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const result = await executeCli(options, client);
      expect(cliOutcome(options, result).exitCode).toBe(0);
      const waits = client.request.mock.calls.map(([, params]) => params.arguments.arguments.waitMs);
      expect(waits[0]).toBe(1);
      expect(waits[1]).toBeGreaterThan(1);
      expect(waits[1]).toBeLessThan(500);
      expect(stderr.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
        { type: 'task', status: 'running', total: 1, succeeded: 1 },
        { type: 'task', status: 'completed', total: 1, succeeded: 1 },
      ]);
    } finally { stderr.mockRestore(); }
  });

  it('bounds the default long poll and refuses a changed task identity', async () => {
    const client = { request: vi.fn().mockResolvedValueOnce(success({ task: { id: 'other', status: 'completed' } }, project)) };
    await expect(executeCli(parseCli(['task', 'wait', 't'], env), client)).rejects.toMatchObject({ code: 'MCP_PROTOCOL_ERROR' });
    expect(client.request.mock.calls[0][1].arguments.arguments.waitMs).toBe(30_000);
  });
});
