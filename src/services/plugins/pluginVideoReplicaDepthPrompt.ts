/** 仅主窗口可响应。插件只发起复刻，不提供下载地址、模型名或下载授权。 */
export type ReplicaDepthChoice = 'download' | 'reshot' | 'cancel' | 'busy';
export interface ReplicaDepthPrompt {
  modelName: string;
  choose: (choice: ReplicaDepthChoice) => boolean;
}

let present: ((prompt: ReplicaDepthPrompt | null) => void) | undefined;
let pending: ReplicaDepthPrompt | undefined;

export function bindReplicaDepthDialog(listener: NonNullable<typeof present>) {
  present = listener;
  return () => {
    if (present !== listener) return;
    present = undefined;
    pending?.choose('cancel');
  };
}

/** 等待用户选择，下载另由主窗口管理，不能让插件的 180 秒请求一直挂起。 */
export function requestReplicaDepthModel(modelName: string, signal?: AbortSignal): Promise<ReplicaDepthChoice> {
  if (!present || signal?.aborted) return Promise.resolve('cancel');
  if (pending) return Promise.resolve('busy');
  const show = present;
  return new Promise((resolve) => {
    const cancel = () => prompt.choose('cancel');
    const prompt: ReplicaDepthPrompt = {
      modelName,
      choose(choice) {
        if (pending !== prompt) return false;
        pending = undefined;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        present?.(null);
        resolve(choice);
        return true;
      },
    };
    const timer = setTimeout(cancel, 90_000);
    signal?.addEventListener('abort', cancel, { once: true });
    pending = prompt;
    show(prompt);
  });
}
