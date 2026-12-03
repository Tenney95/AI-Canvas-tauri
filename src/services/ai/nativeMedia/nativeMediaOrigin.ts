/** 运行中的绑定只归本次调用。媒体账本只复制原对话身份，节点观察器留在内存。 */
import type { NativeMediaOrigin } from '../../../types/media';
export type { NativeMediaOrigin } from '../../../types/media';
export type NativeMediaOperationObserver = (nodeId: string, operationId: string) => Promise<void>;
type MessageInput = { material: string; assertCurrent: () => void };
type Binding = { origin?: NativeMediaOrigin; messageInput?: MessageInput; observer?: NativeMediaOperationObserver };
const bindings: Map<string, Binding> = import.meta.hot?.data.nativeMediaBindings ?? new Map();
if (import.meta.hot) import.meta.hot.data.nativeMediaBindings = bindings;

function bind(canvasId: string, nodeId: string, binding: Binding): () => void {
  const key = JSON.stringify([canvasId, nodeId]);
  if (bindings.has(key)) throw new Error('此媒体节点已有活动调用，未重新提交');
  bindings.set(key, binding);
  return () => { if (bindings.get(key) === binding) bindings.delete(key); };
}
export function bindNativeMediaOrigin(canvasId: string, nodeId: string, origin: NativeMediaOrigin, messageInput?: MessageInput): () => void {
  return bind(canvasId, nodeId, { origin: structuredClone(origin), messageInput });
}
export function bindNativeMediaOperationObserver(canvasId: string, nodeId: string, observer: NativeMediaOperationObserver): () => void {
  return bind(canvasId, nodeId, { observer });
}
export function readNativeMediaOperationObserver(canvasId: string, nodeId: string): NativeMediaOperationObserver | undefined {
  return bindings.get(JSON.stringify([canvasId, nodeId]))?.observer;
}
export function readNativeMediaMessageInput(canvasId: string, nodeId: string) {
  return bindings.get(JSON.stringify([canvasId, nodeId]))?.messageInput;
}
export function readNativeMediaOrigin(canvasId: string, nodeId: string): NativeMediaOrigin | undefined {
  const origin = bindings.get(JSON.stringify([canvasId, nodeId]))?.origin;
  return origin && structuredClone(origin);
}
