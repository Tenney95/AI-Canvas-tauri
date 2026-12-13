import { afterEach, expect, it, vi } from 'vitest';
import { bindReplicaDepthDialog, requestReplicaDepthModel, type ReplicaDepthPrompt } from '../../../src/services/plugins/pluginVideoReplicaDepthPrompt';
import { inspectNativeVideoDepthModel } from '../../../src/services/videoDepthService';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('../../../src/services/videoEditorMediaService', () => ({}));

let unbind: (() => void) | undefined;
afterEach(() => {
  unbind?.();
  unbind = undefined;
  vi.useRealTimers();
});

it.each([
  [720, 1280, '644x364', false],
  [1920, 1080, '364x644', true],
  [1080, 1080, '364x644', false],
] as const)('checks only the matching model for a %s × %s source', async (width, height, profile, ready) => {
  invoke.mockResolvedValueOnce(ready);
  const modelName = `video-depth-anything-small-${profile}.onnx`;
  await expect(inspectNativeVideoDepthModel(width, height)).resolves.toEqual({ modelName, ready });
  expect(invoke.mock.calls).toEqual([['check_model_exists', { modelName }]]);
});

it('does not misreport invalid dimensions or a failed native check as an uninstalled model', async () => {
  await expect(inspectNativeVideoDepthModel(0, 1080)).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
  invoke.mockRejectedValueOnce(new Error('model folder unavailable'));
  await expect(inspectNativeVideoDepthModel(720, 1280)).rejects.toThrow('model folder unavailable');
});

it('accepts one decision and never reuses a closed session’s choice', async () => {
  const prompts: ReplicaDepthPrompt[] = [];
  unbind = bindReplicaDepthDialog((prompt) => { if (prompt) prompts.push(prompt); });
  const controller = new AbortController();
  const first = requestReplicaDepthModel('portrait', controller.signal);
  await expect(requestReplicaDepthModel('landscape')).resolves.toBe('busy');
  controller.abort();
  await expect(first).resolves.toBe('cancel');
  const second = requestReplicaDepthModel('landscape');
  expect(prompts[0].choose('reshot')).toBe(false);
  expect(prompts[1].modelName).toBe('landscape');
  expect(prompts[1].choose('download')).toBe(true);
  expect(prompts[1].choose('download')).toBe(false);
  await expect(second).resolves.toBe('download');
});

it('closes unattended prompts before the host request expires and cancels on unmount', async () => {
  vi.useFakeTimers();
  const listener = vi.fn();
  unbind = bindReplicaDepthDialog(listener);
  const first = requestReplicaDepthModel('portrait');
  vi.advanceTimersByTime(90_000);
  await expect(first).resolves.toBe('cancel');
  expect(listener).toHaveBeenLastCalledWith(null);
  const second = requestReplicaDepthModel('landscape');
  unbind();
  await expect(second).resolves.toBe('cancel');
  expect(vi.getTimerCount()).toBe(0);
  await expect(requestReplicaDepthModel('portrait')).resolves.toBe('cancel');
});
