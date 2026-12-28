import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutputHistoryEntry } from '../../src/types';
import OutputHistoryPanel, { CompactHistoryRow, HistoryDownloadActions } from '../../src/components/OutputHistoryPanel';
import * as pollManager from '../../src/services/pollManager';
import { useAppStore } from '../../src/store/useAppStore';
import { setLocale } from '../../src/i18n';
import { createHostRenderer, node, nodes } from './reactHostRenderer';

const hooks = vi.hoisted(() => ({ host: false, snapshots: [] as Array<{ subscribe: unknown; getSnapshot: () => unknown }> }));
vi.mock('framer-motion', async (original) => {
  const actual = await original<typeof import('framer-motion')>();
  // SSR 保留实际进场样式。交互测试的宿主没有真实 DOM，直接透传 ref 和动效参数。
  return { ...actual, motion: { get div() { return hooks.host ? 'div' : actual.motion.div; } } };
});
vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return { ...actual, useSyncExternalStore: <T,>(subscribe: (notify: () => void) => () => void,
    getSnapshot: () => T, _getServerSnapshot?: () => T) => {
    const media = subscribe === pollManager.subscribeMediaTasks;
    if (media) hooks.snapshots.push({ subscribe, getSnapshot });
    return actual.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  } };
});

const entry: OutputHistoryEntry = { id: 'history-1', projectId: 'p', nodeId: 'n', nodeLabel: '图片', timestamp: 1,
  prompt: '原提示词', output: '', nodeType: 'ai-image', provider: 'runninghubwf', model: 'wf', status: 'download_pending',
  recoveryTask: { projectId: 'p', nodeId: 'n', taskId: 'task-1', attemptId: 'attempt-1' } };
const noop = () => undefined;
beforeEach(() => {
  setLocale('zh-CN');
  // 通过 SSR 模拟客户端快照；Zustand 的默认 React 导入不会经过上面的命名导出 mock。
  const originalUseSyncExternalStore = React.useSyncExternalStore;
  vi.spyOn(React, 'useSyncExternalStore').mockImplementation(<T,>(
    subscribe: (notify: () => void) => () => void, getSnapshot: () => T,
  ) => originalUseSyncExternalStore(subscribe, getSnapshot, getSnapshot));
});

