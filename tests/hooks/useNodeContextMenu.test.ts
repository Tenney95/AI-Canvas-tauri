import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AppState } from '../../src/store/useAppStore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const driver = vi.hoisted(() => ({
  state: {} as AppState,
  slots: [] as unknown[],
  index: 0,
}));

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: <T,>(initial: T) => {
    const index = driver.index++;
    if (!(index in driver.slots)) driver.slots[index] = initial;
    return [driver.slots[index], (value: T) => { driver.slots[index] = value; }];
  },
  useCallback: <T,>(callback: T) => callback,
  useMemo: <T,>(factory: () => T) => factory(),
  useEffect: () => undefined,
  useRef: <T,>(initial: T) => ({ current: initial }),
}));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: Object.assign((select: (state: AppState) => unknown) => select(driver.state), {
    getState: () => driver.state,
    setState: (patch: Partial<AppState>) => { driver.state = { ...driver.state, ...patch }; },
  }),
}));
vi.mock('../../src/services/plugins/pluginRuntime', () => ({ getAvailableNodePluginTools: () => [] }));
vi.mock('../../src/i18n', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/i18n')>(),
  useT: () => (value: string) => value,
}));

import { useNodeContextMenu } from '../../src/hooks/useNodeContextMenu';
import * as videoEditor from '../../src/services/videoEditorService';

class SelectionTextarea {
  isConnected = true;
  value = 'first\ncut\nlast';
  selectionStart = 6;
  selectionEnd = 9;
  nodeId = 'source';

  closest(selector: string) {
    return selector === '.text-selection-source' ? this
      : selector === '.react-flow__node' ? { getAttribute: () => this.nodeId } : null;
  }
}

const documentStub = { activeElement: null as SelectionTextarea | null };
const writeText = vi.fn<(text: string) => Promise<void>>();
const original = 'first\r\ncut\r\nlast';

function renderMenu() {
  driver.index = 0;
  let menu!: ReturnType<typeof useNodeContextMenu>;
  function MenuHarness() {
    menu = useNodeContextMenu();
    return null;
  }
  renderToStaticMarkup(createElement(MenuHarness));
  return menu;
}

function openMenu() {
  renderMenu().openMenu({ preventDefault() {}, stopPropagation() {}, clientX: 0, clientY: 0 } as React.MouseEvent, driver.state.nodes[0]);
  return renderMenu().menuProps;
}

beforeEach(() => {
  driver.slots = [];
  const node = { id: 'source', type: 'ai-markdown', position: { x: 0, y: 0 }, data: {
    label: '原文', type: 'ai-markdown', output: original,
  } } as const;
  driver.state = {
    currentProjectId: 'a', projectLoadStatus: 'ready', projectWorkspaceView: 'canvas', getCurrentRevision: () => 0,
    projects: ['a', 'b'].map((id) => ({ id, name: id, createdAt: 1, updatedAt: 1 })),
    nodes: [node], selectedNodeIds: [node.id], installedPlugins: [],
    clipboard: { nodes: [node], groups: [], projectId: 'a' }, setSelectedNodeIds: vi.fn(),
    updateNodeData: vi.fn(), showToast: vi.fn(),
  } as unknown as AppState;
  writeText.mockReset().mockResolvedValue(undefined);
  documentStub.activeElement = new SelectionTextarea();
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  vi.stubGlobal('window', { getSelection: () => null });
  vi.stubGlobal('document', documentStub);
  vi.stubGlobal('HTMLTextAreaElement', SelectionTextarea);
});

afterEach(() => vi.unstubAllGlobals());

