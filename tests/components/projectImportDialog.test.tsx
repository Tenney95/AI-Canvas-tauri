/** 真实 React 生命周期回归：清理失败保留所有暂存句柄，业务提交成功不被清理错误覆盖。 */
import { act, type ReactNode } from 'react';
import { createHostRenderer, node, nodes, text, type HostNode } from './reactHostRenderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PreparedProjectImport, ProjectImportOptions } from '../../src/services/projectTransfer/projectImportService';
import type { NovelWriterDeliveryReview } from '../../src/services/projectTransfer/novelWriterDelivery';
import { NativeProjectImportPausedError, type NativeProjectImportProgress } from '../../src/services/projectTransfer/nativeProjectImportTransfer';
import { NativeUpdateDataLossConfirmationError } from '../../src/services/nativeProjectUpdatePreservation';
import { getNovelWriterProjectLineage, getNovelWriterProjectLinkState, linkNovelWriterProject } from '../../src/services/projectTransfer/novelWriterProjectLink';
import { isExternalDropCaptured } from '../../src/utils/dropCapture';
import * as projectStoreClient from '../../src/services/projectStore/client';

type NativeDrop = (event: { payload: { type: 'drop'; paths: string[]; position: { x: number; y: number } } }) => void;
const driver = vi.hoisted(() => ({
  prepare: vi.fn<() => Promise<PreparedProjectImport | null>>(), compare: vi.fn(), apply: vi.fn(),
  prepareDropped: vi.fn<(path: string) => Promise<PreparedProjectImport>>(),
  listenForDrop: vi.fn<(handle: NativeDrop) => Promise<() => void>>(),
  cleanup: vi.fn<(session: PreparedProjectImport) => Promise<void>>(), toast: vi.fn(),
  onClose: vi.fn(), onImported: vi.fn(),
}));
vi.mock('../../src/store/useAppStore', () => {
  const state = { projects: [{ id: 'native', name: '新结构作品', nativeView: {} }],
    prepareProjectImport: driver.prepare, previewProjectImport: driver.compare,
    importProject: driver.apply, showToast: driver.toast };
  return { useAppStore: Object.assign(<T,>(selector: (value: typeof state) => T) => selector(state), { getState: () => state }) };
});
vi.mock('../../src/services/projectTransfer/projectImportService', () => ({
  closePreparedProjectImport: driver.cleanup, prepareDroppedProjectImport: driver.prepareDropped, projectImportMediaPreview: () => null,
}));
vi.mock('../../src/services/projectTransfer/projectMergeV2Service', () => ({ resolveProjectMergeV2: () => ({ entities: [], media: [] }) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: () => ({ onDragDropEvent: driver.listenForDrop }) }));
vi.mock('../../src/i18n', () => ({ useT: () => (key: string) => key }));
vi.mock('../../src/components/shared/ModalOverlay', () => ({ default: ({ children }: { children: ReactNode }) => <section>{children}</section> }));
vi.mock('../../src/components/shared/Select', () => ({ default: ({ children, onChange }: { children: ReactNode; onChange: (value: string) => void }) =>
  <select onChange={(event) => onChange(event.target.value)}>{children}</select> }));

import ProjectImportDialog from '../../src/components/projectImport/ProjectImportDialog';

const renderer = createHostRenderer();
let container: HostNode;
let root: ReturnType<typeof renderer.createRoot> | undefined;
function session(id: string): PreparedProjectImport {
  return { id, stagingProjectId: `stage-${id}`, stagingFolder: id, archivePath: `${id}.aicanvas`, directory: id,
    manifest: { formatVersion: 4, exportedAt: 0, projectId: id, projectName: id, episodeCount: 0 },
    assets: [], nativeSource: {} as PreparedProjectImport['nativeSource'], disposed: false };
}
async function mount(reviewedDelivery?: NovelWriterDeliveryReview) {
  container = node('root');
  root = renderer.createRoot(container);
  await act(async () => {
    renderer.updateContainer(reviewedDelivery ? <ProjectImportDialog reviewedDelivery={reviewedDelivery} />
      : <ProjectImportDialog onClose={driver.onClose} onImported={driver.onImported} />, root!, null);
  });
}
async function click(label: string) {
  const button = nodes(container).find((value) => value.type === 'button' && (text(value) === label || value.props['aria-label'] === label));
  expect(button, `缺少按钮：${label}`).toBeDefined();
  expect(button!.props.disabled).not.toBe(true);
  await act(async () => { (button!.props.onClick as () => void)(); });
}

