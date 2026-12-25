import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CinemaLibraryPanel from '../../src/components/director/CinemaLibraryPanel';
import ModelStudio from '../../src/components/director/ModelStudio';
import ModelGenerationForm from '../../src/components/director/ModelGenerationForm';
import { initialModelView } from '../../src/types/model3d';
import DirectorCinemaDialog from '../../src/components/director/DirectorCinemaDialog';
import { type CinemaEditor, useCinemaEditor } from '../../src/components/director/useCinemaEditor';
import { useAppStore } from '../../src/store/useAppStore';
import { isTauriEnv } from '../../src/services/fileService';
import { cinemaExample } from '../../src/services/director/cinema/blueprints';
import { modelPath, type CinemaModelEntry } from '../../src/types/cinemaLibrary';

// Render the client view with the live Zustand snapshot, including the selected project.
vi.mock('../../src/store/useAppStore', async (original) => {
  const app = await original<typeof import('../../src/store/useAppStore')>();
  return { ...app, useAppStore: Object.assign(
    <T,>(select: (s: ReturnType<typeof app.useAppStore.getState>) => T) => select(app.useAppStore.getState()),
    app.useAppStore,
  ) };
});
afterEach(() => useAppStore.setState(useAppStore.getInitialState(), true));

vi.mock('../../src/services/fileService', async (original) => ({
  ...await original<typeof import('../../src/services/fileService')>(), isTauriEnv: vi.fn(() => true),
}));
vi.mock('../../src/components/director/useCinemaEditor', () => ({ useCinemaEditor: vi.fn() }));
vi.mock('../../src/components/shared/ModalOverlay', () => ({ default: ({ children }: React.PropsWithChildren) => children }));
vi.mock('../../src/components/nodes/shared/MentionEditor', () => ({ default: () => null }));

const file = (hash: string, kind: 'glb' | 'sculta' = 'glb') => {
  const sha256 = hash.repeat(64);
  return { relativePath: modelPath(kind, sha256), sha256, bytes: 2048 };
};
const entry: CinemaModelEntry = { id: 'car', name: '黄蜂赛车', versions: [
  { kind: 'glb', file: file('a'), source: file('b', 'sculta'), addedAt: 1 },
  { kind: 'glb', file: file('c'), addedAt: 2 },
] };

function editorWithModels(models: CinemaModelEntry[]) {
  useAppStore.setState({ currentProjectId: 'project',
    dramaAssets: { ...useAppStore.getState().dramaAssets, cinemaModels: models } });
  const scene = cinemaExample();
  if (models.length) scene.actors[0].model = { kind: 'glb', modelId: entry.id, revision: entry.versions[0].file.sha256 };
  const editor = { current: { scene }, nodeId: 'test', scene, desktop: true, locked: false, playing: false,
    description: '', frame: 0, count: scene.duration * 24, ready: true, rate: 1, volume: 1 } as CinemaEditor;
  return { editor, scene };
}