describe('画布右键素材菜单', () => {
  it('右键剪辑打开时按系统浅色解析视频编辑器主题', async () => {
    const [node] = driver.state.nodes;
    const video = { ...node, type: 'source-video', data: { type: 'source-video', label: '视频', videoUrl: 'video.mp4' } } as const;
    driver.state = { ...driver.state, config: { ...driver.state.config, theme: 'system' }, nodes: [video] };
    vi.stubGlobal('window', { matchMedia: (query: string) => ({ matches: query === '(prefers-color-scheme: light)' }) });
    const openEditor = vi.spyOn(videoEditor, 'openVideoEditorForNodes').mockResolvedValue(undefined);
    try {
      await openMenu().onEditVideo?.();
      expect(openEditor).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectId: 'a', theme: 'light' }));
    } finally {
      openEditor.mockRestore();
    }
  });

  it('关闭时跳过节点扫描，多选剪辑按选择顺序送入可用素材', async () => {
    const [text] = driver.state.nodes;
    const video = { ...text, id: 'video', type: 'source-video', data: { type: 'source-video', label: '视频', videoUrl: 'video.mp4' } } as const;
    const image = { ...text, id: 'image', type: 'source-image', data: { type: 'source-image', label: '图片', imageUrl: 'image.png' } } as const;
    driver.state = { ...driver.state, config: { ...driver.state.config, theme: 'light' },
      nodes: [video, text, image], selectedNodeIds: [image.id, 'missing', text.id, video.id] };
    const find = vi.spyOn(driver.state.nodes, 'find');
    const openEditor = vi.spyOn(videoEditor, 'openVideoEditorForNodes').mockResolvedValue(undefined);

    expect(renderMenu().menuProps.onEditVideo).toBeUndefined();
    expect(find).not.toHaveBeenCalled();
    await openMenu().onEditVideo?.();

    expect(openEditor).toHaveBeenCalledExactlyOnceWith({ projectId: 'a', theme: 'light',
      nodes: [image, video].map(({ id, type, data }) => ({ id, type, data })) });
    expect(renderMenu().menuProps.onEditVideo).toBeUndefined();
  });
});

describe('画布右键文字剪切', () => {
  it.each(['rejected', 'unavailable'])('系统剪贴板写入失败时保留原文和节点剪贴板（%s）', async (failure) => {
    if (failure === 'unavailable') vi.stubGlobal('navigator', {});
    else writeText.mockRejectedValue(new Error('not authorized'));
    const clipboard = driver.state.clipboard;

    await openMenu().onCutText?.();

    expect(driver.state.updateNodeData).not.toHaveBeenCalled();
    expect(driver.state.clipboard).toBe(clipboard);
    expect(driver.state.showToast).toHaveBeenCalledExactlyOnceWith('复制失败', 'error');
  });

  it('菜单拿走焦点后仍剪切原选区，并保留文件的 CRLF', async () => {
    const menu = openMenu();
    expect(menu.hasTextSelection).toBe(true);
    documentStub.activeElement = null;

    await menu.onCutText?.();

    expect(writeText).toHaveBeenCalledExactlyOnceWith('cut');
    expect(driver.state.updateNodeData).toHaveBeenCalledExactlyOnceWith('source', { output: 'first\r\n\r\nlast' });
    expect(driver.state.clipboard.nodes).toEqual([]);
  });

  it.each(['切项目', '原文变更', '同节点改选', '选择另一个节点'])('系统剪贴板写入期间%s时保留当前正文', async (change) => {
    const menu = openMenu();
    let finish!: () => void;
    writeText.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const pending = menu.onCutText?.();
    if (change === '切项目') driver.state = { ...driver.state, currentProjectId: 'b' };
    if (change === '原文变更') {
      const [node] = driver.state.nodes;
      driver.state = { ...driver.state, nodes: [{ ...node, data: { ...node.data, output: 'new' } }] };
    }
    if (change === '同节点改选') documentStub.activeElement!.selectionStart = 0;
    if (change === '选择另一个节点') documentStub.activeElement = Object.assign(new SelectionTextarea(), { nodeId: 'another-node' });
    finish();

    await pending;

    expect(driver.state.updateNodeData).not.toHaveBeenCalled();
    expect(driver.state.showToast).toHaveBeenCalledExactlyOnceWith('画布已变化，请重新复制', 'error');
  });

  it('只识别右键节点自己的文字选区', () => {
    documentStub.activeElement!.nodeId = 'another-node';
    expect(openMenu().hasTextSelection).toBe(false);
  });
});