beforeEach(() => {
  vi.clearAllMocks(); driver.prepare.mockReset(); driver.cleanup.mockReset(); driver.apply.mockReset();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  driver.cleanup.mockImplementation(async (prepared) => { prepared.disposed = true; });
});
afterEach(async () => {
  if (root) await act(async () => { renderer.updateContainer(null, root!, null); });
  root = undefined;
  vi.unstubAllGlobals();
});

it('只暂存放在上传区内的单个项目包，读取后仍需确认导入', async () => {
  const unlisten = vi.fn();
  const elementFromPoint = vi.fn();
  driver.listenForDrop.mockResolvedValueOnce(unlisten);
  driver.prepareDropped.mockResolvedValueOnce(session('拖入的项目'));
  vi.stubGlobal('navigator', { platform: 'Win32' });
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {}, devicePixelRatio: 2 });
  vi.stubGlobal('document', { elementFromPoint });
  await mount();
  await vi.dynamicImportSettled();
  const dropzone = nodes(container).find((value) => value.props['aria-label'] === '选择项目包');
  expect(dropzone?.props.className).toContain('ui-dropzone');
  expect(isExternalDropCaptured()).toBe(true);
  const hit = {};
  Object.assign(dropzone!, { contains: (target: unknown) => target === hit });
  const handleDrop = driver.listenForDrop.mock.calls[0]![0];
  const drop = (paths: string[]) => act(async () => handleDrop({ payload: { type: 'drop', paths, position: { x: 40, y: 60 } } }));
  const archivePath = 'C:/测试/项目.AICANVAS';

  elementFromPoint.mockReturnValueOnce(null);
  await drop([archivePath]);
  expect(elementFromPoint).toHaveBeenCalledWith(20, 30);
  expect(driver.prepareDropped).not.toHaveBeenCalled();

  elementFromPoint.mockReturnValue(hit);
  await drop(['C:/测试/文档.txt']);
  expect(text(container)).toContain('请拖入一个 .aicanvas 项目包。');
  await drop([archivePath, 'C:/测试/另一项目.aicanvas']);
  expect(text(container)).toContain('请拖入一个 .aicanvas 项目包。');
  expect(driver.prepareDropped).not.toHaveBeenCalled();

  await drop([archivePath]);
  expect(driver.prepareDropped).toHaveBeenCalledExactlyOnceWith(archivePath);
  expect(text(container)).toContain('拖入的项目');
  expect(driver.apply).not.toHaveBeenCalled();
  expect(unlisten).toHaveBeenCalledOnce();
  expect(isExternalDropCaptured()).toBe(false);
});

it('导入选到无效目录时显示原因，改选有效目录后清除错误', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  driver.prepare.mockResolvedValueOnce(session('示例'));
  const pick = vi.spyOn(projectStoreClient, 'projectStorePickDirectory')
    .mockRejectedValueOnce(new Error('不能将操作系统保留目录作为项目目录'))
    .mockResolvedValueOnce({ candidateId: 'work', displayName: '作品', path: 'D:/作品', isFile: false, fileKind: 'directory' });
  try {
    await mount();
    await click('选择项目包');
    expect(text(container)).not.toMatch(/不可选(?:磁盘|系统)根目录/);
    await click('选择目录');
    expect(text(container)).toContain('不能将操作系统保留目录作为项目目录');
    expect(text(container)).toContain('默认保存根目录');
    await click('选择目录');
    expect(text(container)).toContain('D:/作品');
    expect(text(container)).not.toContain('不能将操作系统保留目录作为项目目录');
    expect(driver.apply).not.toHaveBeenCalled();
  } finally {
    pick.mockRestore();
  }
});