describe('Project 3D asset panel', () => {
  it('only offers geometry changes for the full version bound to the current node and never includes its source file', () => {
    editorWithModels([entry]);
    const binding = { kind: 'glb' as const, modelId: entry.id, revision: entry.versions[0].file.sha256 };
    const visible = { binding, view: initialModelView() };
    useAppStore.setState({ nodes: [{ id: 'model', type: 'ai-3d', position: { x: 0, y: 0 },
      data: { type: 'ai-3d', label: '赛车', model3d: visible } }] });
    const form = (initial: 'edit' | 'segment', modelId = entry.id) => renderToStaticMarkup(
      <ModelGenerationForm initial={initial} locked={false} nodeId="model" jobs={[]}
        visible={{ ...visible, binding: { ...binding, modelId } }} submit={vi.fn()} />);
    const edit = form('edit');
    expect(edit).toContain('刷选');
    expect(edit).toContain('将完整原始 GLB、选区和指令发给 Meshy');
    expect(edit).not.toContain('.sculta');
    expect(edit).toContain('请先配置对应的三维建模连接');
    const segment = form('segment');
    expect(segment).toContain('同版 GLB 地址');
    expect(segment).not.toContain('允许改变整个模型');
    expect(form('edit', 'same-digest-other-asset')).toContain('请先把完整 GLB 保存到 3D 模型节点');
  });
  it('can start a procedural model with no director or asset in the project', () => {
    editorWithModels([]);
    const html = renderToStaticMarkup(<ModelStudio request={{ projectId: 'project', newShape: true }} />);
    expect(html).toContain('新建程序造型');
    expect(html).toContain('导入造型 JSON');
    expect(html).toContain('预览本地换色');
    expect(html).toContain('生成改型');
    expect(html).not.toContain('同步到镜头');
  });
  it('explains the desktop requirement in the web demo without offering native writes', () => {
    vi.mocked(isTauriEnv).mockReturnValueOnce(false);
    const html = renderToStaticMarkup(<ModelStudio request={{ projectId: 'project' }} />);
    expect(html).toContain('仅桌面版可查看本地模型');
    expect(html).not.toContain('导入 GLB');
  });
  it('shows a standalone saved version and never substitutes the latest for a missing pin', () => {
    editorWithModels([entry]);
    const open = (revision: string) => renderToStaticMarkup(<ModelStudio request={{
      projectId: 'project', selection: { modelId: entry.id, kind: 'glb', revision },
    }} />);
    const pinned = open(entry.versions[0].file.sha256);
    expect(pinned).toContain('三维模型预览');
    expect(pinned).toContain('Sculta');
    expect(pinned).not.toContain('同步到镜头');
    const missing = open('0'.repeat(64));
    expect(missing).toContain('三维资产版本缺失');
    expect(missing).not.toContain('三维模型预览');
  });

  it('keeps a stable accessible name when the tab has a count', () => {
    vi.mocked(useCinemaEditor).mockReturnValue(editorWithModels([entry]).editor);
    const html = renderToStaticMarkup(<DirectorCinemaDialog nodeId="test" onClose={() => {}} />);
    expect(html).toContain('aria-label="三维资产"');
    expect(html).toContain('三维资产<small');
  });

  it('opens on the older pinned version including its own source and keeps sync separate', () => {
    const html = renderToStaticMarkup(<CinemaLibraryPanel {...editorWithModels([entry])} />);
    expect(html).toContain('黄蜂赛车');
    expect(html).toContain('当前版本');
    expect(html).toContain('Sculta');
    expect(html).toContain('原文件另存为');
    expect(html).toContain('同步到镜头');
    expect(html).not.toContain('确认同步');
    expect(html).toContain('恢复原造型');
    expect(html).not.toContain(entry.versions[0].file.relativePath);
  });

  it('puts the model pinned by this shot first without reordering stored entries', () => {
    const older = { ...entry, id: 'other', name: '车轮', versions: [{ ...entry.versions[0], file: file('d') }] };
    const data = editorWithModels([older, entry]);
    const html = renderToStaticMarkup(<CinemaLibraryPanel {...data} />);
    const items = html.slice(html.indexOf('cinema-library-list'));
    expect(items).toContain('title="黄蜂赛车"');
    expect(items.indexOf('title="黄蜂赛车"')).toBeLessThan(items.indexOf('title="车轮"'));
    expect(useAppStore.getState().dramaAssets.cinemaModels?.[0].id).toBe('other');
  });

  it('lets the first saved shape come from a different actor in an empty library', () => {
    const data = editorWithModels([]);
    data.scene.actors.push({ ...data.scene.actors[0], name: '其他飞行器', id: 'second' });
    const html = renderToStaticMarkup(<CinemaLibraryPanel {...data} />);
    expect(html).toContain('cinema-library-target');
    expect(html).toContain('其他飞行器');
  });

  it('offers both entry points before a project has any models', () => {
    const html = renderToStaticMarkup(<CinemaLibraryPanel {...editorWithModels([])} />);
    expect(html).toContain('导入 GLB');
    expect(html).toContain('造型入库');
    expect(html).not.toContain('试用替换');
  });
});