describe('输出历史面板', () => {
  it.each([false, true])('定位与面板关闭同次触发，失效项目不再定位，固定 %s', async (pinned) => {
    hooks.host = true;
    const events = Object.assign(new EventTarget(), { setTimeout: vi.fn(), clearTimeout: vi.fn() });
    vi.stubGlobal('window', events);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const focus = vi.fn();
    events.addEventListener('canvas-focus-node', (event) => focus((event as CustomEvent).detail));
    const initial = useAppStore.getInitialState();
    const setOpen = vi.fn();
    useAppStore.setState({ ...initial, historyPanelOpen: true, currentProjectId: 'p', historyProjectId: 'p',
      nodes: [{ id: 'n', position: { x: 0, y: 0 }, data: { label: '图片', type: 'ai-image' } }],
      config: { ...initial.config, outputHistoryPinned: pinned }, setHistoryPanelOpen: setOpen,
      outputHistoryRecords: [{ ...entry, nodeType: 'ai-text', status: 'success', recoveryTask: undefined }],
    }, true);
    const renderer = createHostRenderer();
    const container = node('root');
    const root = renderer.createRoot(container);
    try {
      await act(async () => { renderer.updateContainer(<OutputHistoryPanel />, root, null); });
      const link = nodes(container).find((item) => pinned ? String(item.props.className).includes('resource-history-row')
        : item.type === 'button' && item.props.children === '#图片');
      expect(link).toBeDefined();
      const locate = link!.props.onClick as () => void;
      locate();
      expect(focus).toHaveBeenCalledExactlyOnceWith({ nodeId: 'n', pulse: true });
      expect(setOpen).toHaveBeenCalledTimes(pinned ? 0 : 1);
      if (!pinned) expect(setOpen).toHaveBeenCalledWith(false);
      await act(async () => { useAppStore.setState({ currentProjectId: 'other' }); });
      locate();
      expect(focus).toHaveBeenCalledOnce();
      expect(setOpen).toHaveBeenCalledTimes(pinned ? 0 : 1);
    } finally {
      await act(async () => { renderer.updateContainer(null, root, null); });
      hooks.host = false;
      useAppStore.setState(initial, true);
    }
  });

  it('关闭时不读画布节点，打开时多条历史共用一次节点索引', () => {
    let reads = 0;
    const canvasNodes = Array.from({ length: 500 }, (_, index) => ({
      get id() { reads++; return String(index); },
      position: { x: 0, y: 0 }, data: { label: '图片', type: 'ai-image' as const },
    }));
    const initial = useAppStore.getInitialState();
    useAppStore.setState({ ...initial, currentProjectId: 'p', historyProjectId: 'p', historyPanelOpen: false,
      nodes: canvasNodes, outputHistoryRecords: Array.from({ length: 16 }, (_, index) => ({
        ...entry, id: String(index), nodeId: index ? '499' : 'missing', status: 'success', recoveryTask: undefined,
      })) }, true);
    try {
      reads = 0;
      renderToStaticMarkup(<OutputHistoryPanel />);
      expect(reads).toBe(0);
      useAppStore.setState({ historyPanelOpen: true });
      const html = renderToStaticMarkup(<OutputHistoryPanel />);
      expect(html).toContain('#图片');
      expect(html).toContain('节点已删除');
      expect(reads).toBeLessThanOrEqual(2 * canvasNodes.length + 2);
    } finally {
      useAppStore.setState(initial, true);
    }
  });

  it('固定小窗从近处淡入，普通抽屉从底部滑入，性能模式直接显示', () => {
    const render = (outputHistoryPinned: boolean, performanceMode = false) => {
      useAppStore.setState({ historyPanelOpen: true,
        config: { ...useAppStore.getInitialState().config, outputHistoryPinned, performanceMode } });
      return renderToStaticMarkup(<OutputHistoryPanel />).match(/<div data-resource-video-boundary[^>]*>/)?.[0];
    };
    const pinned = render(true);
    expect(pinned).toContain('opacity:0');
    expect(pinned).toContain('translateY(8px)');
    expect(render(false)).toContain('translateY(100%)');
    const reduced = render(true, true);
    expect(reduced).toContain('opacity:1');
    expect(reduced).not.toContain('translateY');
  });

  it('固定时按 Esc 收起主体，把主体内的焦点还给展开按钮，保留画布上的焦点', async () => {
    hooks.host = true;
    const events = Object.assign(new EventTarget(), { setTimeout: vi.fn(), clearTimeout: vi.fn() });
    vi.stubGlobal('window', events);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ historyPanelOpen: true,
      config: { ...useAppStore.getInitialState().config, outputHistoryPinned: true } });
    const renderer = createHostRenderer();
    const container = node('root');
    const root = renderer.createRoot(container);
    const escape = () => act(async () => {
      events.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
    });
    try {
      await act(async () => { renderer.updateContainer(<OutputHistoryPanel />, root, null); });
      const panel = nodes(container).find((item) => 'data-resource-video-boundary' in item.props)!;
      expect(panel.props.exit).toMatchObject({ opacity: 0, y: 8 });
      const button = nodes(container).find((item) => item.props['aria-label'] === '收起面板')!;
      const body = nodes(container).find((item) => item.props['aria-hidden'] === false)!;
      const filter = nodes(body).find((item) => item.type === 'button');
      expect(filter).toBeDefined();
      const focus = vi.fn();
      Object.assign(button, { focus });
      Object.assign(body, { contains: (target: unknown) => target === filter });
      vi.stubGlobal('document', { activeElement: filter });
      await escape();
      expect(focus).toHaveBeenCalledOnce();
      expect(button.props['aria-expanded']).toBe(false);
      expect(body.props).toMatchObject({ inert: true, 'aria-hidden': true });
      await act(async () => { (button.props.onClick as () => void)(); });
      expect(body.props.inert).toBe(false);
      vi.stubGlobal('document', { activeElement: node('canvas') });
      await escape();
      expect(focus).toHaveBeenCalledOnce();
    } finally {
      hooks.host = false;
      await act(async () => { renderer.updateContainer(null, root, null); });
    }
  });

  it('keeps a stable empty recovery snapshot while hidden and reads the latest snapshot after opening', () => {
    useAppStore.setState(useAppStore.getInitialState(), true);
    useAppStore.setState({ currentProjectId: 'p', historyPanelOpen: false });
    const initial: ReturnType<typeof pollManager.getMediaTaskSnapshot> = Object.freeze([{ projectId: 'p', nodeId: 'n',
      taskId: 'first-task', submitted: true, historyDownloadPending: true }]);
    const latest = Object.freeze([{ ...initial[0], taskId: 'latest-task' }]);
    const read = vi.spyOn(pollManager, 'getMediaTaskSnapshot').mockReturnValue(initial);
    const render = () => {
      hooks.snapshots = [];
      renderToStaticMarkup(<OutputHistoryPanel />);
      return hooks.snapshots.find((hook) => hook.subscribe === pollManager.subscribeMediaTasks)!.getSnapshot;
    };
    const hidden = render();
    const empty = hidden();
    expect(empty).toEqual([]);
    expect(hidden()).toBe(empty);
    expect(read).not.toHaveBeenCalled();
    read.mockReturnValue(latest);
    expect(hidden()).toBe(empty);
    expect(read).not.toHaveBeenCalled();
    useAppStore.setState({ historyPanelOpen: true });
    const visible = render();
    expect(visible()).toBe(latest);
    useAppStore.setState({ historyPanelOpen: false });
    read.mockClear();
    expect(render()()).toBe(empty);
    expect(read).not.toHaveBeenCalled();
  });

  it('提供重新下载与放弃，下载时同时禁用，来源不确定时禁用重试', () => {
    const render = (busy: boolean, available = true) => renderToStaticMarkup(<HistoryDownloadActions entry={entry}
      busy={busy} exists available={available} onRetry={noop} onAbandon={noop} />);
    const ready = render(false);
    expect(ready).toContain('重新下载'); expect(ready).toContain('放弃'); expect(ready).not.toContain('disabled');
    const busy = render(true);
    expect(busy).toContain('下载中…'); expect(busy.match(/disabled=""/g)).toHaveLength(2);
    expect(render(false, false).match(/disabled=""/g)).toHaveLength(1);
  });
  it.each([false, true])('中转视频历史只展示原回执的安全存储原因，固定面板 %s', (outputHistoryPinned) => {
    const snapshot: pollManager.MediaTaskSnapshot = {
      ...entry.recoveryTask!, submitted: true, historyDownloadPending: true, taskType: 'runninghub-model',
      mediaFailureDiagnostic: { kind: 'persistence', failureKind: 'disk_space' },
    };
    const read = vi.spyOn(pollManager, 'getMediaTaskSnapshot').mockReturnValue([snapshot]);
    const initial = useAppStore.getInitialState();
    useAppStore.setState({ ...initial, historyPanelOpen: true, currentProjectId: 'p', historyProjectId: 'p',
      config: { ...initial.config, outputHistoryPinned }, outputHistoryRecords: [
        { ...entry, nodeType: 'ai-video', error: 'private-url?signature=private-value' },
      ] }, true);
    try {
      const html = renderToStaticMarkup(<OutputHistoryPanel />);
      expect(html).toContain('目标磁盘空间不足');
      expect(html).toContain('重新下载');
      expect(html).not.toContain('private-');
      read.mockReturnValue([{ ...snapshot, attemptId: 'another' }]);
      const changed = renderToStaticMarkup(<OutputHistoryPanel />);
      expect(changed).toContain('无法确认原下载任务');
      expect(changed).not.toMatch(/磁盘空间不足|private-/);
    } finally {
      read.mockRestore();
      useAppStore.setState(initial, true);
    }
  });

  it('固定历史小窗也展示待下载和按钮，旧下载失败不显示为生成失败', () => {
    const render = (record: OutputHistoryEntry) => renderToStaticMarkup(<CompactHistoryRow entry={record} exists
      onLocate={noop} onDelete={noop} videoExpanded={false} onVideoExpandedChange={noop}
      recoveryBusy={false} recoveryAvailable={!!record.recoveryTask} onRetry={vi.fn()} onAbandon={vi.fn()} />);
    const pending = render(entry);
    expect(pending).toContain('待下载'); expect(pending).toContain('重新下载'); expect(pending).not.toContain('>失败<');
    const legacy = render({ ...entry, status: 'error', recoveryTask: undefined, error: '生成媒体未能写入项目目录：下载媒体失败' });
    expect(legacy).toContain('无法确认原下载任务'); expect(legacy).not.toContain('>失败<');
    expect(render({ ...entry, status: 'error', recoveryTask: undefined, error: '模型明确拒绝请求' })).toContain('>失败<');
    const abandoned = render({ ...entry, status: 'abandoned', recoveryTask: undefined });
    expect(abandoned).toContain('已放弃下载'); expect(abandoned).not.toContain('重新下载');
  });
});
