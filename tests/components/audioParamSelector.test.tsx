/**
 * audioParamSelector — 回归测试：LibAPI 音频参数控件。
 */
import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const driver = vi.hoisted(() => ({ open: true }));
vi.mock('react', async () => ({
  ...await vi.importActual<typeof import('react')>('react'),
  memo: <T,>(component: T) => component,
  useState: () => [driver.open, (open: boolean) => { driver.open = open; }],
  useRef: () => ({ current: null }),
  useEffect: () => undefined,
}));
vi.mock('../../src/i18n', () => ({ useT: () => (text: string) => text }));
import AudioParamSelector from '../../src/components/nodes/shared/AudioParamSelector';
import { getLibapiAudioCapability } from '../../src/services/ai/providers/libapiModelManifest';
import { resolveAudioParameterCapability } from '../../src/services/ai/mediaModelCapabilities';

interface ElementLike { type: unknown; props: Record<string, unknown> & { children?: unknown } }
function elements(tree: unknown): ElementLike[] {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return [];
  const element = tree as ElementLike;
  return [element, ...elements(element.props.children)];
}
function render(props: ComponentProps<typeof AudioParamSelector> = {}) {
  return elements(AudioParamSelector(props));
}
function summary(tree: ElementLike[]) {
  return tree.find((element) => String(element.props.className).includes('ui-schema-pill-label'))?.props.children;
}
function formats(tree: ElementLike[]) {
  return tree.filter((element) => String(element.props.className).includes('img-rp-quality-item'))
    .map((element) => element.props.children);
}
function select(tree: ElementLike[], label: string) {
  return tree.find((element) => element.props['aria-label'] === label)?.props;
}

beforeEach(() => { driver.open = true; });

describe('APIMart 音乐参数控件', () => {
  function music(model: string, props: ComponentProps<typeof AudioParamSelector> = {}) {
    const capability = resolveAudioParameterCapability('apimart/' + model, 'apimart', { providers: {} });
    const tree = render({ capability, musicTitle: '片尾', musicBpm: 104, musicDuration: 73, ...props });
    const input = (type?: string) => tree.find((el) => el.type === 'input' && el.props.type === type)?.props;
    return {
      title: input(), duration: input('range'), bpm: input('number'), auto: input('checkbox'),
      lyrics: tree.find((el) => el.type === 'textarea')?.props,
      tooltip: tree.find((el) => el.props.className === 'rh-toggle-switch')?.props['data-tooltip'],
      label: summary(tree),
    };
  }

  it.each(['suno', 'suno-v6', 'suno-v6-wild', 'suno-v6-mini'])('%s 只在手写歌词生效时显示标题和时长，摘要忽略旧节拍', (model) => {
    for (const musicLyrics of ['', ' \n ']) {
      const panel = music(model, { musicLyrics });
      expect(panel).toMatchObject({ title: undefined, duration: undefined, bpm: undefined, auto: undefined, label: '歌词' });
      expect(panel.lyrics?.value).toBe(musicLyrics);
    }
    const changed = vi.fn();
    const custom = music(model, { musicLyrics: '走向远方', onChangeMusicDuration: changed });
    expect(custom).toMatchObject({
      title: { value: '片尾', maxLength: 80 }, duration: { min: 10, max: 240, value: 73, step: 1 },
      lyrics: { value: '走向远方' }, auto: undefined, bpm: undefined, label: '73s',
    });
    (custom.duration!.onChange as (event: { target: { value: string } }) => void)({ target: { value: '10' } });
    expect(changed).toHaveBeenCalledExactlyOnceWith(10);
  });

  it.each(['flowmusic-lyria-3.5', 'suno-v6'])('%s 的旧自动歌词设置只能关闭，随后可继续使用原歌词', (model) => {
    const onChangeAutoGenerateLyrics = vi.fn();
    const props = { autoGenerateLyrics: true, musicLyrics: '原歌词', onChangeAutoGenerateLyrics };
    const old = music(model, props);
    expect(old.auto?.checked).toBe(true);
    expect(old.lyrics).toBeUndefined();
    expect(old.tooltip).toContain('关闭');
    expect(old.tooltip).not.toContain('先生成歌词');
    if (model === 'suno-v6') {
      expect(old).toMatchObject({ title: undefined, duration: undefined, bpm: undefined, label: '音乐参数' });
    } else {
      expect(old).toMatchObject({ title: { maxLength: 120 }, bpm: { value: 104 }, duration: { min: 1, max: 240 }, label: '73s · 104 BPM' });
    }
    expect(onChangeAutoGenerateLyrics).not.toHaveBeenCalled();
    (old.auto!.onChange as (event: { target: { checked: boolean } }) => void)({ target: { checked: false } });
    expect(onChangeAutoGenerateLyrics).toHaveBeenCalledExactlyOnceWith(false);
    const enabled = music(model, { ...props, autoGenerateLyrics: false });
    expect(enabled).toMatchObject({ auto: undefined, title: { value: '片尾' }, lyrics: { value: '原歌词' }, duration: { value: 73 } });
  });

  it('Flow Music 仍可先写词，Lyria 不新增写词步骤', () => {
    expect(music('flowmusic')).toMatchObject({ auto: { checked: false }, tooltip: '先生成歌词，再继续生成音乐' });
    expect(music('flowmusic', { autoGenerateLyrics: true })).toMatchObject({
      auto: { checked: true }, lyrics: undefined, title: { maxLength: 120 }, label: '73s · 104 BPM',
    });
    expect(music('flowmusic-lyria-3.5', { musicLyrics: '手写' })).toMatchObject({
      auto: undefined, lyrics: { value: '手写' }, title: { maxLength: 120 }, label: '73s · 104 BPM',
    });
  });
});

