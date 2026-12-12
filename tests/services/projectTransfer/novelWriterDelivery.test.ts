/** Exercises the delivery observer with a native-project store and mailbox boundary. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { needsNovelWriterDeliveryReview, observeNovelWriterDelivery } from '../../../src/services/projectTransfer/novelWriterDelivery';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getState: vi.fn(),
  ready: vi.fn(),
  getLineage: vi.fn(),
  prepare: vi.fn(),
  close: vi.fn(),
  merge: vi.fn(),
  preview: vi.fn(),
  apply: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('../../../src/i18n', () => ({ t: (key: string) => key }));
vi.mock('../../../src/store/store.projects', () => ({ isNativeProjectReadyForDelivery: mocks.ready }));
vi.mock('../../../src/store/useAppStore', () => ({ useAppStore: { getState: mocks.getState } }));
vi.mock('../../../src/services/projectTransfer/novelWriterProjectLink', () => ({
  beginNovelWriterProjectSync: () => () => undefined,
  getNovelWriterProjectLineage: mocks.getLineage,
  subscribeNovelWriterProjectLink: () => () => undefined,
}));
vi.mock('../../../src/services/projectTransfer/projectImportService', () => ({
  prepareNovelWriterProjectImport: mocks.prepare,
  closePreparedProjectImport: mocks.close,
}));
vi.mock('../../../src/services/projectTransfer/projectMergeV2Service', () => ({ resolveProjectMergeV2: mocks.merge }));
vi.mock('../../../src/services/projectTransfer/projectOutputHistoryArchive', () => ({ assertSelectedOutputHistoryFiles: vi.fn() }));
vi.mock('../../../src/services/projectTransfer/projectArchiveV4', () => ({ readProjectArchiveV4Files: vi.fn() }));

const nonce = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const projectId = `canvas-${nonce}`;
const lineageId = `lineage-${nonce}`;
const targetId = `view-${nonce}`;
const request = { requestId: 'a'.repeat(64), projectId, lineageId, sha256: 'b'.repeat(64), bytes: 1 };
const project = { id: targetId, name: '同步测试作品', nativeView: { projectId, episodeId: null } };
const source = { snapshot: { lineageId }, payload: { exchange: { head: { canonicalVersion: 1, revisionId: `revision-${nonce}` } } } };
const session = { id: 'prepared', nativeSource: source, manifest: { formatVersion: 4 } };

function preview(changes: unknown[] = [], alreadyApplied = false) {
  const plan = { changes, alreadyApplied };
  return { sessionId: session.id, targetId, plan, nativeUpdate: {
    source, plan, pendingOutputs: [], expected: { aggregate: { project: { id: projectId } }, exchange: { lineageId } },
  } };
}

let stop: (() => void) | undefined;
let state: { projects: typeof project[]; projectInitialized: boolean; projectLoadStatus: string };
const responses = (status: string) => ['novelwriter_sync_respond', { requestId: request.requestId, status }];

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('window', {
    addEventListener: vi.fn(), removeEventListener: vi.fn(), setInterval, clearInterval,
  });
  state = { projects: [project], projectInitialized: true, projectLoadStatus: 'ready' };
  mocks.getState.mockImplementation(() => ({ ...state,
    previewProjectImport: mocks.preview, importProject: mocks.apply, showToast: mocks.toast,
  }));
  mocks.getLineage.mockReturnValue(lineageId);
  mocks.ready.mockReturnValue(true);
  mocks.prepare.mockResolvedValue(session);
  mocks.close.mockResolvedValue(undefined);
  mocks.preview.mockResolvedValue(preview());
  mocks.apply.mockResolvedValue(projectId);
  mocks.invoke.mockImplementation(async (command) => command === 'novelwriter_sync_list' ? [request] : undefined);
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.unstubAllGlobals();
});

it('publishes the exact linked project and acknowledges only after the existing import commits', async () => {
  const present = vi.fn();
  let commit: (value: string) => void = () => undefined;
  mocks.apply.mockImplementation(() => new Promise<string>((resolve) => { commit = resolve; }));
  stop = observeNovelWriterDelivery(present);
  await vi.waitFor(() => expect(mocks.apply).toHaveBeenCalledWith(session, preview(), {}, { appendChat: false, appendMemories: false }));
  expect(mocks.invoke).toHaveBeenCalledWith('novelwriter_sync_publish_bindings', { bindings: [
    { projectId, lineageId, projectName: project.name },
  ] });
  expect(mocks.invoke).not.toHaveBeenCalledWith(...responses('applied'));
  commit(projectId);
  await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith(...responses('applied')));
  expect(present).not.toHaveBeenCalled();
  expect(mocks.close).toHaveBeenCalledWith(session);
  console.info(`Committed test project ${projectId}`);
});

it.each([
  { label: 'conflict', change: { conflict: true, local: 'Mine', incoming: 'Theirs' } },
  { label: 'deletion', change: { conflict: false, automatic: 'incoming', local: { nested: ['Keep', 'Delete'] }, incoming: { nested: ['Keep'] } } },
])('opens review without writing on $label', async ({ change }) => {
  const present = vi.fn();
  mocks.preview.mockResolvedValue(preview([change]));
  stop = observeNovelWriterDelivery(present);
  await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith(...responses('needsReview')));
  expect(present).toHaveBeenCalledWith(expect.objectContaining({ targetId, requestId: request.requestId }));
  expect(mocks.apply).not.toHaveBeenCalled();
});

it('updates refreshed story-graph script evidence but reviews actual evidence or node deletion', () => {
  const old = { episodeId: 'ep-001', part: 'script', quote: '初始剧本 GUI_NW_422150309_BASE',
    sourceHash: 'a'.repeat(64), start: 0, end: 26 };
  const edited = { ...old, quote: '第一轮实时同步 GUI_NW_422150309_ONLINE',
    sourceHash: 'b'.repeat(64), start: 2, end: 33 };
  const event = { id: 'sg.event.ep001', kind: 'event', origin: 'ai', episodeIds: ['ep-001'], evidence: [old] };
  // The mocked merge boundary only needs the populated preview fields in this fixture.
  const review = (nodes: unknown[], localEvent = event, conflict = false) => needsNovelWriterDeliveryReview(
    preview([{ kind: 'project', field: 'content.storyGraph', automatic: 'incoming', conflict,
      local: { nodes: [localEvent] }, incoming: { nodes } }]) as unknown as Parameters<typeof needsNovelWriterDeliveryReview>[0]);
  expect(review([{ ...event, evidence: [edited] }])).toBe(false);
  expect(review([{ ...event, evidence: [] }])).toBe(true);
  expect(review([])).toBe(true);
  expect(review([{ ...event, evidence: [{ ...edited, episodeId: 'ep-002' }] }])).toBe(true);
  expect(review([{ ...event, evidence: [edited] }], event, true)).toBe(true);
  const manual = { ...event, origin: 'manual' };
  expect(review([{ ...manual, evidence: [edited] }], manual)).toBe(true);
});

it('refuses an ambiguous link before opening or mutating the archive', async () => {
  const present = vi.fn();
  state.projects.push({ ...project, id: 'other-view', nativeView: { projectId: 'other-project', episodeId: null } });
  stop = observeNovelWriterDelivery(present);
  await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith(...responses('rejected')));
  expect(mocks.invoke).toHaveBeenCalledWith('novelwriter_sync_publish_bindings', { bindings: [] });
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.apply).not.toHaveBeenCalled();
});

it('keeps the receipt pending review while a canvas editor has unsaved work', async () => {
  const present = vi.fn();
  mocks.ready.mockReturnValue(false);
  stop = observeNovelWriterDelivery(present);
  await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith(...responses('needsReview')));
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.apply).not.toHaveBeenCalled();
});

it('reports an already applied version without overwriting local edits again', async () => {
  mocks.preview.mockResolvedValue(preview([], true));
  stop = observeNovelWriterDelivery(vi.fn());
  await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith(...responses('noChanges')));
  expect(mocks.apply).not.toHaveBeenCalled();
});

it('coalesces focus changes during a read into one follow-up and drops pending work on stop', async () => {
  const lists = vi.fn();
  let release!: () => void;
  mocks.invoke.mockImplementation(async (command) => {
    if (command !== 'novelwriter_sync_list') return;
    lists();
    await new Promise<void>((resolve) => { release = resolve; });
    return [];
  });
  stop = observeNovelWriterDelivery(vi.fn());
  await vi.waitFor(() => expect(lists).toHaveBeenCalledOnce());
  const focus = vi.mocked(window.addEventListener).mock.calls.find(([name]) => name === 'focus')![1] as () => void;
  for (let i = 0; i < 100; i++) focus();
  expect(lists).toHaveBeenCalledOnce();
  release();
  await vi.waitFor(() => expect(lists).toHaveBeenCalledTimes(2));
  focus();
  stop();
  stop = undefined;
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(lists).toHaveBeenCalledTimes(2);
});
