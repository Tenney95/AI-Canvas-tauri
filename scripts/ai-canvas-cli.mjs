#!/usr/bin/env node
/** AI Canvas 本机控制 CLI。只向既有控制桥发起调用，不启动或配置宿主。 */
import { createReadStream } from 'node:fs';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { LoopbackClient, LoopbackError, MAX_REQUEST_BYTES } from './ai-canvas-loopback.mjs';
import { HELP, CliInputError, callRequest, parseCli, parseEnvelope, parseJson } from './ai-canvas-cli-commands.mjs';
import { CliOutputError, cliDiagnostic, cliOutcome, contextFromInput, readContext, readData, readOperation, readTask } from './ai-canvas-cli-output.mjs';

export { CliInputError, parseCli, parseEnvelope, parseExpectedContext } from './ai-canvas-cli-commands.mjs';
export { cliOutcome, operationOutcome, readOperation } from './ai-canvas-cli-output.mjs';

/** 流式限制在分配完整输入前生效；不把读文件错误中的绝对路径输出到诊断。 */
export async function readEnvelope(stream, signal, parse = parseEnvelope) {
  const chunks = [];
  let bytes = 0;
  const abort = () => stream.destroy(new DOMException('Aborted', 'AbortError'));
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  signal?.addEventListener('abort', abort, { once: true });
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.byteLength;
      if (bytes > MAX_REQUEST_BYTES) throw new CliInputError('JSON 输入超过 1 MiB', 'REQUEST_TOO_LARGE');
      chunks.push(buffer);
    }
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
    catch (cause) { throw new CliInputError('输入必须使用 UTF-8 编码', 'INVALID_UTF8', cause); }
    return parse(text);
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

async function readInput(file, signal, parse) {
  const fromFile = file && file !== '-';
  if (!fromFile && process.stdin.isTTY) throw new CliInputError('请从 stdin 或指定文件提供 JSON 输入');
  let stream;
  try {
    signal.throwIfAborted();
    stream = fromFile ? createReadStream(file) : process.stdin;
    return await readEnvelope(stream, signal, parse);
  }
  catch (cause) {
    if (signal.reason instanceof CliInputError) throw signal.reason;
    if (cause?.name === 'AbortError' || cause instanceof CliInputError) throw cause;
    throw new CliInputError('无法读取 JSON 输入文件', 'INPUT_UNREADABLE', cause);
  } finally { if (fromFile) stream?.destroy(); }
}

export function bindShortcut(options, previous, patch) {
  const expectedContext = contextFromInput(previous, options.contextKind);
  const envelope = { ...options.request.params.arguments, expectedContext };
  const nodes = (previous?.data ?? readData(previous))?.nodes;
  if (options.command === 'generate' && Array.isArray(nodes)
    && envelope.arguments.nodeIds.some((id) => !nodes.some((node) => node?.id === id))) {
    throw new CliInputError('本次生成包含上次读取未命中的节点，请核对目标', 'NODE_NOT_IN_SNAPSHOT');
  }
  if (options.nodeId) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).some((key) => key !== 'expectedNodeHash')) {
      throw new CliInputError('node update 需要单个节点的普通补丁对象');
    }
    const node = Array.isArray(nodes) ? nodes.find((item) => item?.id === options.nodeId) : undefined;
    const expectedNodeHash = node?.nodeHash ?? patch.expectedNodeHash;
    if (typeof expectedNodeHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedNodeHash)
      || (patch.expectedNodeHash !== undefined && patch.expectedNodeHash !== expectedNodeHash)
      || (Array.isArray(nodes) && !node)) {
      throw new CliInputError('请使用同一目标的 node get 详情或传入一致的 expectedNodeHash', 'NODE_HASH_REQUIRED');
    }
    envelope.arguments = { updates: [{ nodeId: options.nodeId, patch: { ...patch, expectedNodeHash } }] };
  }
  return envelope;
}

async function prepareEnvelope(options, signal) {
  if (options.command === 'call') {
    const envelope = await readInput(options.file, signal, parseEnvelope);
    if (options.requireSucceeded && envelope.operationKey === undefined && envelope.name !== 'mcp_operation_get') {
      throw new CliInputError('--require-succeeded 需要操作回执');
    }
    return envelope;
  }
  if (options.contextFile) {
    const previous = await readInput(options.contextFile, signal, parseJson);
    const patch = options.nodeId ? await readInput(options.file, signal, parseJson) : undefined;
    return bindShortcut(options, previous, patch);
  }
  if (options.shortcut) return options.request.params.arguments;
}