describe('LibAPI 音频参数控件', () => {
  it('GT 按已公布六声线、容器格式和连续语速显示默认与选择', () => {
    const onChangeVoice = vi.fn();
    const onChangeFormat = vi.fn();
    const onChangeSpeed = vi.fn();
    const tree = render({ capability: getLibapiAudioCapability('gt-4o-mini-tts'), onChangeVoice, onChangeFormat, onChangeSpeed });
    expect(summary(tree)).toBe('alloy · MP3 · 1x');
    expect(select(tree, '音色')?.options).toEqual(['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'].map((value) => ({ value, label: value })));
    expect(formats(tree)).toEqual(['MP3', 'OPUS', 'AAC', 'FLAC', 'WAV']);
    expect(tree.find((element) => element.type === 'input' && element.props.type === 'range')?.props)
      .toMatchObject({ min: 0.25, max: 4, step: 0.25, value: 1 });
    (select(tree, '音色')!.onChange as (value: string) => void)('nova');
    expect(onChangeVoice).toHaveBeenCalledExactlyOnceWith('nova');
    const wav = tree.find((element) => element.props.children === 'WAV' && typeof element.props.onClick === 'function')!;
    (wav.props.onClick as () => void)();
    expect(onChangeFormat).toHaveBeenCalledExactlyOnceWith('wav');
    expect(onChangeSpeed).not.toHaveBeenCalled();
  });

  it.each(['gm-3.1-flash-tts', 'gm-2.5-pro-tts'])('GM 型号 %s 只显示三十声线与 WAV，不借用其他平台语速', (id) => {
    const tree = render({ capability: getLibapiAudioCapability(id) });
    expect(summary(tree)).toBe('Zephyr · WAV');
    expect(select(tree, '音色')?.options).toHaveLength(30);
    expect(formats(tree)).toEqual(['WAV']);
    expect(select(tree, '语速')).toBeUndefined();
    expect(tree.some((element) => element.type === 'input' && element.props.type === 'range')).toBe(false);
  });

  it.each(['speech-2.8', 'doubao-tts-2.0'])('型号 %s 的自由音色 ID 必填，不注入 alloy 或添加克隆入口', (id) => {
    const onChangeVoice = vi.fn();
    const tree = render({ capability: getLibapiAudioCapability(id), onChangeVoice });
    const input = tree.find((element) => element.type === 'input' && element.props.placeholder === '填写平台提供的音色 ID')!;
    expect(input.props).toMatchObject({ value: '', required: true, 'aria-required': 'true', maxLength: 256 });
    expect(input.props.className).toContain('ui-input');
    expect(summary(tree)).toContain('请填写音色 ID');
    expect(summary(tree)).not.toContain('alloy');
    expect(select(tree, '语速')?.options).toHaveLength(6);
    expect(tree.some((element) => element.props.children === '+ 添加参考')).toBe(false);
    expect(formats(tree)).toEqual(id === 'speech-2.8' ? [] : ['MP3', 'WAV']);
    (input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'voice-platform-id' } });
    expect(onChangeVoice).toHaveBeenCalledExactlyOnceWith('voice-platform-id');
  });

  it('音乐仅保留标题和歌词，旧时长、BPM、自动歌词开关不误展示', () => {
    const tree = render({ capability: getLibapiAudioCapability('music'), musicTitle: '片尾曲', musicLyrics: '走向远方',
      musicDuration: 120, musicBpm: 90, autoGenerateLyrics: true });
    expect(summary(tree)).toBe('标题与歌词');
    expect(tree.find((element) => element.type === 'input' && element.props.maxLength === 120)?.props.value).toBe('片尾曲');
    expect(tree.find((element) => element.type === 'textarea')?.props.value).toBe('走向远方');
    expect(tree.some((element) => element.type === 'input' && ['range', 'number', 'checkbox'].includes(String(element.props.type)))).toBe(false);
    expect(select(tree, '音色')).toBeUndefined();
    expect(formats(tree)).toEqual([]);
  });

  it('没有运行期厂商合同时保留原有默认声音、格式和语速', () => {
    const tree = render({ purpose: 'speech' });
    expect(summary(tree)).toBe('alloy · WAV · 1x');
    expect(select(tree, '音色')?.options).toHaveLength(6);
    expect(formats(tree)).toEqual(['WAV', 'OPUS', 'AAC', 'FLAC', 'PCM']);
    expect(tree.find((element) => element.type === 'input' && element.props.type === 'range')?.props)
      .toMatchObject({ min: 0.25, max: 4, step: 0.05, value: 1 });
    expect(render()).toEqual([]);
  });
});
