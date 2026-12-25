import { MissingGlb, record, remoteId, signedLink, type ModelAdapter } from './transport';
import { bytePartsToBase64Async } from '../../fs/core';

const paths = { image: 'image-to-3d', text: 'text-to-3d', multi: 'multi-image-to-3d', edit: 'model-edit' } as const;

export async function meshEditPayload(bytes: Uint8Array, prompt: string, selection: number[], signal: AbortSignal) {
  return { prompt, model_url: 'data:model/gltf-binary;base64,' + await bytePartsToBase64Async([bytes], signal),
    ...(selection.length && { selection_face_indices: selection }) };
}

/** The v2 task object is different from v1. Never fall back to thumbnails or other formats. */
export const meshy: ModelAdapter = {
  build(profile, { images, prompt, faces }) {
    return {
      ai_model: profile.model, should_texture: false, should_remesh: true,
      topology: 'triangle', target_polycount: faces, target_formats: ['glb'],
      ...(profile.operation === 'text' ? { prompt }
        : profile.operation === 'multi' ? { image_urls: images } : { image_url: images[0] }),
    };
  },
  submit(profile, payload) {
    if (profile.operation === 'segment') throw new Error('三维建模配置不可用');
    return { path: '/openapi/v2/' + paths[profile.operation], method: 'POST', body: payload };
  },
  receipt: (reply) => remoteId(reply.id),
  query: (_profile, id) => ({ method: 'GET', path: '/openapi/v2/tasks/' + remoteId(id) }),
  result(reply, id) {
    if (reply.id !== id) throw new Error('三维任务编号不符');
    if (reply.status === 'PENDING' || reply.status === 'IN_PROGRESS') return { status: 'pending' };
    if (reply.status === 'FAILED' || reply.status === 'CANCELED') return { status: 'failed' };
    if (reply.status !== 'SUCCEEDED') throw new Error('三维建模响应无效');
    if (typeof reply.expires_at === 'number' && reply.expires_at <= Date.now()) return { status: 'expired' };
    const files = record(record(reply.output ?? {}).model_urls ?? {});
    if (!files.glb) throw new MissingGlb('三维建模响应无效');
    const credits = reply.consumed_credits;
    return { status: 'complete', url: signedLink(files.glb),
      ...(typeof credits === 'number' && Number.isFinite(credits) && credits >= 0 && { credits }) };
  },
};