it.each(['关闭', '重新选择'] as const)('旧、新暂存均清理失败后，%s会重试两个句柄', async (retry) => {
  const old = session('旧项目包'), next = session('新项目包'), third = session('第三个项目包');
  driver.prepare.mockResolvedValueOnce(old).mockResolvedValueOnce(next).mockResolvedValueOnce(third);
  const attempted = new Set<PreparedProjectImport>();
  driver.cleanup.mockImplementation(async (prepared) => {
    prepared.disposed = true;
    if ((prepared === old || prepared === next) && !attempted.has(prepared)) {
      attempted.add(prepared); throw new Error('暂存目录正被占用');
    }
  });
  await mount(); await click('选择项目包'); await click('重新选择项目包');
  expect(driver.cleanup).toHaveBeenCalledWith(old); expect(driver.cleanup).toHaveBeenCalledWith(next);
  expect(old.disposed).toBe(true); expect(next.disposed).toBe(true);
  expect(text(container)).toContain('清理暂存素材失败，请重试关闭或重新选择项目包');
  expect(driver.onClose).not.toHaveBeenCalled(); expect(driver.onImported).not.toHaveBeenCalled();
  expect(driver.prepare).toHaveBeenCalledTimes(2);
  await click(retry === '关闭' ? '取消' : '重新选择项目包');
  expect(driver.cleanup.mock.calls.filter(([value]) => value === old).length).toBeGreaterThanOrEqual(2);
  expect(driver.cleanup.mock.calls.filter(([value]) => value === next)).toHaveLength(2);
  if (retry === '重新选择') {
    expect(text(container)).toContain(third.manifest.projectName);
    expect(third.disposed).toBe(false); expect(driver.onClose).not.toHaveBeenCalled();
    await click('取消'); expect(driver.cleanup).toHaveBeenCalledWith(third);
  }
  expect(driver.onClose).toHaveBeenCalledOnce();
});

