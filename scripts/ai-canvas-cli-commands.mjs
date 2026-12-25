/** 本机 CLI 的命令和传输信封。业务 schema、版本和权限以宿主为准。 */
import { MAX_REQUEST_BYTES } from './ai-canvas-loopback.mjs';

export class CliInputError extends Error {
  constructor(message, code = 'INVALID_ARGUMENT', cause) {
    super(message, { cause });
    this.code = code;
  }
}

export const HELP = [
  'AI Canvas CLI 仅连接 127.0.0.1。请先开启本机 stdio，环境变量 AI_CANVAS_MCP_TOKEN 提供令牌。',
  'node ai-canvas-cli.mjs [--port 端口] <命令> [--timeout-ms 毫秒] [--json] [--pretty] [--select 字段路径]',
  '  status | doctor',
  '  tools search [查询词] [--category ID] [--offset 数值] [--limit 1..8] [--detail summary|schema]',
  '  tools describe <工具名...> [--batch]                 默认至多 3 个，分批至多 24 个',
  '  project list [--offset 数值] [--limit 1..100]',
  '  project open <项目ID> --context 上次项目列表.json',
  '  canvas inspect [--name 名称] [--detail] [--offset 数值] [--limit 1..50]',
  '  node get <节点ID...>                              最多 50 个，返回详情和 nodeHash',
  '  node update <节点ID> --context 节点详情.json --operation-key 原键 [--file 补丁.json]',
  '  generate <节点ID...> --context 画布.json --operation-key 原键    最多 5 个，会调用模型并可能计费',
  '  task list [--offset 数值] [--limit 1..100]',
  '  task get|wait <任务ID>',
  '  operation get|wait <原操作键> --project-id 原画布ID [--audit-scope deleted-target]',
  '  call [--file 信封.json]',
  '端口可由 AI_CANVAS_MCP_PORT 提供。超时范围 100..600000 毫秒，默认 600000。',
  'call 和 node update 默认读 stdin。--context 接受上次读取输出或其中的 expectedContext，用 - 读 stdin。',
  'node update 从 node get 详情取得 nodeHash。只传画布上下文时，补丁须带原 expectedNodeHash。',
  'call 直接传入 {schemaVersion:2,name,arguments,expectedContext?,operationKey?}，兼容旧信封。',
  '默认输出 JSON。--select 支持 expectedContext、data.nodes.0.id、operation.status 等字段。',
  'wait 只读，可加 --progress 和 --interval-ms 100..30000。等待未成功退出 3，业务错误退出 2。',
  '带操作键的调用和 operation get 可加 --require-succeeded。状态未确认成功时退出 3。',
  '遇到上下文变化请重新读取并判断原意图。取消或超时可能已有副作用，先查原键，不自动重投。',
].join('\n');

function integer(value, name, min, max) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new CliInputError(name + '必须是有效整数');
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new CliInputError(name + '超出允许范围');
  return number;
}

function identifier(value, maxLength = 180) {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.length > maxLength || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    throw new CliInputError('标识为空、过长或包含控制字符');
  }
  return value;
}

function operationKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw new CliInputError('请提供格式有效的 operationKey');
  }
  return value;
}

function nodeIds(ids, limit) {
  if (ids.length < 1 || ids.length > limit || new Set(ids).size !== ids.length) {
    throw new CliInputError('需要 1 到 ' + limit + ' 个不重复的节点 ID');
  }
  return ids.map((id) => identifier(id, 120));
}

export const toolRequest = (name, input) => ({ method: 'tools/call', params: { name, arguments: input } });
export const callRequest = (envelope) => toolRequest('tools_call', envelope);

const commonFlags = ['--port', '--timeout-ms', '--json', '--pretty', '--select'];
const switches = new Set(['--require-succeeded', '--pretty', '--json', '--batch', '--progress']);
const allowed = new Set([...commonFlags, '--file', '--context', '--operation-key', '--name', '--category',
  '--offset', '--limit', '--detail', '--project-id', '--audit-scope', '--interval-ms', ...switches]);

function splitArgs(args) {
  const positional = [];
  const flags = Object.create(null);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    if (!allowed.has(arg) || Object.hasOwn(flags, arg)) throw new CliInputError('未知或重复的选项，请用 --help 查看用法');
    if (switches.has(arg) || arg === '--detail' && !['summary', 'schema'].includes(args[index + 1]) && (positional[0] === 'canvas' || !positional.length)) {
      flags[arg] = true;
      continue;
    }
    const value = args[index += 1];
    if (!value || value.startsWith('--')) throw new CliInputError('缺少选项值，请用 --help 查看用法');
    flags[arg] = value;
  }
  return { positional, flags };
}

function page(flags, max) {
  const input = {};
  if (flags['--offset']) input.offset = integer(flags['--offset'], '偏移', 0, Number.MAX_SAFE_INTEGER);
  if (flags['--limit']) input.limit = integer(flags['--limit'], '数量', 1, max);
  return input;
}

