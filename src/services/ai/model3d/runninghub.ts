import { uploadRunningHubMedia } from '../providers/runninghubClient';
import { readRunningHubModelStatus } from '../providers/runninghubModelResult';
import { MissingGlb, record, signedLink, type ModelAdapter } from './transport';

function taskId(value: unknown) {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof id !== 'string' || !/^\d{1,30}$/.test(id)) throw new Error('未收到有效任务编号');
  return id;
}

function envelope(reply: Record<string, unknown>) {
  if (reply.code !== undefined && reply.code !== 0 && reply.code !== 200) throw new Error('三维建模请求未成功');
  const data = reply.data === undefined ? reply : record(reply.data);
  const id = taskId(data.taskId);
  if (reply.taskId !== undefined && taskId(reply.taskId) !== id) throw new Error('三维任务编号不符');
  return { data, id };
}

/** Model API only. The shared image/video parser deliberately excludes GLB and ZIP outputs. */
export const runningHub3D: ModelAdapter = {
  build: (profile, { images, faces }) => profile.format === 'hitem'
    ? { imageUrl: images[0], requestType: 'mesh', resolution: '1536', face: faces }
    : { imageUrl: images[0], faceCount: faces, generateType: 'Geometry' },
  async upload(connection, payload, signal) {
    const source = String(payload.imageUrl);
    if (!source.startsWith('data:image/')) throw new Error('请检查连线图片和建模参数');
    const file = await uploadRunningHubMedia(connection, source, 'image', signal, { sensitive: true });
    return { ...payload, imageUrl: signedLink(file.url) };
  },
  submit: (profile, payload) => ({ method: 'POST', path: '/openapi/v2/' + profile.model, body: payload }),
  receipt: (reply) => envelope(reply).id,
  query: (_profile, id) => ({ method: 'POST', path: '/openapi/v2/query', body: { taskId: taskId(id) } }),
  result(reply, id) {
    const task = envelope(reply);
    if (task.id !== id) throw new Error('三维任务编号不符');
    const status = readRunningHubModelStatus(task.data.status);
    if (status === 'FAILED') return { status: 'failed' };
    if (status === 'RUNNING' || status === 'QUEUED') return { status: 'pending' };
    if (status !== 'SUCCESS') throw new Error('三维建模响应无效');
    const files = Array.isArray(task.data.results) ? task.data.results.map(record).filter((file) => {
      if (typeof file.url !== 'string') return false;
      const format = String(file.outputType ?? '').toLowerCase().replace(/^\./, '');
      return format === 'glb' || (['', 'model', '3d', 'file'].includes(format) && /\.glb$/i.test(new URL(file.url).pathname));
    }) : [];
    if (files.length !== 1) throw new MissingGlb('三维建模响应无效');
    return { status: 'complete', url: signedLink(files[0].url) };
  },
};