it('导入已提交后清理失败只提示，不误报业务导入失败', async () => {
  const prepared = session('已导入项目包');
  driver.prepare.mockResolvedValueOnce(prepared); driver.apply.mockResolvedValueOnce('imported-project');
  driver.cleanup.mockImplementationOnce(async (value) => { value.disposed = true; throw new Error('暂存目录正被占用'); });
  await mount(); await click('选择项目包'); await click('导入为新项目');
  expect(driver.apply).toHaveBeenCalledWith(prepared, null, {}, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(driver.toast).toHaveBeenCalledWith('项目已导入，暂存目录清理失败，可在存储健康中检查', 'info');
  expect(driver.onImported).toHaveBeenCalledOnce(); expect(driver.onClose).not.toHaveBeenCalled();
  expect(nodes(container).filter((value) => value.props.role === 'alert')).toHaveLength(0);
});

it('v4 零集项目包支持选择更新或新建，分集数量不会显示负数', async () => {
  const prepared = session('零集剧集');
  prepared.manifest = { ...prepared.manifest, formatVersion: 4, episodeCount: 0 };
  driver.prepare.mockResolvedValueOnce(prepared); driver.apply.mockResolvedValueOnce('new-project');
  await mount(); await click('选择项目包');
  expect(text(container)).toContain('零集剧集 · 0 个分集');
  const radios = nodes(container).filter((value) => value.type === 'input' && value.props.type === 'radio');
  expect(radios[1].props.disabled).not.toBe(true);
  await click('导入为新项目');
  expect(driver.apply).toHaveBeenCalledWith(prepared, null, {}, expect.anything());
});

it('切换到更新已有项目后，禁用可选追加选项并展示新增输出历史数量', async () => {
  const prepared = session('含历史的 v4 包');
  const plan = { changes: [], alreadyApplied: false };
  const preview = { targetId: 'native', plan, baseStatus: 'found',
    nativeUpdate: { plan, pendingOutputs: [{ id: 'text-output' }], editorChoiceRequired: false },
  };
  driver.prepare.mockResolvedValueOnce(prepared); driver.compare.mockResolvedValueOnce(preview); driver.apply.mockResolvedValueOnce('native');
  await mount(); await click('选择项目包');
  const toggle = async (label: string) => {
    const element = nodes(container).find((value) => value.type === 'label' && text(value) === label)!;
    const input = nodes(element).find((value) => value.type === 'input')!;
    await act(async () => { (input.props.onChange as (event: unknown) => void)({ target: { checked: true } }); });
  };
  await toggle('聊天记录'); await toggle('项目记忆'); await toggle('更新已有项目');
  const select = nodes(container).find((value) => value.type === 'select')!;
  await act(async () => { (select.props.onChange as (event: unknown) => void)({ target: { value: 'native' } }); });
  expect(text(container).includes('可选追加')).toBe(false);
  await click('对比改动');
  expect(text(container)).toContain('输出历史 +1');
  await click('应用更新');
  expect(driver.apply).toHaveBeenCalledWith(prepared, preview, {}, expect.objectContaining({
    appendChat: false, appendMemories: false,
  }));
});

it('传输阶段显示进度，取消后普通提示可继续原操作，暂存仍可用于重试', async () => {
  const prepared = session('可续接项目包');
  driver.prepare.mockResolvedValueOnce(prepared);
  let report!: (progress: NativeProjectImportProgress) => void;
  driver.apply.mockImplementationOnce((_, __, ___, options: ProjectImportOptions) => new Promise((_, reject) => {
    report = options.onNativeProgress!;
    options.signal!.addEventListener('abort', () => reject(new NativeProjectImportPausedError('original-import', options.signal!.reason)), { once: true });
  }));
  await mount(); await click('选择项目包'); await click('导入为新项目');
  await act(async () => { report({ phase: 'backup' }); });
  expect(text(container)).toContain('正在准备更新前备份…');
  expect(nodes(container).some((value) => value.type === 'button' && text(value) === '取消导入')).toBe(false);
  await act(async () => { report({ phase: 'copy', percent: 42 }); });
  expect(text(container)).toContain('正在传输素材… 42%');
  await click('取消导入');
  expect(nodes(container).filter((value) => value.props.role === 'alert')).toHaveLength(0);
  expect(text(container)).toContain('可继续原操作');
  expect(driver.cleanup).not.toHaveBeenCalled();
  driver.apply.mockResolvedValueOnce('resumed-project');
  await click('导入为新项目');
  expect(driver.apply).toHaveBeenLastCalledWith(prepared, null, {}, expect.anything());
  expect(driver.onImported).toHaveBeenCalledOnce();
});

const novelWriterSlug = 'voice-probe';
const novelWriterLineage = `lineage-${novelWriterSlug}`;

function novelWriterArchive(packageVersion: 'current' | 'historical' = 'current'): PreparedProjectImport {
  const prepared = session('NovelWriter项目包');
  const revisionId = 'a'.repeat(64), exportedAt = 1_796_456_000_000;
  const rootProjectId = `series-${novelWriterSlug}`;
  const packageId = `pkg-${packageVersion === 'current' ? revisionId : novelWriterSlug}-${exportedAt}`;
  prepared.manifest = { ...prepared.manifest, formatVersion: 4, projectId: rootProjectId, exportedAt };
  prepared.nativeSource = {
    manifest: { projectKind: 'series', packageId, exportedAt, projectId: rootProjectId },
    payload: { exchange: { head: { revisionId } } },
    snapshot: { rootProjectId, lineageId: novelWriterLineage },
  } as NonNullable<PreparedProjectImport['nativeSource']>;
  return prepared;
}

function useLinkStorage() {
  const values = new Map<string, string>();
  vi.stubGlobal('window', { localStorage: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  } });
}

function reviewedRequest(): NovelWriterDeliveryReview {
  const prepared = novelWriterArchive();
  const plan = { changes: [], alreadyApplied: false };
  const preview = { sessionId: prepared.id, targetId: 'native', plan, nativeUpdate: {
    expected: { aggregate: { project: { id: 'native' } } },
    source: prepared.nativeSource, plan, pendingOutputs: [],
  } } as unknown as NovelWriterDeliveryReview['preview'];
  return { requestId: 'pending-request', targetId: 'native', projectName: '固定的关联画布', session: prepared, preview,
    assertTarget: vi.fn(), assertReady: vi.fn(), finish: vi.fn() };
}

