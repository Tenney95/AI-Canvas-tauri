import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import DirectorCinemaViewport from '../../src/components/director/DirectorCinemaViewport';
import type { CinemaEditor } from '../../src/components/director/useCinemaEditor';
import { cinemaExample } from '../../src/services/director/cinema/blueprints';
import { CINEMA_FPS } from '../../src/services/director/cinema/schema';

const scene = cinemaExample('tide');
const count = scene.duration * CINEMA_FPS;

function preview(overrides: Partial<CinemaEditor> = {}) {
  const editor = {
    ready: true, locked: false, playing: false, frame: 53, count, progress: null,
    rate: 1, volume: 1, muted: false, ...overrides,
  } as CinemaEditor;
  return renderToStaticMarkup(<DirectorCinemaViewport scene={scene} editor={editor} />);
}

describe('电影预览的 UI Kit 播放栏', () => {
  it('共用一条控制栏，电影缩略图仍是唯一时间轴', () => {
    const html = preview();
    expect(html.match(/ui-video-player__control-row/g)).toHaveLength(1);
    expect(html).toContain('data-video-speed-trigger');
    expect(html).toContain('data-video-time-trigger');
    expect(html).toContain('ui-video-player__fullscreen-control');
    expect(html).toContain('0:02 / 0:12');
    expect(html).toContain('aria-label="镜头时间轴"');
    expect(html).toContain('data-frame="53"');
    expect(html).not.toMatch(/ui-video-player__progress|上一帧|下一帧|<video/);
  });

  it('展示实际播放、速度和静音状态，音量为零时可以解除静音', () => {
    const html = preview({ playing: true, rate: 1.75, muted: true, volume: 0.35 });
    expect(html).toContain('aria-label="暂停视频"');
    expect(html).toContain('1.75×');
    expect(html).toContain('aria-label="取消静音"');
    expect(preview({ volume: 0 })).toContain('aria-label="取消静音"');
    expect(preview({ volume: 0.35 })).toContain('aria-label="静音视频"');
  });

  it.each([{ locked: true }, { ready: false }])('锁定或加载期间阻止播放、调速、音量与拖帧 %j', (state) => {
    const html = preview(state);
    for (const label of ['播放视频', '播放速度', '静音视频', '视频音量', '镜头时间轴']) {
      const tag = html.match(new RegExp(`<(?:button|input) [^>]*aria-label="${label}"[^>]*>`))?.[0];
      expect(tag).toContain('disabled');
    }
  });

  it('最后一帧到达总时长，保留 Cycles 试帧标识与返回入口', () => {
    const html = preview({ frame: count - 1, trial: 'data:image/png;base64,AA==' });
    expect(html).toContain('0:12 / 0:12');
    expect(html).toContain('Cycles 精渲 · 第 288 帧');
    expect(html).toContain('aria-label="返回实时预览"');
  });
});
