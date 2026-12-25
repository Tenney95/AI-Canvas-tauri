import { MissingGlb, record, remoteId, signedLink, type ModelAdapter } from './transport';
import type { ModelProfile } from './catalog';

export function segmentPayload(input: string, granularity: string, hint: string) {
  return { seg_type: 'model', input, granularity, ...(hint && { hint }),
    transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] };
}

function outputFile(reply: Record<string, unknown>, profile?: ModelProfile) {
  if (profile?.format === 'tripo') {
    const output = record(reply.output ?? {});
    return profile.operation === 'segment' ? output.seg_model_url : output.model_url;
  }
  const files = Array.isArray(reply.data) ? reply.data.map(record).filter((entry) =>
    profile?.format === 'rodin' ? typeof entry.name === 'string' && /\.glb$/i.test(entry.name) : entry.type === 'glb') : [];
  return files.length === 1 ? files[0].url : undefined;
}

export const tokenHub: ModelAdapter = {
  build(profile, { images, prompt, faces }) {
    if (profile.format === 'tripo') return { prompt, texture: false, pbr: false, face_limit: faces };
    if (profile.format === 'rodin') return { prompt, tier: 'Gen-2.5-Medium', material: 'None',
      mesh_mode: 'Raw', quality_override: faces, geometry_file_format: 'glb' };
    return {
      ...(profile.operation === 'text' ? { prompt } : { image_base64: images[0].slice(images[0].indexOf(',') + 1) }),
      generate_type: profile.texture ? 'Normal' : 'Geometry', face_count: faces, face_strict_mode: true,
      ...(profile.texture && { enable_pbr: false, tex_fmt: 'jpeg', tex_res: '2k' }),
    };
  },
  submit: (profile, payload) => ({ method: 'POST', path: '/v1/api/3d/submit', body: { model: profile.model, ...payload } }),
  receipt: (reply) => remoteId(reply.id),
  query: (profile, id) => ({ method: 'POST', path: '/v1/api/3d/query', body: { model: profile.model, id: remoteId(id) } }),
  result(reply, id, profile) {
    if (reply.id !== undefined && reply.id !== id) throw new Error('三维任务编号不符');
    if (reply.status === 'failed') return { status: 'failed' };
    if (reply.status === 'queued' || reply.status === 'in_progress') return { status: 'pending' };
    if (reply.status !== 'completed') throw new Error('三维建模响应无效');
    const url = outputFile(reply, profile);
    if (!url) throw new MissingGlb('三维建模响应无效');
    const credits = reply.result_credit_consumed ?? reply.credits_consumed;
    return { status: 'complete', url: signedLink(url),
      ...(typeof credits === 'number' && Number.isFinite(credits) && credits >= 0 && { credits }) };
  },
};