function status(result) {
  if (!Array.isArray(result?.tools) || !result.tools.every((tool) => typeof tool?.name === 'string' && tool.name)) {
    throw new LoopbackError('MCP_PROTOCOL_ERROR');
  }
  const exposed = new Map(result.tools.map((tool) => [tool.name, tool]));
  if (exposed.size !== result.tools.length) throw new LoopbackError('MCP_PROTOCOL_ERROR');
  const missing = ['tools_search', 'tools_describe', 'tools_call'].filter((name) => !exposed.has(name));
  const fields = exposed.get('tools_call')?.inputSchema?.properties;
  return {
    available: true, toolCount: result.tools.length, exposedToolCount: result.tools.length,
    exposure: missing.length ? 'incompatible' : exposed.size === 3 ? 'compact' : 'full',
    supportsContextV2: Boolean(fields?.expectedContext && Array.isArray(fields.schemaVersion?.enum) && fields.schemaVersion.enum.includes(2)),
    ...(missing.length ? { missing } : {}),
  };
}

async function doctor(request) {
  const info = status(await request('tools/list', {}));
  if (info.missing) return { ...info, isError: true, errorCode: 'MISSING_ENTRY_POINTS' };
  const response = await request('tools/call', { name: 'tools_search', arguments: {} });
  if (response?.isError) return response;
  const catalog = readData(response);
  if (!Number.isSafeInteger(catalog?.total) || catalog.total < 0 || !Array.isArray(catalog.categories)) {
    throw new LoopbackError('MCP_PROTOCOL_ERROR');
  }
  const scope = readContext(response)?.kind;
  return { ...info, businessToolCount: catalog.total, categoryCount: catalog.categories.length,
    ...(['global', 'project', 'episode', 'canvas'].includes(scope) ? { scope } : {}),
    ...(!info.supportsContextV2 ? { isError: true, errorCode: 'CONTEXT_V2_UNSUPPORTED' } : {}) };
}

async function describeBatch(names, request) {
  const tools = [];
  const hints = new Set();
  let expectedContext;
  for (let start = 0; start < names.length; start += 3) {
    const batch = names.slice(start, start + 3);
    const result = await request('tools/call', { name: 'tools_describe', arguments: { names: batch } });
    if (result?.isError) return result;
    const catalog = readData(result);
    const page = catalog?.tools;
    if (!Array.isArray(page) || page.length !== batch.length || page.some((tool, index) => tool?.name !== batch[index] || !tool.inputSchema)) {
      throw new LoopbackError('MCP_PROTOCOL_ERROR');
    }
    const context = readContext(result);
    if (start > 0 && !isDeepStrictEqual(expectedContext, context)) {
      throw new CliOutputError('CONTEXT_REFRESH_REQUIRED', '分批读取期间上下文变化，请重新读取工具定义');
    }
    expectedContext = context;
    if (typeof catalog.hint === 'string' && catalog.hint) hints.add(catalog.hint);
    tools.push(...page);
  }
  return { data: { tools, total: tools.length, ...(hints.size ? { hint: [...hints].join('\n') } : {}) }, expectedContext };
}