it('接收确认只显示已关联画布，应用后返回已同步', async () => {
  useLinkStorage();
  const delivery = reviewedRequest();
  driver.apply.mockResolvedValueOnce('native');
  await mount(delivery);
  expect(text(container)).toContain('核对 NovelWriter 同步');
  expect(text(container)).toContain(delivery.projectName);
  expect(text(container)).not.toContain('选择项目包');
  expect(text(container)).not.toContain('导入为新项目');
  await click('应用更新');
  expect(delivery.assertTarget).toHaveBeenCalledWith(delivery.preview);
  expect(delivery.assertReady).toHaveBeenCalled();
  expect(driver.apply).toHaveBeenCalledWith(delivery.session, delivery.preview, {}, expect.objectContaining({ appendChat: false, appendMemories: false }));
  expect(delivery.finish).toHaveBeenCalledWith('applied');
});

it('取消接收确认不会修改已关联画布', async () => {
  const delivery = reviewedRequest();
  await mount(delivery);
  await click('取消');
  expect(driver.cleanup).toHaveBeenCalledWith(delivery.session);
  expect(driver.apply).not.toHaveBeenCalled();
  expect(delivery.finish).toHaveBeenCalledWith('cancelled');
});

async function compareNovelWriterUpdate(prepared: PreparedProjectImport, alreadyApplied = false) {
  const preview = { sessionId: prepared.id, targetId: 'native', plan: { changes: [], alreadyApplied }, nativeUpdate: {
    expected: { aggregate: { project: { id: 'native' } } },
    source: prepared.nativeSource, plan: { changes: [] }, pendingOutputs: [],
  } };
  driver.prepare.mockResolvedValueOnce(prepared);
  driver.compare.mockResolvedValueOnce(preview);
  if (alreadyApplied) driver.compare.mockResolvedValueOnce(preview);
  await mount(); await click('选择项目包');
  const updateRadio = nodes(container).find((value) => value.type === 'label' && text(value) === '更新已有项目');
  const input = nodes(updateRadio!).find((value) => value.type === 'input')!;
  await act(async () => { (input.props.onChange as (event: unknown) => void)({ target: { checked: true } }); });
  const select = nodes(container).find((value) => value.type === 'select')!;
  await act(async () => { (select.props.onChange as (event: unknown) => void)({ target: { value: 'native' } }); });
  await click('对比改动');
}

it('普通 v4 项目包导入成功后不建立 NovelWriter 关联', async () => {
  useLinkStorage();
  const prepared = session('普通项目包');
  driver.prepare.mockResolvedValueOnce(prepared);
  driver.apply.mockResolvedValueOnce('normal-v4-import');
  await mount(); await click('选择项目包'); await click('导入为新项目');
  expect(driver.cleanup).toHaveBeenCalledWith(prepared);
  expect(driver.apply).toHaveBeenCalledWith(prepared, null, {}, expect.anything());
  expect(getNovelWriterProjectLineage('normal-v4-import')).toBeNull();
});

it.each(['current', 'historical'] as const)('统一导入成功后关联已验证的 NovelWriter 原生项目 %s', async (version) => {
  useLinkStorage();
  const prepared = novelWriterArchive(version);
  driver.prepare.mockResolvedValueOnce(prepared);
  driver.apply.mockImplementationOnce(async () => {
    expect(getNovelWriterProjectLineage('imported-project')).toBeNull();
    return 'imported-project';
  });
  await mount(); await click('选择项目包'); await click('导入为新项目');
  expect(getNovelWriterProjectLineage('imported-project')).toBe(novelWriterLineage);
  expect(getNovelWriterProjectLinkState('imported-project')).toBe('linked');
  expect(driver.onImported).toHaveBeenCalledOnce();
});

it('仅匹配剧集与谱系名称的普通 v4 包导入后保持未关联', async () => {
  useLinkStorage();
  const prepared = novelWriterArchive();
  prepared.nativeSource!.manifest.packageId = '53b78380-3262-4e5f-a383-1d737f9f1516';
  driver.prepare.mockResolvedValueOnce(prepared);
  driver.apply.mockResolvedValueOnce('ordinary-import');
  await mount(); await click('选择项目包'); await click('导入为新项目');
  expect(driver.apply).toHaveBeenCalledWith(prepared, null, {}, expect.anything());
  expect(getNovelWriterProjectLineage('ordinary-import')).toBeNull();
});

