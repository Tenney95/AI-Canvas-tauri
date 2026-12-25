/** 只展开已知的结果字段。原始 call、工具发现和图片内容仍按原合同输出。 */
import { CliInputError, parseExpectedContext } from './ai-canvas-cli-commands.mjs';
import { LoopbackError } from './ai-canvas-loopback.mjs';

export class CliOutputError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.stage = 'received';
  }
}

function textValue(result, index) {
  const block = Array.isArray(result?.content) && result.content.at(index);
  if (block?.type !== 'text' || typeof block.text !== 'string') return;
  try { return JSON.parse(block.text); } catch { return block.text; }
}

export function readData(result) {
  return textValue(result, 0);
}

export function readContext(result) {
  return result?.expectedContext ?? textValue(result, -1)?.expectedContext;
}

export function contextFromInput(input, kind) {
  if (input?.isError) throw new CliInputError('请使用上次成功读取的上下文');
  const context = parseExpectedContext(input?.kind ? input : readContext(input));
  if (context.kind !== kind) throw new CliInputError('上下文类型不匹配，请重新读取目标后再决定是否继续');
  return context;
}

const operationStates = ['not_started', 'running', 'succeeded', 'failed', 'partial', 'unknown'];
const taskStates = ['queued', 'planning', 'running', 'waiting_tool', 'waiting_approval', 'paused', 'completed', 'failed', 'stopped'];

export function readOperation(result) {
  const tail = textValue(result, -1);
  // 普通只读 mcp_operation_get 末尾另有本次读取的 expectedContext。
  const operation = (tail?.expectedContext ? textValue(result, -2) : tail)?.operation;
  if (typeof operation?.operationId !== 'string' || !operation.operationId || !operationStates.includes(operation.status)
    || operation.requiresReadVerification !== undefined && typeof operation.requiresReadVerification !== 'boolean') return;
  return operation;
}

export function readTask(result, taskId) {
  const task = readData(result)?.task;
  if (task?.id !== taskId || !taskStates.includes(task?.status)) return;
  return task;
}

export function operationOutcome(result, requireSucceeded, receipt = readOperation(result)) {
  const verified = receipt?.status === 'succeeded' && receipt.requiresReadVerification !== true;
  const output = receipt ? { ...result, operationStatus: receipt.status,
    requiresReadVerification: receipt.requiresReadVerification === true || ['partial', 'failed', 'unknown'].includes(receipt.status) } : result;
  return { output, exitCode: result?.isError ? 2 : requireSucceeded && !verified ? 3 : 0 };
}

function selectField(output, path) {
  let value = output;
  for (const key of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) {
      throw new CliOutputError('FIELD_NOT_FOUND', '响应里没有所选字段，原请求已经返回，请核对结果，勿自动重投');
    }
    value = value[key];
  }
  return value;
}

/** 每个快捷命令只输出一份业务正文，不重复编码大段 JSON。 */
export function cliOutcome(options, result, envelope = options.request?.params.arguments) {
  const keyed = options.command === 'operation' || envelope?.operationKey !== undefined || envelope?.name === 'mcp_operation_get';
  const receipt = keyed ? readOperation(result) : undefined;
  let { output, exitCode } = keyed ? operationOutcome(result, options.requireSucceeded, receipt)
    : { output: result, exitCode: result?.isError ? 2 : 0 };
  if (!exitCode && options.wait && options.command === 'task') {
    if (readTask(result, envelope.arguments.taskId)?.status !== 'completed') exitCode = 3;
  }
  if (options.shortcut || (options.select && exitCode === 0 && result?.content)) {
    const data = readData(result);
    const context = readContext(result);
    const { content, ...metadata } = output;
    const keepRaw = !options.shortcut || data === undefined
      || content.some((block) => block.type !== 'text') || content.length > 1 + Number(Boolean(context)) + Number(Boolean(receipt));
    output = { ...metadata, ...(keepRaw ? { content } : {}), ...(data !== undefined ? { data } : {}),
      ...(context ? { expectedContext: context } : {}), ...(receipt ? { operation: receipt } : {}) };
  }
  // 出错或尚未完成时保留错误、当前状态和核实线索，不让字段选择掩盖执行结果。
  if (options.select && exitCode === 0) output = selectField(output, options.select);
  return { output, exitCode };
}

export function cliDiagnostic(error) {
  const aborted = error?.name === 'AbortError';
  const known = error instanceof LoopbackError || error instanceof CliInputError || error instanceof CliOutputError;
  const stage = error instanceof CliInputError ? 'not_sent' : known ? error.stage
    : aborted ? error.stage ?? 'not_sent' : 'unknown';
  const message = aborted ? '已请求取消' : known ? error.message : '命令未完成';
  return {
    error: aborted ? 'CANCELLED' : known ? error.code : 'CLI_FAILED', stage,
    message: stage === 'unknown' ? message + '，操作结果可能未知，请先查原回执，勿自动重投' : message,
  };
}
