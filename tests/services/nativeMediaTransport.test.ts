/** 保证大型媒体传输不经逐字节 JSON 且不传视图以外的数据。 */
import { expect, it, vi } from 'vitest';
import { writeNativeMedia } from '../../src/services/nativeMediaTransport';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
it('sends large subviews with binary metadata and never retries a rejected write', async () => {
  const body = new Uint8Array(70002).fill(9);
  body[0] = 4;
  invoke.mockRejectedValueOnce(new Error('failed'));
  await expect(writeNativeMedia('项目', 'audio/wav', body.subarray(1, -1))).rejects.toThrow('failed');
  expect(invoke).toHaveBeenCalledTimes(1);
  const [name, bytes, options] = invoke.mock.calls[0];
  expect(name).toBe('write_native_project_media');
  expect(bytes).toBeInstanceOf(Uint8Array);
  expect(bytes.buffer.byteLength).toBe(70000);
  expect(bytes[0]).toBe(9);
  const meta = new TextDecoder().decode(Uint8Array.from(atob(options.headers['x-aic-media-meta']), (c) => c.charCodeAt(0)));
  expect(JSON.parse(meta)).toEqual({ projectId: '项目', mimeType: 'audio/wav' });
});
