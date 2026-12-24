/** 桌面业务文本请求。只复用原生 Codex 文字协议，不借用助手对话或工具。 */
import { t } from '../../i18n';
import { CODEX_EXTERNAL_PROVIDER_ID } from '../../types/externalAgent';
import { executeCodexAppServer, ExternalAgentExecutionError } from '../chat/externalAgents/codexAppServerAdapter';
import { sha256BytesHex } from '../mediaDataUrl';
import { parseCodexTextRef, type CodexTextScope } from './codexTextModel';
import { resolvePromptToChatContent, resolvePromptWithMediaRefs } from './promptResolver';
import { TextVideoInputError } from './textVideoInput';

interface CodexTextOptions {
  model: string;
  prompt: string;
  scope?: CodexTextScope;
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
  assertCurrent?: () => void;
}

export function assertCodexTextOnly(hasMedia: boolean): void {
  if (hasMedia) {
    throw new TextVideoInputError(t('Codex 当前仅支持文字，请移除图片、视频或音频引用，或选择其他模型。'));
  }
}

/** 先识别媒体，尤其是普通聊天会转成 URL 文本的音视频，再沿用文字引用展开规则。 */
export async function resolveCodexTextPrompt(
  prompt: string, options: { projectId?: string | null; signal?: AbortSignal } = {},
): Promise<string> {
  options.signal?.throwIfAborted();
  assertCodexTextOnly(/@(?:image|asset)\{[^}]+\}/.test(prompt));
  if (prompt.includes('@')) {
    const media = await resolvePromptWithMediaRefs(prompt, { signal: options.signal, metadataOnly: true });
    assertCodexTextOnly(media.references.length > 0);
  }
  const { content, textContent } = await resolvePromptToChatContent(prompt, options);
  options.signal?.throwIfAborted();
  assertCodexTextOnly(Array.isArray(content) && content.some((part) => part.type !== 'text'));
  return textContent;
}

// 同一私有线程只能持有一个原生租约；排队期间也允许取消。不同线程沿用原生并发上限。
const active = new Set<string>();
const waiting: { key: string; start: () => void }[] = [];

function dispatch() {
  while (active.size < 2) {
    const index = waiting.findIndex(({ key }) => !active.has(key));
    if (index === -1) return;
    const [job] = waiting.splice(index, 1);
    active.add(job.key);
    job.start();
  }
}

function withTextSlot(key: string, signal: AbortSignal, run: () => Promise<string>): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const job = {
      key,
      start() {
        signal.removeEventListener('abort', cancel);
        void run().then(resolve, reject).finally(() => {
          active.delete(key);
          dispatch();
        });
      },
    };
    function cancel() {
      const index = waiting.indexOf(job);
      if (index !== -1) waiting.splice(index, 1);
      reject(signal.reason);
    }
    signal.addEventListener('abort', cancel, { once: true });
    waiting.push(job);
    dispatch();
  });
}

// 会话键不含模型、档位或不同弹窗的名称。项目/节点的原始 ID 也参与摘要，避免特殊字符和分隔符冲突。
function textScope(scope?: CodexTextScope) {
  if (!scope?.projectId?.trim()) return undefined;
  const { projectId, nodeId, objectType, objectId } = scope;
  if (nodeId?.trim()) return JSON.stringify(['node', projectId, nodeId]);
  if (objectType?.trim() && objectId?.trim()) return JSON.stringify(['object', projectId, objectType, objectId]);
  return undefined;
}

function executionError(cause: unknown) {
  const error = cause instanceof ExternalAgentExecutionError ? cause : undefined;
  const code = error?.code;
  const message = code === 'CODEX_USAGE_LIMIT' ? t('ChatGPT 套餐或 API 用量已达上限')
    : code === 'CODEX_OAUTH_NETWORK' ? t('无法连接 ChatGPT，请检查网络后重试。')
      : code === 'CODEX_ACCOUNT_REQUIRED' || code?.startsWith('CODEX_OAUTH_') ? t('请在设置里的「外部 Agent」重新授权 ChatGPT')
        : error?.knownNotStarted || code === 'CODEX_IDENTITY_CHANGED' || code === 'CODEX_NOT_AVAILABLE'
          ? t('请刷新 Codex 连接并重新选择模型')
          : t('请先核实 Codex 上次请求，再发送新消息');
  return new TextVideoInputError(message, { cause });
}

export async function executeCodexText(options: CodexTextOptions): Promise<string> {
  const { scope, model, prompt, onDelta, signal = new AbortController().signal, assertCurrent } = options;
  signal.throwIfAborted();
  const binding = parseCodexTextRef(model);
  if (!binding) throw new TextVideoInputError(t('请刷新 Codex 连接并重新选择模型'));
  if (!prompt.trim()) throw new TextVideoInputError(t('请输入提示词'));
  assertCodexTextOnly(/\bdata:(?:image|video|audio)\//i.test(prompt));
  if (new TextEncoder().encode(prompt).byteLength > 256 * 1024) {
    throw new TextVideoInputError(t('Codex 文本过长，请缩短后重试。'));
  }
  const identity = textScope(scope);
  const invocationId = 'canvas-text-' + crypto.randomUUID();
  const projectId = scope?.projectId && /^[a-zA-Z0-9_.:-]{1,200}$/.test(scope.projectId) ? scope.projectId : 'canvas:text';
  const conversationId = !identity ? 'canvas-text:single:v1' : scope?.nodeId?.trim() ? 'canvas-text:node:v1' : 'canvas-text:object:v1';
  // 默认无对象的调用使用一次性原生工作区。只有直聊协议能指定档位或接收 delta，随机 ID 不会续接其他调用。
  const direct = !!identity || !!binding.effort || !!onDelta;
  return withTextSlot(identity ?? invocationId, signal, async () => {
    const chatSessionId = identity ? await sha256BytesHex(new TextEncoder().encode(identity)) : invocationId;
    signal.throwIfAborted();
    assertCurrent?.();
    try {
      const result = await executeCodexAppServer({
        providerId: CODEX_EXTERNAL_PROVIDER_ID, projectId, conversationId, invocationId,
        taskId: invocationId, runRevision: 1, expectedFingerprint: binding.executionFingerprint,
        modelId: binding.modelId, systemPrompt: '', userPrompt: prompt, maxOutputChars: 64000, signal,
        ...(direct ? { directChat: true, chatSessionId, stageId: 'chat', effort: binding.effort } : { stageId: 'text' }),
        onProgress: ({ delta }) => { if (delta && !signal.aborted) onDelta?.(delta); },
      });
      signal.throwIfAborted();
      return result.text;
    } catch (cause) {
      signal.throwIfAborted();
      throw executionError(cause);
    }
  });
}