/** 先完成本地参数和上下文检查，未知选项不会落到真正的写入命令。 */
export function parseCli(args, env = process.env) {
  if (args.includes('--help') || args.includes('-h')) return { help: true };
  const { positional, flags } = splitArgs(args);
  const [command, subcommand, ...rest] = positional;
  const port = integer(flags['--port'] ?? env.AI_CANVAS_MCP_PORT, '端口', 1, 65535);
  const token = env.AI_CANVAS_MCP_TOKEN;
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token)) throw new CliInputError('请通过 AI_CANVAS_MCP_TOKEN 注入有效的 256 位会话令牌', 'INVALID_TOKEN');
  const timeoutMs = integer(flags['--timeout-ms'] ?? '600000', '超时', 100, 600000);
  const select = flags['--select'];
  if (select && (select.length > 512 || !/^[a-zA-Z0-9_-]+(\.[a-zA-Z0-9_-]+){0,31}$/.test(select))) {
    throw new CliInputError('请用点分隔 JSON 字段名或数组下标');
  }
  const checkFlags = (...specific) => {
    if (Object.keys(flags).some((key) => !commonFlags.includes(key) && !specific.includes(key))) {
      throw new CliInputError('此命令不接受该选项，请用 --help 查看用法');
    }
  };
  const options = { help: false, command, subcommand, port, token: token.toLowerCase(), timeoutMs,
    pretty: Boolean(flags['--pretty']), select, requireSucceeded: Boolean(flags['--require-succeeded']) };
  const shortcut = (name, input, contextKind) => {
    const envelope = { schemaVersion: 2, name, arguments: input };
    if (contextKind) {
      if (!flags['--context']) throw new CliInputError('必须通过 --context 传入上次读取的上下文');
      options.contextFile = flags['--context'];
      options.contextKind = contextKind;
      if (contextKind === 'canvas') envelope.operationKey = operationKey(flags['--operation-key']);
    }
    options.request = callRequest(envelope);
    options.shortcut = true;
  };
  if (['status', 'doctor'].includes(command) && positional.length === 1) {
    checkFlags();
    options.request = { method: 'tools/list', params: {} };
  } else if (command === 'tools' && subcommand === 'search' && rest.length <= 1) {
    checkFlags('--category', '--offset', '--limit', '--detail');
    const input = page(flags, 8);
    if (rest.length) input.query = rest[0];
    if (flags['--category']) input.category = flags['--category'];
    if (flags['--detail']) {
      if (!['summary', 'schema'].includes(flags['--detail'])) throw new CliInputError('detail 只能为 summary 或 schema');
      input.detail = flags['--detail'];
    }
    options.request = toolRequest('tools_search', input);
  } else if (command === 'tools' && subcommand === 'describe' && rest.length && rest.length <= (flags['--batch'] ? 24 : 3)) {
    checkFlags('--batch');
    const names = [...new Set(rest.map((name) => identifier(name, 128)))];
    if (flags['--batch']) options.batch = names;
    options.request = toolRequest('tools_describe', { names: names.slice(0, 3) });
  } else if (command === 'call' && positional.length === 1) {
    checkFlags('--file', '--require-succeeded');
    options.file = flags['--file'];
  } else if (command === 'project' && subcommand === 'list' && !rest.length) {
    checkFlags('--offset', '--limit');
    shortcut('project_list', page(flags, 100));
  } else if (command === 'project' && subcommand === 'open' && rest.length === 1) {
    checkFlags('--context');
    shortcut('project_open', { projectId: identifier(rest[0], 160) }, 'global');
  } else if (command === 'canvas' && subcommand === 'inspect' && !rest.length) {
    checkFlags('--offset', '--limit', '--detail', '--name');
    const input = page(flags, 50);
    if (flags['--name']) input.name = flags['--name'];
    if (flags['--detail']) input.detail = true;
    shortcut('canvas_query', input);
  } else if (command === 'node' && subcommand === 'get') {
    checkFlags();
    shortcut('canvas_query', { nodeIds: nodeIds(rest, 50), detail: true, limit: rest.length });
  } else if (command === 'node' && subcommand === 'update' && rest.length === 1) {
    checkFlags('--context', '--file', '--operation-key', '--require-succeeded');
    options.file = flags['--file'];
    options.nodeId = identifier(rest[0], 120);
    shortcut('canvas_update_nodes', {}, 'canvas');
    if (options.contextFile === '-' && (!options.file || options.file === '-')) throw new CliInputError('补丁和上下文不能同时从 stdin 读取');
  } else if (command === 'generate') {
    checkFlags('--context', '--operation-key', '--require-succeeded');
    shortcut('canvas_run_nodes', { nodeIds: nodeIds(positional.slice(1), 5) }, 'canvas');
  } else if (command === 'task' && subcommand === 'list' && !rest.length) {
    checkFlags('--offset', '--limit');
    shortcut('agent_task_list', { limit: 50, ...page(flags, 100) });
  } else if (['operation', 'task'].includes(command) && ['get', 'wait'].includes(subcommand) && rest.length === 1) {
    options.wait = subcommand === 'wait';
    const waitFlags = options.wait ? ['--progress', '--interval-ms'] : [];
    if (command === 'task') {
      checkFlags(...waitFlags);
      shortcut('agent_task_get', { taskId: identifier(rest[0]) });
    } else {
      checkFlags('--project-id', '--audit-scope', '--require-succeeded', ...waitFlags);
      if (flags['--audit-scope'] && flags['--audit-scope'] !== 'deleted-target') throw new CliInputError('audit-scope 仅支持 deleted-target');
      const input = { operationKey: operationKey(rest[0]), legacyProjectId: identifier(flags['--project-id']) };
      if (flags['--audit-scope']) input.auditScope = flags['--audit-scope'];
      options.request = callRequest({ name: 'mcp_operation_get', arguments: input });
      options.requireSucceeded ||= options.wait;
    }
    if (options.wait) {
      options.progress = Boolean(flags['--progress']);
      const interval = command === 'operation' ? '1000' : options.progress ? '5000' : '30000';
      options.intervalMs = integer(flags['--interval-ms'] ?? interval, '轮询间隔', 100, 30_000);
    }
  } else {
    throw new CliInputError('命令格式不正确，请用 --help 查看用法');
  }
  return options;
}

