/** CLI 和 stdio 共用的本机控制桥。只连接回环，单次失败不重投。 */
import { realpathSync } from 'node:fs';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

export function isDirectExecution(meta, entry) {
  if (typeof meta.main === 'boolean') return meta.main;
  if (!entry) return false;
  try {
    // 旧版 Node 的入口参数保留链接，模块 URL 通常已经解析到真实路径。
    const resolved = realpathSync(entry);
    return pathToFileURL(resolved).href === meta.url || pathToFileURL(entry).href === meta.url;
  } catch {
    return false;
  }
}

const PROTOCOL_VERSION = 1;
const DEFAULT_TIMEOUT_MS = 600_000;
export const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

// 只使用本地白名单文案。原生错误可能附带远端正文或本地路径。
const errors = new Map([
  ['CONNECTION_REFUSED', ['not_sent', '无法连接本机控制桥，请核对 stdio 服务和端口']],
  ['CONNECTION_TIMEOUT', ['not_sent', '本机控制桥连接超时']],
  ['REQUEST_TOO_LARGE', ['not_sent', 'AI Canvas MCP 完整请求超过 1 MiB 上限，请缩小输入']],
  ['MCP_AUTH_FAILED', ['rejected', '控制桥认证失败，请核对当前会话的环境变量令牌']],
  ['MCP_CLIENT_LIMIT_REACHED', ['rejected', '控制桥连接已满，请关闭闲置客户端']],
  ['MCP_REQUEST_LIMIT_REACHED', ['rejected', '控制桥在途请求已满，请等待其他请求完成']],
  ['MCP_DUPLICATE_ID', ['rejected', '重复的控制桥请求 ID，请核实原请求']],
  ['MCP_REQUEST_INVALID', ['rejected', '控制桥拒绝了无效请求']],
  ['MCP_FRAME_TOO_LARGE', ['rejected', '控制桥拒绝了超出 1 MiB 的请求']],
  ['MCP_FRONTEND_UNAVAILABLE', ['rejected', 'AI Canvas 主窗口尚未就绪']],
  ['MCP_RESPONSE_TIMEOUT', ['unknown', 'AI Canvas MCP 请求等待超时']],
  ['MCP_SESSION_STOPPED', ['unknown', 'AI Canvas MCP 会话已停止']],
  ['MCP_RESPONSE_UNAVAILABLE', ['unknown', '控制桥无法等待结果，已请求取消']],
  ['MCP_FRONTEND_ERROR', ['unknown', 'AI Canvas 主窗口未能交付结果']],
  ['MCP_DISCONNECTED', ['unknown', 'AI Canvas MCP 会话已断开']],
  ['MCP_PROTOCOL_ERROR', ['unknown', 'AI Canvas MCP 响应格式或版本不兼容']],
  ['MCP_RESPONSE_TOO_LARGE', ['unknown', 'AI Canvas MCP 单条响应超过 4 MiB 上限']],
]);

export class LoopbackError extends Error {
  constructor(code, cause) {
    const safe = errors.has(code) ? code : 'MCP_PROTOCOL_ERROR';
    const [stage, message] = errors.get(safe);
    super(message, { cause });
    this.name = 'LoopbackError';
    this.code = safe;
    this.stage = stage;
  }
}

function cancelled(stage) {
  return Object.assign(new DOMException('Aborted', 'AbortError'), { stage });
}

