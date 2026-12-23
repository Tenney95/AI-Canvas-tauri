import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import DirectorCinemaDialog from '../../src/components/director/DirectorCinemaDialog';
import { useCinemaEditor, type CinemaEditor } from '../../src/components/director/useCinemaEditor';
import { cinemaExample } from '../../src/services/director/cinema/blueprints';
import { CINEMA_FPS } from '../../src/services/director/cinema/schema';

vi.mock('../../src/components/director/useCinemaEditor', () => ({ useCinemaEditor: vi.fn() }));
vi.mock('../../src/components/shared/ModalOverlay', () => ({ default: ({ children }: React.PropsWithChildren) => children }));

// The sidebar mention editor mounts its picker into document.body, unavailable in SSR.
vi.mock('../../src/components/nodes/shared/MentionEditor', () => ({ default: () => null }));

const scene = cinemaExample('tide');
function dialog(overrides: Partial<CinemaEditor> = {}) {
  vi.mocked(useCinemaEditor).mockReturnValue({
    current: { scene }, scene, nodeId: 'director', frame: 53, count: scene.duration * CINEMA_FPS,
    ready: true, playing: false, locked: false, desktop: false, description: '', instruction: '加宽两翼',
    target: { actorId: 'ship' }, progress: null, canRedesign: false, rate: 1, volume: 1,
    ...overrides,
  } as CinemaEditor);
  return renderToStaticMarkup(<DirectorCinemaDialog nodeId="director" onClose={() => {}} />);
}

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
