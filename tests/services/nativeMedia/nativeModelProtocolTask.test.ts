/** 固定协议恢复合同；不发起网络请求。测试源码待用户运行。 */
import { webcrypto } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { GRSAI_H3_PROTOCOL } from '../../../src/services/ai/grsaiModels';
import { nativeProtocolTaskDigest, nativeProtocolTaskIdContext, captureNativeProtocolContext,
  resolveNativeProtocolContext, validateNativeProtocolContext, nativeProtocolQueryDigest,
  nativeMediaProtocolRequestDigest } from '../../../src/services/ai/nativeMedia/nativeModelProtocolTask';

afterEach(() => vi.unstubAllGlobals());
it('原任务 ID 可重建查询；依赖输入、响应其他字段或危险路径的协议拒绝', () => {
  expect(nativeProtocolTaskIdContext(GRSAI_H3_PROTOCOL, 'original-task')).toEqual({ submit: { id: 'original-task' } });
  const other = structuredClone(GRSAI_H3_PROTOCOL);
  other.poll!.path += '&prompt={{prompt}}';
  expect(() => nativeProtocolTaskIdContext(other, 'original-task')).toThrow('任务 ID');
  const unsafe = structuredClone(GRSAI_H3_PROTOCOL);
  unsafe.response.taskIdPath = '__proto__.id';
  expect(() => nativeProtocolTaskIdContext(unsafe, 'original-task')).toThrow('任务 ID');
  expect(() => nativeProtocolTaskIdContext(GRSAI_H3_PROTOCOL, '../other-task')).toThrow('任务 ID');
});
it('模型或查询协议改变会改变冻结摘要', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const original = await nativeProtocolTaskDigest('model-a', GRSAI_H3_PROTOCOL);
  expect(await nativeProtocolTaskDigest('model-b', GRSAI_H3_PROTOCOL)).not.toBe(original);
  const changed = structuredClone(GRSAI_H3_PROTOCOL); changed.poll!.path += '&v=2';
  expect(await nativeProtocolTaskDigest('model-a', changed)).not.toBe(original);
});
it('原生视频请求摘要稳定绑定重复的内联素材及原参数', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const text = `data:video/mp4;base64,${'A'.repeat(2 * 1024 * 1024)}`;
  const request = (reference: string, prompt = '镜头平移') => ({
    model: 'remote-video', prompt, referenceVideoUrl: reference, videoUrls: [reference],
  });
  const original = await nativeMediaProtocolRequestDigest(request(text));

  expect(original).toMatch(/^[a-f0-9]{64}$/);
  expect(await nativeMediaProtocolRequestDigest(request(text))).toBe(original);
  expect(await nativeMediaProtocolRequestDigest(request(text.slice(0, -1) + 'B'))).not.toBe(original);
  expect(await nativeMediaProtocolRequestDigest(request(text, '镜头推近'))).not.toBe(original);
  const literalMarker = '\0' + '0';
  expect(await nativeMediaProtocolRequestDigest({ first: text, second: literalMarker }))
    .not.toBe(await nativeMediaProtocolRequestDigest({ first: literalMarker, second: text }));
});
it('图片别名和 Google parts 共用一次正文摘要，仍区分 MIME 和素材内容', async () => {
  const digest = vi.fn(webcrypto.subtle.digest.bind(webcrypto.subtle));
  vi.stubGlobal('crypto', { subtle: { digest } });
  const image = 'A'.repeat(1024 * 1024 + 4);
  const request = (mime: string, data: string) => {
    const url = `data:${mime};base64,${data}`;
    return { imageUrls: [url], inlineReferences: [url], googleImageParts: [{ inlineData: { mimeType: mime, data } }] };
  };
  const first = await nativeMediaProtocolRequestDigest(request('image/png', image));
  // 一份正文拆成两块，最后再对变量结构和两块摘要做一次汇总。
  expect(digest).toHaveBeenCalledTimes(3);
  expect(await nativeMediaProtocolRequestDigest(request('image/jpeg', image))).not.toBe(first);
  expect(await nativeMediaProtocolRequestDigest(request('image/png', image.slice(1) + 'B'))).not.toBe(first);
});
it('仅冻结原查询依赖的其他响应标量，重启不需要原响应和生成请求', () => {
  const protocol = structuredClone(GRSAI_H3_PROTOCOL);
  protocol.poll!.path = '/query?job={{submit.id}}&region={{submit.data.region}}&model={{model}}';
  const context = captureNativeProtocolContext(protocol, { id: 'original-task', data: { region: 'cn-beijing' },
    apiKey: 'DO-NOT-COPY', result: { url: 'https://untrusted.invalid/private' } }, { model: 'model-v1', prompt: 'DO-NOT-COPY' });
  expect(context).toEqual({ submit: { id: 'original-task', data: { region: 'cn-beijing' } }, model: 'model-v1' });
  expect(resolveNativeProtocolContext(protocol, 'original-task', context)).toEqual(context);
  expect(() => resolveNativeProtocolContext(protocol, 'another-task', context)).toThrow('原任务');
  expect(() => resolveNativeProtocolContext(protocol, 'original-task', { submit: { id: 'original-task' } })).toThrow('上下文');
});
it('凭据、地址、危险属性和过大上下文不能借查询投影落盘', () => {
  expect(() => validateNativeProtocolContext({ token: 'private' })).toThrow();
  expect(() => validateNativeProtocolContext({ id: 'https://untrusted.invalid/task' })).toThrow();
  expect(() => validateNativeProtocolContext({ id: 'C:/private/task' })).toThrow();
  const getter = vi.fn(() => 'never-read');
  const value = Object.defineProperty({}, 'id', { get: getter, enumerable: true });
  expect(() => validateNativeProtocolContext(value)).toThrow(); expect(getter).not.toHaveBeenCalled();
  expect(() => validateNativeProtocolContext({ rows: Array.from({ length: 129 }, () => 'id') })).toThrow();
  const protocol = structuredClone(GRSAI_H3_PROTOCOL); protocol.poll!.path += '?id={{submit.extra}}';
  expect(() => captureNativeProtocolContext(protocol, { id: 'task', extra: 'configured-secret' }, {}, ['configured-secret'])).toThrow('凭据');
});
it('引用映射只改变提交模板时，查询摘要稳定；查询或模型变化仍失效', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const changed = structuredClone(GRSAI_H3_PROTOCOL); changed.submit.body = { model: '{{model}}', images: '{{imageUrls}}' };
  expect(await nativeProtocolQueryDigest('model', changed)).toBe(await nativeProtocolQueryDigest('model', GRSAI_H3_PROTOCOL));
  changed.poll!.path += '?version=next';
  expect(await nativeProtocolQueryDigest('model', changed)).not.toBe(await nativeProtocolQueryDigest('model', GRSAI_H3_PROTOCOL));
});
