import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DirectorCinemaDialog from '../../src/components/director/DirectorCinemaDialog';
import { useCinemaEditor, type CinemaEditor } from '../../src/components/director/useCinemaEditor';
import { cinemaExample } from '../../src/services/director/cinema/blueprints';
import { CINEMA_FPS } from '../../src/services/director/cinema/schema';
import { useAppStore } from '../../src/store/useAppStore';
import type { BaseNodeData } from '../../src/types';

// Use the selected node instead of Zustand's initial server snapshot.
vi.mock('../../src/store/useAppStore', async (original) => {
  const app = await original<typeof import('../../src/store/useAppStore')>();
  return { ...app, useAppStore: Object.assign(
    <T,>(select: (s: ReturnType<typeof app.useAppStore.getState>) => T) => select(app.useAppStore.getState()),
    app.useAppStore,
  ) };
});
vi.mock('../../src/services/fileService', async (original) => ({
  ...await original<typeof import('../../src/services/fileService')>(), isTauriEnv: () => true,
}));
vi.mock('../../src/components/director/useCinemaEditor', { spy: true });
vi.mock('../../src/components/shared/ModalOverlay', () => ({ default: ({ children }: React.PropsWithChildren) => children }));

// The sidebar mention editor mounts its picker into document.body, unavailable in SSR.
vi.mock('../../src/components/nodes/shared/MentionEditor', () => ({ default: () => null }));

const scene = cinemaExample('tide');
function dialog(overrides: Partial<CinemaEditor> = {}) {
  vi.mocked(useCinemaEditor).mockReturnValueOnce({
    current: { scene }, scene, nodeId: 'director', frame: 53, count: scene.duration * CINEMA_FPS,
    ready: true, playing: false, locked: false, desktop: false, description: '', instruction: '加宽两翼',
    target: { actorId: 'ship' }, progress: null, canRedesign: false, rate: 1, volume: 1,
    ...overrides,
  } as CinemaEditor);
  return renderToStaticMarkup(<DirectorCinemaDialog nodeId="director" onClose={() => {}} />);
}

describe('电影工程首次打开', () => {
  afterEach(() => useAppStore.setState(useAppStore.getInitialState(), true));

  function openNode(data: Partial<BaseNodeData> = {}) {
    useAppStore.setState({ currentProjectId: 'project', nodes: [{
      id: 'director', type: 'ai-director', position: { x: 0, y: 0 },
      data: { type: 'ai-director', label: '导演台', directorRuntimeKind: 'ai-cinema', ...data },
    }] });
    return renderToStaticMarkup(<DirectorCinemaDialog nodeId="director" onClose={() => {}} />);
  }

  it('新节点不载入示例或启动预览，保留描述框和可选示例', () => {
    const html = openNode();
    expect(html).toContain('还没有镜头');
    expect(html).toContain('镜头描述');
    expect(html).not.toMatch(/cinema-heading|镜头时间轴|场景对象|示例 · 尚未保存|正在读取电影工程|正在准备预览|保存工程/);
    const examples = html.match(/<button[^>]*data-example="(?:tide|rail)"[^>]*>/g);
    expect(examples).toHaveLength(2);
    expect(examples?.join('')).not.toContain('disabled');
  });

  it('无需先加载示例就能生成首个镜头', () => {
    const html = openNode({ directorCinemaPrompt: '沿着河岸缓慢推进', directorCinemaModel: 'general/local', directorCinemaProvider: 'general' });
    expect(html).toContain('还没有镜头');
    const generate = html.match(/<button[^>]*title="Shift\+Enter 生成镜头"[^>]*>/)?.[0];
    expect(generate).toBeDefined();
    expect(generate).not.toContain('disabled');
  });

  it('首个候选可放弃或采用，没有原版可对比', () => {
    const html = dialog({ current: undefined, target: null, desktop: true, preview: { scene, original: false, local: false } });
    expect(html).toContain('放弃');
    expect(html).toContain('采用');
    expect(html).not.toContain('版本对比');
  });

  it('已有工程等待读取，不显示空白或默认镜头', () => {
    const sha256 = 'a'.repeat(64);
    const html = openNode({ directorCinemaScene: { kind: 'project-file', relativePath: `director/cinema/${sha256}.json`, sha256, bytes: 200 } });
    expect(html).toContain('正在读取电影工程');
    expect(html).not.toMatch(/还没有镜头|镜头时间轴|本地示例/);
  });
});

describe('电影选区改型', () => {
  it('使用单行 AI 输入区，未选模型时仍可试用本地改型', () => {
    const html = dialog();
    expect(html).toContain('ui-ai-input__footer--single-row');
    expect(html).toContain('model-selector--pill');
    expect(html).toMatch(/<textarea[^>]*ui-ai-input__editor[^>]*maxLength="2000"/i);
    expect(html).toMatch(/<button[^>]*ui-ai-input__submit[^>]*disabled/);
    expect(html.match(/<button[^>]*aria-label="试用本地改型"[^>]*>/)?.[0]).not.toContain('disabled');
    expect(html).toContain('aria-label="取消选中"');
  });

  it.each([
    [{ actorId: 'ship' }, 53, '飞行器', '2.21s'],
    [{ actorId: 'ship', partId: 'wings' }, 60, '机翼组', '2.50s'],
  ] as const)('把 %j 的名字与秒数放在输入框之外', (target, frame, name, time) => {
    const html = dialog({ target, frame });
    const label = html.match(/<[^>]*class="cinema-selection-label"[^>]*>(.*?)<\/div>/)?.[1];
    expect(label).toContain(name);
    expect(label).toContain(time);
    expect(html.indexOf('cinema-selection-label')).toBeLessThan(html.indexOf('cinema-note'));
    expect(html.match(/class="cinema-note[^]*?textarea/)?.[0]).not.toContain(time);
  });

  it('锁定时保护输入框与本地操作', () => {
    const html = dialog({ locked: true });
    expect(html).toMatch(/<textarea[^>]*ui-ai-input__editor[^>]*disabled/);
    expect(html.match(/<button[^>]*aria-label="试用本地改型"[^>]*>/)?.[0]).toContain('disabled');
  });

  it('播放时隐藏输入和标注，保留电影时间轴', () => {
    const html = dialog({ playing: true });
    expect(html).not.toMatch(/cinema-selection-label|cinema-note|cinema-selection-line/);
    expect(html).toContain('aria-label="镜头时间轴"');
  });
});