export class LoopbackClient {
  constructor({ port, token, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    this.port = port;
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.socket = null;
    this.connecting = null;
    this.buffer = '';
    this.bufferBytes = 0;
    this.pending = new Map();
    this.sequence = 0;
  }

  connect() {
    if (this.connecting) return this.connecting;
    if (this.socket && !this.socket.destroyed) return Promise.resolve();
    const socket = net.createConnection({ host: '127.0.0.1', port: this.port });
    this.socket = socket;
    this.connecting = new Promise((resolve, reject) => {
      const timer = setTimeout(() => socket.destroy(new LoopbackError('CONNECTION_TIMEOUT')), this.timeoutMs);
      const failed = (cause) => {
        clearTimeout(timer);
        reject(cause instanceof LoopbackError ? cause : new LoopbackError('CONNECTION_REFUSED', cause));
      };
      socket.once('error', failed);
      socket.once('close', failed);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.off('error', failed);
        socket.off('close', failed);
        socket.setEncoding('utf8');
        socket.setNoDelay(true);
        socket.on('data', (chunk) => { if (this.socket === socket) this.handleData(chunk); });
        const disconnect = (cause) => {
          if (this.socket === socket) this.handleDisconnect(new LoopbackError('MCP_DISCONNECTED', cause));
        };
        socket.on('error', disconnect);
        socket.on('close', disconnect);
        resolve();
      });
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  handleData(chunk) {
    // 一次 TCP 读取可能包含多条响应，逐帧计量，避免反复扫描之前的大块截图。
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf('\n', start);
      const part = chunk.slice(start, newline < 0 ? chunk.length : newline);
      this.bufferBytes += Buffer.byteLength(part, 'utf8');
      if (this.bufferBytes > MAX_RESPONSE_BYTES) {
        this.handleDisconnect(new LoopbackError('MCP_RESPONSE_TOO_LARGE'));
        return;
      }
      this.buffer += part;
      if (newline < 0) return;
      start = newline + 1;
      const raw = this.buffer.trim();
      this.buffer = '';
      this.bufferBytes = 0;
      if (!raw) continue;
      let response;
      try { response = JSON.parse(raw); }
      catch (cause) {
        this.handleDisconnect(new LoopbackError('MCP_PROTOCOL_ERROR', cause));
        return;
      }
      if (!response || typeof response.id !== 'string' || response.version !== PROTOCOL_VERSION) {
        this.handleDisconnect(new LoopbackError('MCP_PROTOCOL_ERROR'));
        return;
      }
      if (response.id === 'connect' && response.error?.code === 'MCP_CLIENT_LIMIT_REACHED') {
        this.handleDisconnect(new LoopbackError('MCP_CLIENT_LIMIT_REACHED'));
        return;
      }
      const pending = this.pending.get(response.id);
      if (!pending) continue; // 取消的回执或已经超时的调用。
      if (response.ok === true && Object.hasOwn(response, 'result')) pending.complete(null, response.result);
      else pending.complete(new LoopbackError(response.error?.code));
    }
  }

  handleDisconnect(error) {
    const socket = this.socket;
    this.socket = null;
    this.buffer = '';
    this.bufferBytes = 0;
    socket?.destroy();
    for (const pending of this.pending.values()) pending.complete(error);
  }

  async request(method, params, { signal, timeoutMs = this.timeoutMs } = {}) {
    if (signal?.aborted) throw cancelled('not_sent');
    const id = `mcp-${Date.now().toString(36)}-${(this.sequence += 1).toString(36)}`;
    const frame = `${JSON.stringify({ version: PROTOCOL_VERSION, id, token: this.token, method, params })}\n`;
    if (Buffer.byteLength(frame, 'utf8') > MAX_REQUEST_BYTES) throw new LoopbackError('REQUEST_TOO_LARGE');
    return new Promise((resolve, reject) => {
      let sent = false;
      let settled = false;
      const complete = (error, result) => {
        if (settled) return;
        settled = true;
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(result);
      };
      const cancel = (error) => {
        if (settled) return;
        complete(error);
        if (sent) this.sendCancellation(id);
      };
      const timer = setTimeout(() => cancel(new LoopbackError(sent ? 'MCP_RESPONSE_TIMEOUT' : 'CONNECTION_TIMEOUT')), timeoutMs);
      const abort = () => cancel(cancelled(sent ? 'unknown' : 'not_sent'));
      signal?.addEventListener('abort', abort, { once: true });
      this.connect().then(() => {
        if (settled) return;
        if (!this.socket || this.socket.destroyed) return complete(new LoopbackError('CONNECTION_REFUSED'));
        this.pending.set(id, { complete });
        sent = true;
        this.socket.write(frame, (error) => { if (error) complete(new LoopbackError('MCP_DISCONNECTED', error)); });
      }).catch((cause) => complete(cause instanceof LoopbackError ? cause
        : new LoopbackError(sent ? 'MCP_DISCONNECTED' : 'CONNECTION_REFUSED', cause)));
    });
  }

  sendCancellation(targetRequestId) {
    if (!this.socket || this.socket.destroyed) return;
    const id = `cancel-${Date.now().toString(36)}-${(this.sequence += 1).toString(36)}`;
    this.socket.write(`${JSON.stringify({
      version: PROTOCOL_VERSION, id, token: this.token, method: 'requests/cancel', params: { requestId: targetRequestId },
    })}\n`);
  }

  close() {
    this.handleDisconnect(new LoopbackError('MCP_DISCONNECTED'));
  }
}
