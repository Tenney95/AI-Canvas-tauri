import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ImageConfig } from 'konva/lib/shapes/Image';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ComposerLayerNode from '../../src/components/nodes/shared/image/composer/ComposerLayerNode';
import { getComposerAlpha, prepareComposerAlpha } from '../../src/components/nodes/shared/image/composer/composerAlpha';
import { DEFAULT_ADJUSTMENTS, type ImageLayer } from '../../src/types/composerTypes';

const imageShape = vi.hoisted(() => vi.fn((_props: ImageConfig) => null));
vi.mock('react-konva', () => ({ Image: imageShape }));
vi.mock('konva', () => ({ default: {} }));
const nonce = process.env.CANVAS_TEST_NONCE ?? crypto.randomUUID();

afterEach(() => {
  vi.unstubAllGlobals();
  imageShape.mockClear();
});

function decoded(naturalWidth: number, naturalHeight: number) {
  return { naturalWidth, naturalHeight } as HTMLImageElement;
}

function pixels(alpha: (x: number, y: number) => number) {
  let top = 0;
  const context = {
    clearRect: vi.fn(),
    drawImage: (_image: HTMLImageElement, _x: number, y: number) => { top = y; },
    getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => {
      const data = new Uint8ClampedArray(width * height * 4);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) data[(y * width + x) * 4 + 3] = alpha(x, y + top);
      }
      return { data };
    }),
  };
  const canvas = { width: 0, height: 0, getContext: () => context };
  vi.stubGlobal('document', { createElement: () => canvas });
  return { canvas, context };
}

function renderImage(image: HTMLImageElement, locked = false) {
  const layer: ImageLayer = {
    id: nonce, type: 'image', src: 'asset://layer.png', image, name: '前景',
    width: image.naturalWidth, height: image.naturalHeight, x: 47, y: 25,
    rotation: 31, scaleX: -1.5, scaleY: 0.8, opacity: 1, visible: true, locked,
    blendMode: 'source-over', adjustments: { ...DEFAULT_ADJUSTMENTS },
  };
  const noop = () => {};
  renderToStaticMarkup(createElement(ComposerLayerNode, {
    layer, interactive: true, hidden: false, onSelect: noop, onDragMove: noop, onDragEnd: noop,
    onTransformEnd: noop, onBeginTextEdit: noop, registerNode: noop, onResourceIssue: noop,
  }));
  return imageShape.mock.lastCall![0];
}

function hitRects(props: ImageConfig) {
  const context = { beginPath: vi.fn(), rect: vi.fn(), fillStrokeShape: vi.fn() };
  expect(props.hitFunc).toBeTypeOf('function');
  props.hitFunc!(context as unknown as Parameters<NonNullable<ImageConfig['hitFunc']>>[0], {} as never);
  return context.fillStrokeShape.mock.calls.length ? context.rect.mock.calls : [];
}

describe('分层图片的主体选框和透明命中', () => {
  it('选框贴合偏心主体，透明空洞不响应，旋转和水平翻转后的原图坐标不变', () => {
    const image = decoded(11, 9);
    const { context } = pixels((x, y) => x >= 7 && x <= 9 && y >= 5 && y <= 7 && !(x === 8 && y === 6) ? 255 : 0);
    prepareComposerAlpha(image);
    prepareComposerAlpha(image);
    const props = renderImage(image);
    expect(props.crop).toEqual({ x: 7, y: 5, width: 3, height: 3 });
    expect(props).toMatchObject({ width: 3, height: 3, image, id: nonce, listening: true, draggable: true });
    expect(hitRects(props)).toEqual([[0, 0, 3, 1], [0, 1, 1, 1], [2, 1, 1, 1], [0, 2, 3, 1]]);
    const angle = props.rotation! * Math.PI / 180;
    const page = (x: number, y: number) => [
      props.x! + x * props.scaleX! * Math.cos(angle) - y * props.scaleY! * Math.sin(angle),
      props.y! + x * props.scaleX! * Math.sin(angle) + y * props.scaleY! * Math.cos(angle),
    ];
    expect(page(0.5 - props.offsetX!, 0.5 - props.offsetY!)).toEqual(page(7.5 - 11 / 2, 5.5 - 9 / 2));
    expect(renderImage(image, true)).toMatchObject({ listening: false, draggable: false });
    expect(context.getImageData).toHaveBeenCalledTimes(1);
    if (process.env.CANVAS_TEST_NONCE) console.info('AC-3 Konva image', props.id);
  });

  it('全透明层不绘制命中区，保留图层尺寸供侧栏选择', () => {
    pixels(() => 0);
    const image = decoded(5, 4);
    prepareComposerAlpha(image);
    expect(getComposerAlpha(image)?.bounds).toEqual({ x: 0, y: 0, width: 5, height: 4 });
    expect(hitRects(renderImage(image))).toEqual([]);
  });

  it('普通图未经登记不扫描，完全不透明的分层图沿用原矩形', () => {
    const { context } = pixels(() => 255);
    const image = decoded(10, 8);
    expect(renderImage(image)).toMatchObject({ width: 10, height: 8, offsetX: 5, offsetY: 4 });
    expect(context.getImageData).not.toHaveBeenCalled();
    prepareComposerAlpha(image);
    prepareComposerAlpha(image);
    expect(context.getImageData).toHaveBeenCalledTimes(1);
    expect(getComposerAlpha(image)).toBeUndefined();
  });

  it('分块读取保留最后一行最右边仅有一个透明度单位的像素，读取后释放画布', () => {
    const { context, canvas } = pixels((x, y) => x === 2047 && y === 130 ? 1 : 0);
    const image = decoded(2048, 131);
    prepareComposerAlpha(image);
    expect(getComposerAlpha(image)?.bounds).toEqual({ x: 2047, y: 130, width: 1, height: 1 });
    expect(context.getImageData).toHaveBeenCalledTimes(2);
    expect(context.clearRect).toHaveBeenCalledTimes(2);
    expect(canvas).toMatchObject({ width: 1, height: 1 });
  });

  it('高频透明条纹超过路径预算时保留准确的矩形边界', () => {
    pixels((x, y) => y >= 2 && x % 2 ? 255 : 0);
    const image = decoded(300, 220);
    prepareComposerAlpha(image);
    expect(getComposerAlpha(image)).toEqual({ bounds: { x: 1, y: 2, width: 299, height: 218 } });
  });

  it('无 DOM、超大尺寸和跨域读取失败都可降级', () => {
    vi.stubGlobal('document', undefined);
    const image = decoded(32, 32);
    prepareComposerAlpha(image);
    expect(getComposerAlpha(image)).toBeUndefined();
    const { context, canvas } = pixels(() => { throw new Error('SecurityError'); });
    prepareComposerAlpha(decoded(8193, 1));
    prepareComposerAlpha(decoded(8192, 8192));
    expect(context.getImageData).not.toHaveBeenCalled();
    prepareComposerAlpha(image);
    expect(context.getImageData).toHaveBeenCalledTimes(1);
    expect(getComposerAlpha(image)).toBeUndefined();
    expect(canvas).toMatchObject({ width: 1, height: 1 });
  });
});