export function parseJson(text) {
  if (Buffer.byteLength(text, 'utf8') > MAX_REQUEST_BYTES) throw new CliInputError('JSON 输入超过 1 MiB', 'REQUEST_TOO_LARGE');
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch (cause) { throw new CliInputError('输入必须为有效 UTF-8 JSON', 'INVALID_ENVELOPE', cause); }
}

export function parseEnvelope(text) {
  const input = parseJson(text);
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const fields = ['name', 'arguments', 'expectedProjectId', 'expectedRevision', 'operationKey', 'schemaVersion', 'expectedContext'];
  if (!isObject(input) || Object.keys(input).some((key) => !fields.includes(key))
    || typeof input.name !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(input.name) || !isObject(input.arguments)) {
    throw new CliInputError('call 需要且仅接受完整 tools_call 信封，参数放在 arguments 中');
  }
  if (['tools_call', 'tools_search', 'tools_describe'].includes(input.name)) throw new CliInputError('发现入口请使用 tools search/describe，不递归调用');
  if (input.expectedProjectId !== undefined && (typeof input.expectedProjectId !== 'string' || !input.expectedProjectId || input.expectedProjectId.length > 180)) throw new CliInputError('expectedProjectId 格式不合法');
  if (input.expectedRevision !== undefined && (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 || !input.expectedProjectId)) throw new CliInputError('expectedRevision 需要有效项目ID及非负整数');
  if (input.operationKey !== undefined) operationKey(input.operationKey);
  if (input.schemaVersion !== undefined && input.schemaVersion !== 2) throw new CliInputError('不支持的上下文信封版本');
  if (input.expectedContext !== undefined) {
    if (input.schemaVersion !== 2 || input.expectedProjectId !== undefined || input.expectedRevision !== undefined) throw new CliInputError('expectedContext需要版本2信封，不能与旧上下文字段混用');
    parseExpectedContext(input.expectedContext);
  } else if (input.schemaVersion === 2 && (input.expectedProjectId !== undefined || input.expectedRevision !== undefined)) {
    throw new CliInputError('版本2信封不能把旧画布ID条件当作新版上下文');
  }
  return input;
}

/** 固定传输合同，不发现或刷新当前选择，也不重建任何业务工具schema。 */
export function parseExpectedContext(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.schemaVersion !== 2) throw new CliInputError('expectedContext格式或版本无效');
  const common = ['kind', 'schemaVersion', 'modelGeneration', 'runtimeEpoch'];
  const project = [...common, 'projectId', 'projectEpoch'];
  const fields = input.kind === 'global' ? [...common, 'catalogRevision']
    : input.kind === 'project' ? project
      : input.kind === 'episode' ? [...project, 'episodeId', 'episodeRevision', 'episodeContentRevision', 'sourceHash']
        : input.kind === 'canvas' ? [...project, 'canvasId', 'episodeId', 'canvasEpoch', 'canvasRevision'] : null;
  if (!fields || Object.keys(input).some((key) => !fields.includes(key))) throw new CliInputError('expectedContext种类或字段无效');
  const id = (value) => typeof value === 'string' && value.length > 0 && value === value.trim() && value.length <= 256
    && ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) >= 127 && character.charCodeAt(0) <= 159);
  const number = (value) => Number.isSafeInteger(value) && value >= 0;
  if (!number(input.modelGeneration) || input.runtimeEpoch !== undefined && (typeof input.runtimeEpoch !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(input.runtimeEpoch))
    || input.kind === 'global' && !number(input.catalogRevision)
    || input.kind !== 'global' && (!id(input.projectId) || !number(input.projectEpoch))
    || input.kind === 'episode' && (!id(input.episodeId) || !number(input.episodeRevision)
      || input.episodeContentRevision !== undefined && !number(input.episodeContentRevision)
      || input.sourceHash !== undefined && (typeof input.sourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(input.sourceHash)))
    || input.kind === 'canvas' && (!id(input.canvasId) || input.episodeId !== null && !id(input.episodeId)
      || !number(input.canvasEpoch) || !number(input.canvasRevision))) throw new CliInputError('expectedContext身份或版本无效');
  return input;
}
