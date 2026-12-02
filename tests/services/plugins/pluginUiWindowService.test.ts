/**
 * pluginUiWindowService — 回归测试：pluginUiWindowService。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstalledPlugin, PluginNodeToolManifest, PluginUiWindowBinding, PluginUiWindowEvent } from '../../../src/types/plugin';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(), isTauri: vi.fn(), create: vi.fn(), getState: vi.fn(),
  getUiSliceReviewSequence: vi.fn(),
  channels: [] as Array<{ onmessage: (event: PluginUiWindowEvent) => void }>,
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke, isTauri: mocks.isTauri,
  Channel: class {
    onmessage = (_event: PluginUiWindowEvent) => {};
    constructor() { mocks.channels.push(this); }
  },
}));
vi.mock('../../../src/store/useAppStore', () => ({ useAppStore: { getState: mocks.getState } }));
vi.mock('../../../src/services/plugins/pluginUiSessionService', () => ({
  createPluginUiNativeSession: mocks.create, getUiSliceReviewSequence: mocks.getUiSliceReviewSequence, MAX_UI_SLICE_CROP_GENERATIONS: 2048,
}));
import {
  closePluginUiWindow, getPluginUiWindowStates, openPluginUiWindow, pluginUiWindowUnavailableReason,
} from '../../../src/services/plugins/pluginUiWindowService';

const tool: PluginNodeToolManifest = {
  id: 'review', title: '逐帧拉片', placements: ['node-toolbar'], nodeTypes: ['ai-video'], inputFields: ['label'],
  dialog: { fields: [], ui: 'dialog', presentation: 'window' }, output: { mode: 'update-current', fields: [] },
};
const plugin: InstalledPlugin = {
  id: 'com.example.review', enabled: true, source: '', sourceDigest: 'a'.repeat(64), revisionDigest: 'b'.repeat(64),
  uiDigest: 'c'.repeat(64), installedAt: 1, updatedAt: 1,
  manifest: {
    apiVersion: 1, id: 'com.example.review', name: '逐帧拉片', version: '1.0.0', category: 'utility',
    runtime: 'javascript', entry: 'main.js', permissions: ['ui.custom'], contributes: { nodeTools: [tool] },
    ui: { entry: 'ui.js', integrity: `sha256-${'c'.repeat(64)}`, exports: { dialog: 'VideoFrameReview' } },
  },
};
const options = { plugin, tool, nodeId: 'video-1', exportName: 'dialog' };
const fixtureBinding = (): PluginUiWindowBinding => ({
  sessionId: crypto.randomUUID(),
  identity: { pluginId: plugin.id, toolId: tool.id, sourceDigest: 'a'.repeat(64), revisionDigest: 'b'.repeat(64), uiDigest: 'c'.repeat(64) },
  projectId: 'project-1', nodeId: 'video-1', canvasRevision: 7,
});
let binding: PluginUiWindowBinding;
let active: boolean;
let revoke: () => void;
const request = vi.fn();
const dispose = vi.fn();
const finishRequest = vi.fn();
const emit = (event: PluginUiWindowEvent) => mocks.channels[0].onmessage(event);
const send = (kind: 'context' | 'effect' | 'submit' | 'close' = 'context') => {
  const event: PluginUiWindowEvent = { type: 'request', binding, requestId: crypto.randomUUID(), kind, payload: {} };
  emit(event);
  return event;
};
const replies = () => mocks.invoke.mock.calls.filter(([command]) => command === 'respond_plugin_ui_window_request');
const closes = () => mocks.invoke.mock.calls.filter(([command]) => command === 'close_plugin_ui_window');
const opens = () => mocks.invoke.mock.calls.filter(([command]) => command === 'open_plugin_ui_window');

async function openWindowForTool(pluginId: string, toolId: string) {
  const installed = { ...plugin, id: pluginId };
  binding = { ...binding, identity: { ...binding.identity, pluginId, toolId } };
  mocks.getState.mockReturnValue({ ...mocks.getState(), installedPlugins: [installed] });
  await openPluginUiWindow({ ...options, plugin: installed, tool: { ...tool, id: toolId } });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getUiSliceReviewSequence.mockReset();
  mocks.channels.length = 0;
  active = true;
  binding = fixtureBinding();
  revoke = () => {};
  mocks.isTauri.mockReturnValue(true);
  mocks.getState.mockReturnValue({ currentProjectId: 'project-1', projects: [{ id: 'project-1', exchangeEpoch: 0 }],
    getCurrentRevision: () => 7, installedPlugins: [plugin], showToast: vi.fn() });
  dispose.mockImplementation(() => { active = false; });
  finishRequest.mockImplementation(() => {});
  request.mockResolvedValue({ ok: true, value: { theme: 'dark' } });
  mocks.create.mockImplementation(async ({ onClose }: { onClose: () => void }) => {
    revoke = onClose;
    return { binding, globalExport: 'VideoFrameReview', request, dispose, finishRequest, isActive: () => active };
  });
  let openingCount = 0;
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'open_plugin_ui_window') return { binding, reused: openingCount++ > 0 };
    return undefined;
  });
});
afterEach(async () => {
  for (const channel of mocks.channels) channel.onmessage({ type: 'closed', binding, reason: 'window-closed' });
  revoke();
  await Promise.resolve();
});

describe('pluginUiWindowService', () => {
  it('projects only current-project target metadata and distinguishes native open from a context reply', async () => {
    const pending = openPluginUiWindow({ ...options, parameters: { privateParameter: 'hidden' } });
    expect(getPluginUiWindowStates('project-1')).toEqual([{
      projectId: 'project-1', nodeId: 'video-1', pluginId: plugin.id, toolId: tool.id,
      phase: 'opening', contextResponded: false, requestCount: 0, pendingRequests: 0,
    }]);
    await pending;
    expect(getPluginUiWindowStates('project-1')[0]).toMatchObject({ phase: 'open', contextResponded: false });
    send();
    await vi.waitFor(() => expect(getPluginUiWindowStates('project-1')[0]).toMatchObject({ contextResponded: true, pendingRequests: 0 }));
    const serialized = JSON.stringify(getPluginUiWindowStates('project-1'));
    for (const secret of [binding.sessionId, binding.identity.sourceDigest, 'hidden', 'privateParameter', 'channel', 'binding']) {
      expect(serialized).not.toContain(secret);
    }
    expect(getPluginUiWindowStates('project-1', 'another-node')).toEqual([]);
    expect(() => getPluginUiWindowStates('project-2')).toThrow('项目已变化');
    mocks.getState().currentProjectId = 'project-2';
    expect(getPluginUiWindowStates('project-2')).toEqual([]);
  });

  it('closes only its registered target, revokes synchronously and returns a command acknowledgement', async () => {
    await openPluginUiWindow(options);
    await expect(closePluginUiWindow('project-2', options.nodeId, plugin.id, tool.id)).rejects.toThrow('项目已变化');
    expect(await closePluginUiWindow('project-1', options.nodeId, plugin.id, 'other-tool')).toMatchObject({ found: false });
    expect(dispose).not.toHaveBeenCalled();
    const closing = closePluginUiWindow('project-1', options.nodeId, plugin.id, tool.id);
    expect(dispose).toHaveBeenCalledOnce();
    expect(getPluginUiWindowStates('project-1')).toEqual([]);
    expect(await closing).toEqual({ found: true, revoked: true, closeCommandAccepted: true, pendingOpen: false });
    expect(closes()[0][1]).toEqual({ binding });
    send('effect');
    expect(request).not.toHaveBeenCalled();
  });

  it('does not report a successful native close on transport failure', async () => {
    await openPluginUiWindow(options);
    mocks.invoke.mockRejectedValueOnce(new Error('private-native-path'));
    expect(await closePluginUiWindow('project-1', options.nodeId, plugin.id, tool.id))
      .toEqual({ found: true, revoked: true, closeCommandAccepted: false, pendingOpen: false });
    expect(getPluginUiWindowStates('project-1')).toEqual([]);
    expect(active).toBe(false);
  });

  it('closes a pending native open again when it eventually returns', async () => {
    let finish!: (value: { binding: PluginUiWindowBinding; reused: boolean }) => void;
    mocks.invoke.mockImplementation((command) => command === 'open_plugin_ui_window'
      ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve());
    const pending = openPluginUiWindow(options);
    await vi.waitFor(() => expect(opens()).toHaveLength(1));
    expect(await closePluginUiWindow('project-1', options.nodeId, plugin.id, tool.id))
      .toMatchObject({ revoked: true, closeCommandAccepted: true, pendingOpen: true });
    finish({ binding, reused: false });
    await expect(pending).rejects.toThrow('失效');
    expect(closes()).toHaveLength(2);
  });

  it('cancels before minting and revokes a late session after cancellation during minting', async () => {
    const beforeMint = new AbortController();
    beforeMint.abort();
    await expect(openPluginUiWindow({ ...options, signal: beforeMint.signal })).rejects.toThrow();
    expect(mocks.create).not.toHaveBeenCalled();
    const controller = new AbortController();
    let finishMint!: () => void;
    const create = mocks.create.getMockImplementation()!;
    mocks.create.mockImplementationOnce((input) => new Promise((resolve) => {
      finishMint = () => { void create(input).then(resolve); };
    }));
    const pending = openPluginUiWindow({ ...options, signal: controller.signal });
    await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
    controller.abort();
    expect(getPluginUiWindowStates('project-1')).toEqual([]);
    finishMint();
    await expect(pending).rejects.toThrow('失效');
    expect(dispose).toHaveBeenCalledOnce();
    expect(opens()).toHaveLength(0);
  });

  it('does not let cancellation of a reused opener revoke the original session', async () => {
    await openPluginUiWindow(options);
    const controller = new AbortController();
    const pending = openPluginUiWindow({ ...options, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(dispose).not.toHaveBeenCalled();
    expect(getPluginUiWindowStates('project-1')).toHaveLength(1);
  });

  it('does not mark a failed context request as a completed bridge reply', async () => {
    await openPluginUiWindow(options);
    request.mockResolvedValueOnce({ ok: false, error: 'denied' });
    send();
    await vi.waitFor(() => expect(replies()).toHaveLength(1));
    expect(getPluginUiWindowStates('project-1')[0]).toMatchObject({ contextResponded: false, requestCount: 1 });
  });

  it('preserves the editor after a multibyte submit error and lets the user retry', async () => {
    await openWindowForTool('ai-canvas.ui-slice', 'slice-image');
    const prefix = '保存失败：' + '切'.repeat(336);
    request.mockResolvedValueOnce({ ok: false, error: `${prefix}🖼️` });
    const invoke = mocks.invoke.getMockImplementation()!;
    const encoder = new TextEncoder();
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'respond_plugin_ui_window_request' && args.reply.error
        && encoder.encode(args.reply.error).byteLength > 1024) throw new Error('插件回包格式无效');
      return invoke(command, args);
    });

    send('submit');
    await vi.waitFor(() => expect(finishRequest).toHaveBeenCalledOnce());
    expect(replies()[0][1].reply).toEqual({ ok: false, error: prefix });
    expect(closes()).toHaveLength(0);
    expect(dispose).not.toHaveBeenCalled();

    request.mockResolvedValueOnce({ ok: true, value: true });
    send('submit');
    await vi.waitFor(() => expect(replies()).toHaveLength(2));
    expect(replies()[1][1].reply).toEqual({ ok: true, value: true });
    expect(getPluginUiWindowStates('project-1')[0]).toMatchObject({ phase: 'awaiting-close' });
    expect(closes()).toHaveLength(0);
    send('close');
    await vi.waitFor(() => expect(closes()).toHaveLength(1));
  });

  it('keeps 2048 status polls separate from ordinary requests and retains their replay protection', async () => {
    await openPluginUiWindow(options);
    let first: PluginUiWindowEvent | undefined;
    for (let index = 0; index < 2048; index++) {
      const event: PluginUiWindowEvent = { type: 'request', binding, requestId: crypto.randomUUID(), kind: 'effect',
        payload: { type: 'video.replicaJob.status', jobId: 'video-replica-task-1' } };
      first ??= event;
      emit(event); await Promise.resolve(); await Promise.resolve();
    }
    expect(replies()).toHaveLength(2048); expect(dispose).not.toHaveBeenCalled();
    send(); await Promise.resolve(); await Promise.resolve();
    expect(replies()).toHaveLength(2049); expect(dispose).not.toHaveBeenCalled();
    emit(first!);
    expect(dispose).toHaveBeenCalledOnce(); expect(request).toHaveBeenCalledTimes(2049);
  });

  it('bounds the separate status budget while preserving the close escape hatch', async () => {
    await openPluginUiWindow(options);
    for (let index = 0; index < 2048; index++) {
      emit({ type: 'request', binding, requestId: crypto.randomUUID(), kind: 'effect',
        payload: { type: 'video.replicaJob.status', jobId: 'video-replica-task-1' } });
      await Promise.resolve(); await Promise.resolve();
    }
    send('close'); await Promise.resolve(); await Promise.resolve();
    expect(request).toHaveBeenLastCalledWith('close', {}); expect(dispose).not.toHaveBeenCalled();
    emit({ type: 'request', binding, requestId: crypto.randomUUID(), kind: 'effect',
      payload: { type: 'video.replicaJob.status', jobId: 'video-replica-task-1' } });
    expect(dispose).toHaveBeenCalledOnce(); expect(request).toHaveBeenCalledTimes(2049);
  });

  it('does not let extra fields disguised as status polling consume the observation budget', async () => {
    await openPluginUiWindow(options);
    for (let index = 0; index < 192; index++) {
      emit({ type: 'request', binding, requestId: crypto.randomUUID(), kind: 'effect',
        payload: { type: 'video.replicaJob.status', jobId: 'video-replica-task-1', parameters: { type: 'model.generate' } } });
      await Promise.resolve(); await Promise.resolve();
    }
    expect(request).toHaveBeenCalledTimes(192); expect(dispose).not.toHaveBeenCalled();
    send('effect');
    expect(dispose).toHaveBeenCalledOnce(); expect(request).toHaveBeenCalledTimes(192);
  });

  it('passes sequential slice reviews after the ordinary window budget and rejects a replay', async () => {
    await openWindowForTool('ai-canvas.ui-slice', 'slice-image');
    mocks.getUiSliceReviewSequence.mockImplementation((_pluginId, _toolId, payload) => payload?.uiSliceReviewSequence);
    for (let index = 0; index < 192; index++) {
      send();
      await Promise.resolve(); await Promise.resolve();
    }
    const review = (sequence: number) => emit({ type: 'request', binding, requestId: crypto.randomUUID(), kind: 'effect',
      payload: { type: 'model.generate', uiSliceReviewSequence: sequence } });
    for (let sequence = 1; sequence <= 200; sequence++) {
      review(sequence);
      await Promise.resolve(); await Promise.resolve();
    }
    expect(mocks.getUiSliceReviewSequence).toHaveBeenLastCalledWith('ai-canvas.ui-slice', 'slice-image',
      { type: 'model.generate', uiSliceReviewSequence: 200 });
    expect(request).toHaveBeenCalledTimes(392);
    expect(getPluginUiWindowStates('project-1')[0]).toMatchObject({ requestCount: 392, pendingRequests: 0 });
    review(1);
    expect(request).toHaveBeenCalledTimes(392);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it.each(['close', 'extra crop', 'replay'] as const)('keeps both slice budgets independent through %s', async (ending) => {
    await openWindowForTool('ai-canvas.ui-slice', 'slice-image');
    const crop = (): Extract<PluginUiWindowEvent, { type: 'request' }> => ({
      type: 'request', binding, kind: 'effect', requestId: crypto.randomUUID(),
      payload: { type: 'model.generate', uiSliceCrop: true },
    });
    const first = crop();
    emit(first);
    await Promise.resolve(); await Promise.resolve();
    for (let index = 0; index < 192; index++) {
      send();
      await Promise.resolve(); await Promise.resolve();
    }
    if (ending === 'replay') {
      emit(first);
      expect(dispose).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledTimes(193);
      return;
    }
    for (let index = 1; index < 2048; index++) {
      emit(crop());
      await Promise.resolve(); await Promise.resolve();
    }
    expect(request).toHaveBeenCalledTimes(192 + 2048);
    expect(dispose).not.toHaveBeenCalled();
    if (ending === 'close') {
      send('close');
      expect(request).toHaveBeenLastCalledWith('close', {});
    } else {
      emit(crop());
      expect(dispose).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledTimes(192 + 2048);
    }
  });

  it.each([
    ['com.example.review', 'slice-image', 'model.generate', true],
    ['ai-canvas.ui-slice', 'other-tool', 'model.generate', true],
    ['ai-canvas.ui-slice', 'slice-image', 'model.generate', false],
    ['ai-canvas.ui-slice', 'slice-image', 'settings.get', true],
  ] as const)('checks the slice budget identity and effect: %s %s %s %s', async (pluginId, toolId, type, uiSliceCrop) => {
    await openWindowForTool(pluginId, toolId);
    for (let index = 0; index < 192; index++) {
      send();
      await Promise.resolve(); await Promise.resolve();
    }
    emit({ type: 'request', binding, kind: 'effect', requestId: crypto.randomUUID(), payload: { type, uiSliceCrop } });
    expect(request).toHaveBeenCalledTimes(192);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('makes native windows available on desktop and preserves web fallback', async () => {
    expect(pluginUiWindowUnavailableReason()).toBeNull();
    mocks.isTauri.mockReturnValue(false);
    expect(pluginUiWindowUnavailableReason()).toContain('不是 Tauri');
    await expect(openPluginUiWindow(options)).rejects.toThrow('仅支持 Tauri');
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('opens via the exact native command and binding, then forwards only through its registered Channel', async () => {
    expect(await openPluginUiWindow(options)).toEqual(binding);
    expect(opens()[0]).toEqual(['open_plugin_ui_window', {
      options: { binding, exportName: 'VideoFrameReview', title: '逐帧拉片' }, channel: mocks.channels[0],
    }]);
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ exportName: 'dialog' }));
    const event = send();
    await vi.waitFor(() => expect(replies()).toHaveLength(1));
    expect(request).toHaveBeenCalledWith('context', {});
    expect(replies()[0][1]).toMatchObject({ binding, requestId: event.requestId, reply: { ok: true } });
    expect(finishRequest).toHaveBeenCalledOnce();
  });

  it('coalesces concurrent creation and focuses with the original session/channel, without re-minting', async () => {
    const [first, second] = await Promise.all([openPluginUiWindow(options), openPluginUiWindow(options)]);
    expect(first).toEqual(second);
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(opens()).toHaveLength(2);
    expect(opens()[1][1].channel).toBe(opens()[0][1].channel);
    expect(opens()[1][1].options.exportName).toBe('VideoFrameReview');
    expect(mocks.channels).toHaveLength(1);
    expect(dispose).not.toHaveBeenCalled();
  });

  it('restarts only after replying and confirming the old native window close, with a fresh session and Channel', async () => {
    let restart!: () => void;
    let finishClose!: () => void;
    const create = mocks.create.getMockImplementation()!;
    mocks.create.mockImplementation(async (input) => {
      if (mocks.create.mock.calls.length > 1) { binding = fixtureBinding(); active = true; }
      restart = input.onRestart;
      return create(input);
    });
    mocks.invoke.mockImplementation(async (command, input) => {
      if (command === 'open_plugin_ui_window') return { binding: input.options.binding, reused: false };
      if (command === 'close_plugin_ui_window') await new Promise<void>((resolve) => { finishClose = resolve; });
    });
    await openPluginUiWindow(options);
    const oldBinding = binding;
    finishRequest.mockImplementationOnce(() => restart());
    const event = send('effect');
    await vi.waitFor(() => expect(closes()).toHaveLength(1));
    expect(replies()[0][1]).toMatchObject({ binding: oldBinding, requestId: event.requestId });
    expect(mocks.invoke.mock.invocationCallOrder[mocks.invoke.mock.calls.findIndex(([command]) => command === 'respond_plugin_ui_window_request')])
      .toBeLessThan(mocks.invoke.mock.invocationCallOrder[mocks.invoke.mock.calls.findIndex(([command]) => command === 'close_plugin_ui_window')]);
    expect(dispose).toHaveBeenCalledOnce(); expect(mocks.create).toHaveBeenCalledOnce();
    expect(getPluginUiWindowStates('project-1')).toEqual([]);
    finishClose();
    await vi.waitFor(() => expect(opens()).toHaveLength(2));
    expect(mocks.create.mock.calls[1][0]).toMatchObject({ startNewReplica: true, nodeId: options.nodeId, exportName: options.exportName });
    expect(binding.sessionId).not.toBe(oldBinding.sessionId);
    expect(opens()[1][1].options.binding).toEqual(binding);
    expect(mocks.channels).toHaveLength(2);
    mocks.channels[0].onmessage({ ...event, requestId: crypto.randomUUID() });
    expect(request).toHaveBeenCalledOnce();
  });

  it('does not mint a replacement session when the old native close fails', async () => {
    await openPluginUiWindow(options);
    const restart = mocks.create.mock.calls[0][0].onRestart;
    mocks.invoke.mockRejectedValueOnce(new Error('transport failed'));
    restart();
    await vi.waitFor(() => expect(closes()).toHaveLength(1));
    await vi.waitFor(() => expect(mocks.getState().showToast).toHaveBeenCalledWith(expect.stringContaining('未确认'), 'error'));
    expect(mocks.create).toHaveBeenCalledOnce(); expect(opens()).toHaveLength(1);
    expect(active).toBe(false); expect(getPluginUiWindowStates('project-1')).toEqual([]);
  });

  it.each(['project', 'revision'] as const)('does not restart across a %s change while closing the old window', async (change) => {
    let finishClose!: () => void;
    await openPluginUiWindow(options);
    mocks.invoke.mockImplementationOnce(() => new Promise<void>((resolve) => { finishClose = resolve; }));
    mocks.create.mock.calls[0][0].onRestart();
    await vi.waitFor(() => expect(closes()).toHaveLength(1));
    if (change === 'project') mocks.getState().currentProjectId = 'project-2';
    else mocks.getState().installedPlugins = [{ ...plugin, revisionDigest: 'd'.repeat(64) }];
    finishClose();
    await vi.waitFor(() => expect(mocks.getState().showToast).toHaveBeenCalledWith(expect.stringContaining('新会话未能打开'), 'error'));
    expect(mocks.create).toHaveBeenCalledOnce(); expect(opens()).toHaveLength(1);
  });

  it.each(['sessionId', 'projectId', 'nodeId', 'canvasRevision', 'pluginId', 'toolId', 'sourceDigest', 'revisionDigest', 'uiDigest'])(
    'rejects a Channel event with a mismatched %s, without replying to its claimed identity', async (field) => {
      await openPluginUiWindow(options);
      const wrong = ['sessionId', 'projectId', 'nodeId', 'canvasRevision'].includes(field)
        ? { ...binding, [field]: field === 'canvasRevision' ? 8 : 'forged' }
        : { ...binding, identity: { ...binding.identity, [field]: 'forged' } };
      emit({ type: 'request', binding: wrong, requestId: crypto.randomUUID(), kind: 'effect', payload: {} });
      expect(request).not.toHaveBeenCalled();
      expect(replies()).toHaveLength(0);
      expect(dispose).toHaveBeenCalledOnce();
      expect(closes()[0][1]).toEqual({ binding });
    },
  );

  it('rejects replayed request IDs without executing an effect twice', async () => {
    await openPluginUiWindow(options);
    const event = send('effect');
    await vi.waitFor(() => expect(replies()).toHaveLength(1));
    emit(event);
    expect(request).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('rejects an event whose canvas lease was changed while retaining the legacy binding fields', async () => {
    const expectedContext = { kind: 'canvas' as const, schemaVersion: 2 as const, modelGeneration: 0,
      runtimeEpoch: 'test-process', projectId: 'owner', projectEpoch: 2, canvasId: 'project-1', episodeId: null,
      canvasEpoch: 3, canvasRevision: 7 };
    binding = { ...binding, expectedContext };
    await openPluginUiWindow(options);
    emit({ type: 'request', binding: { ...binding, expectedContext: { ...expectedContext, canvasEpoch: 4 } },
      requestId: crypto.randomUUID(), kind: 'effect', payload: {} });
    expect(request).not.toHaveBeenCalled();
    expect(replies()).toHaveLength(0);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('revokes on native close, drops late results and ignores subsequent events', async () => {
    let finish!: (reply: { ok: boolean }) => void;
    request.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await openPluginUiWindow(options);
    send('effect');
    emit({ type: 'closed', binding, reason: 'plugin-changed' });
    expect(dispose).toHaveBeenCalledOnce();
    expect(closes()).toHaveLength(0);
    finish({ ok: true });
    await Promise.resolve();
    expect(replies()).toHaveLength(0);
    send();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('revokes native state when the host broker invalidates its lease', async () => {
    await openPluginUiWindow(options);
    revoke();
    expect(dispose).toHaveBeenCalledOnce();
    expect(closes()).toHaveLength(1);
    send();
    expect(request).not.toHaveBeenCalled();
  });

  it('cleans up failed opens and refuses to adopt a native session whose Channel is not owned', async () => {
    mocks.invoke.mockResolvedValueOnce({ binding: fixtureBinding(), reused: true });
    await expect(openPluginUiWindow(options)).rejects.toThrow('创建身份不匹配');
    expect(dispose).toHaveBeenCalledOnce();
    expect(closes()[0][1]).toEqual({ binding });
  });

  it('closes a late native open again after host revocation raced its registration', async () => {
    let finish!: (value: { binding: PluginUiWindowBinding; reused: boolean }) => void;
    mocks.invoke.mockImplementation((command) => command === 'open_plugin_ui_window'
      ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve());
    const pending = openPluginUiWindow(options);
    await vi.waitFor(() => expect(opens()).toHaveLength(1));
    revoke();
    expect(closes()).toHaveLength(1);
    finish({ binding, reused: false });
    await expect(pending).rejects.toThrow('失效');
    expect(closes()).toHaveLength(2);
  });

  it('also revokes a late focus operation if native state was removed while focusing', async () => {
    await openPluginUiWindow(options);
    let finish!: (value: { binding: PluginUiWindowBinding; reused: boolean }) => void;
    mocks.invoke.mockImplementation((command) => command === 'open_plugin_ui_window'
      ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve());
    const pending = openPluginUiWindow(options);
    await vi.waitFor(() => expect(opens()).toHaveLength(2));
    revoke();
    finish({ binding, reused: false });
    await expect(pending).rejects.toThrow('身份不匹配');
    expect(closes()).toHaveLength(2);
  });

  it('revokes resources on submit but closes only after the plugin has acknowledged success using close', async () => {
    await openPluginUiWindow(options);
    let acknowledge!: () => void;
    mocks.invoke.mockReturnValueOnce(new Promise<void>((resolve) => { acknowledge = resolve; }));
    send('submit');
    await vi.waitFor(() => expect(replies()).toHaveLength(1));
    expect(finishRequest).not.toHaveBeenCalled();
    expect(closes()).toHaveLength(0);
    expect(dispose).toHaveBeenCalledOnce();
    acknowledge();
    await Promise.resolve();
    expect(closes()).toHaveLength(0);
    send('effect');
    await vi.waitFor(() => expect(replies()).toHaveLength(2));
    expect(replies()[1][1].reply).toMatchObject({ ok: false });
    expect(request).toHaveBeenCalledTimes(1);
    send('close');
    await vi.waitFor(() => expect(closes()).toHaveLength(1));
    expect(finishRequest).not.toHaveBeenCalled();
    expect(closes()).toHaveLength(1);
  });

  it('reclaims a submitted native window after a bounded wait if its close acknowledgement never arrives', async () => {
    vi.useFakeTimers();
    try {
      await openPluginUiWindow(options);
      send('submit');
      await vi.advanceTimersByTimeAsync(0);
      expect(closes()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(closes()).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it('fails closed on reply transport errors and does not claim success', async () => {
    await openPluginUiWindow(options);
    mocks.invoke.mockRejectedValueOnce(new Error('transport failed'));
    send('submit');
    await vi.waitFor(() => expect(closes()).toHaveLength(1));
    expect(finishRequest).not.toHaveBeenCalled();
    expect(mocks.getState().showToast).toHaveBeenCalledWith(expect.stringContaining('桥接失败'), 'error');
  });

  it('reports an unconfirmed native close while keeping the host lease revoked', async () => {
    await openPluginUiWindow(options);
    mocks.invoke.mockRejectedValueOnce(new Error('offline'));
    revoke();
    await vi.waitFor(() => expect(mocks.getState().showToast).toHaveBeenCalledWith(expect.stringContaining('未确认'), 'error'));
    expect(active).toBe(false);
  });

  it('refuses stale plugin launchers or project changes before minting', async () => {
    await expect(openPluginUiWindow({ ...options, plugin: { ...plugin, revisionDigest: 'd'.repeat(64) } })).rejects.toThrow('revision');
    const pending = openPluginUiWindow(options);
    mocks.getState().currentProjectId = 'project-2';
    await expect(pending).rejects.toThrow('项目上下文已变化');
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