it('已关联的 NovelWriter 来源禁止重复关联，但仍可作为独立副本导入', async () => {
  useLinkStorage();
  expect(linkNovelWriterProject('native', novelWriterLineage)).toBe(true);
  const prepared = novelWriterArchive();
  driver.prepare.mockResolvedValueOnce(prepared);
  driver.apply.mockResolvedValueOnce('independent-copy');
  await mount(); await click('选择项目包'); await click('导入为新项目');
  expect(text(container)).toContain('该 NovelWriter 作品已关联其他项目。请更新已关联的项目，或作为独立副本导入。');
  expect(driver.apply).not.toHaveBeenCalled();
  const checkbox = nodes(container).find((value) => value.type === 'label' && text(value) === '作为独立副本，开始新的协作来源');
  const input = nodes(checkbox!).find((value) => value.type === 'input')!;
  await act(async () => { (input.props.onChange as (event: unknown) => void)({ target: { checked: true } }); });
  await click('导入为新项目');
  expect(driver.apply).toHaveBeenCalledWith(prepared, null, {}, expect.objectContaining({ independent: true }));
  expect(getNovelWriterProjectLineage('independent-copy')).toBeNull();
  expect(getNovelWriterProjectLineage('native')).toBe(novelWriterLineage);
});

it('仅在向选定原生项目应用更新时显示同步，失败后清除状态', async () => {
  useLinkStorage();
  driver.apply.mockImplementationOnce(async () => {
    expect(getNovelWriterProjectLinkState('native')).toBe('syncing');
    expect(getNovelWriterProjectLinkState('another-project')).toBe('unlinked');
    throw new Error('模拟更新失败');
  });
  await compareNovelWriterUpdate(novelWriterArchive());
  expect(getNovelWriterProjectLinkState('native')).toBe('unlinked');
  await click('应用更新');
  expect(text(container)).toContain('模拟更新失败');
  expect(getNovelWriterProjectLinkState('native')).toBe('unlinked');
  expect(driver.onImported).not.toHaveBeenCalled();
});

it('已接收的共同版本只建立关联，不再次应用项目更新', async () => {
  useLinkStorage();
  await compareNovelWriterUpdate(novelWriterArchive(), true);
  await click('确认');
  expect(driver.compare).toHaveBeenCalledTimes(2);
  expect(driver.apply).not.toHaveBeenCalled();
  expect(getNovelWriterProjectLinkState('native')).toBe('linked');
});

it('原生更新触发可确认本机数据丢失时展示受影响明细，用户确认后携带条目 ID 继续应用', async () => {
  useLinkStorage();
  const warnings = [
    { id: 'list-item-removed|episode:ep-001:content|assetRoster.scenes[ep01-scene-03]', kind: 'list-item-removed' as const,
      scope: '分集「第1集」 · 分集内容', path: 'assetRoster.scenes[ep01-scene-03]', detail: '候试区 (ep01-scene-03)' },
    { id: 'field-removed|episode:ep-001:content|notes', kind: 'field-removed' as const,
      scope: '分集「第1集」 · 分集内容', path: 'notes', detail: '本机备注' },
  ];
  driver.apply
    .mockRejectedValueOnce(new NativeUpdateDataLossConfirmationError(warnings))
    .mockResolvedValueOnce('native');
  await compareNovelWriterUpdate(novelWriterArchive());
  await click('应用更新');

  expect(text(container)).toContain('以下 {count} 项本机数据在本次更新后将被移除或覆盖');
  expect(text(container)).toContain('候试区 (ep01-scene-03)');
  expect(text(container)).toContain('assetRoster.scenes[ep01-scene-03]');
  expect(text(container)).toContain('本机备注');
  expect(driver.onImported).not.toHaveBeenCalled();

  await click('已知晓，继续应用更新');
  expect(driver.apply).toHaveBeenNthCalledWith(2, expect.anything(), expect.anything(), {},
    expect.objectContaining({ confirmedDropIds: warnings.map((item) => item.id) }));
  expect(driver.onImported).toHaveBeenCalledOnce();
});