async function waitForResult(options, request, remaining, signal) {
  const task = options.command === 'task';
  const envelope = options.request.params.arguments;
  const taskId = envelope.arguments.taskId;
  const pending = task ? ['queued', 'planning', 'running', 'waiting_tool'] : ['not_started', 'running'];
  let last;
  let lastProgress;
  let expectedContext;
  let operationId;
  while (remaining() > 0) {
    const start = performance.now();
    const initialProgress = task && options.progress && !last;
    const budget = remaining();
    // 给最后一次状态回包预留时间。第一次报告进度后立即转入长等待。
    const reserve = Math.min(100, Math.ceil(budget / 5));
    const waitMs = initialProgress ? 1 : Math.max(1, Math.min(options.intervalMs, budget - reserve));
    const { method, params } = task ? callRequest({ ...envelope, ...(expectedContext ? { expectedContext } : {}),
      arguments: { taskId, waitMs } }) : options.request;
    let result;
    try { result = await request(method, params); }
    catch (error) {
      if (error?.code === 'MCP_RESPONSE_TIMEOUT' && last) break;
      throw error;
    }
    if (result?.isError) return result;
    const item = task ? readTask(result, taskId) : readOperation(result);
    if (!item || (operationId && item.operationId !== operationId)) throw new LoopbackError('MCP_PROTOCOL_ERROR');
    if (task) {
      const context = readContext(result);
      if (expectedContext && !isDeepStrictEqual(context, expectedContext)) {
        throw new CliOutputError('CONTEXT_REFRESH_REQUIRED', '任务等待期间项目已变化，请重新核实原任务');
      }
      if (context?.kind === 'project') expectedContext ??= contextFromInput(result, 'project');
    } else operationId = item.operationId;
    if (options.progress) {
      const entries = task ? item.steps : item.items;
      const update = { type: options.command, status: item.status };
      if (Array.isArray(entries) && entries.length) {
        update.total = entries.length;
        update.succeeded = entries.filter((entry) => entry?.status === 'succeeded').length;
      }
      const line = JSON.stringify(update);
      if (line !== lastProgress) process.stderr.write(line + '\n');
      lastProgress = line;
    }
    last = result;
    if (!pending.includes(item.status)) return last;
    if (initialProgress) continue;
    // 宿主长等待占用的时间计入间隔，旧宿主若立即返回也不会忙轮询。
    const elapsed = performance.now() - start;
    const budgetLeft = remaining();
    const pause = Math.min(budgetLeft, Math.max(0, Math.ceil(options.intervalMs - elapsed)));
    if (pause > 0) await delay(pause, undefined, { signal });
    // 最后一次等待已用完预算。计时器可能提前不足 1 ms 唤醒，不能再发起查询。
    if (pause === budgetLeft) break;
  }
  if (!last) throw new LoopbackError('MCP_RESPONSE_TIMEOUT');
  return { ...last, timedOut: true };
}

export async function executeCli(options, client, envelope, signal) {
  if (options.contextKind && envelope?.expectedContext?.kind !== options.contextKind) {
    throw new CliInputError('未绑定上次读取的上下文');
  }
  if (options.wait || options.batch || options.command === 'doctor') {
    const deadline = performance.now() + options.timeoutMs;
    const remaining = () => Math.max(0, Math.ceil(deadline - performance.now()));
    const request = (method, params) => {
      const timeoutMs = remaining();
      if (!timeoutMs) throw new LoopbackError('MCP_RESPONSE_TIMEOUT');
      return client.request(method, params, { signal, timeoutMs });
    };
    if (options.wait) return waitForResult(options, request, remaining, signal);
    if (options.batch) return describeBatch(options.batch, request);
    return doctor(request);
  }
  const request = envelope ? callRequest(envelope) : options.request;
  const result = await client.request(request.method, request.params, { signal });
  if (options.command === 'status') return status(result);
  if (!Array.isArray(result?.content)) throw new LoopbackError('MCP_PROTOCOL_ERROR');
  return result;
}

async function main() {
  const options = parseCli(process.argv.slice(2));
  if (options.help) { process.stdout.write(HELP + '\n'); return; }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  const deadline = performance.now() + options.timeoutMs;
  const timeout = () => new CliInputError('读取 JSON 输入超时，未发送请求', 'INPUT_TIMEOUT');
  const timer = setTimeout(() => controller.abort(timeout()), options.timeoutMs);
  let client;
  try {
    const envelope = await prepareEnvelope(options, controller.signal);
    clearTimeout(timer);
    options.timeoutMs = Math.ceil(deadline - performance.now());
    if (options.timeoutMs <= 0) throw timeout();
    client = new LoopbackClient(options);
    const result = await executeCli(options, client, envelope, controller.signal);
    const { output, exitCode } = cliOutcome(options, result, envelope);
    process.stdout.write(JSON.stringify(output, null, options.pretty ? 2 : 0) + '\n');
    process.exitCode = exitCode;
  } finally {
    clearTimeout(timer);
    client?.close();
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(JSON.stringify(cliDiagnostic(error)) + '\n');
    process.exitCode = error?.name === 'AbortError' ? 130 : 1;
  });
}
