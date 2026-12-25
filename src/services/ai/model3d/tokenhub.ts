import { record, remoteId, signedLink, type ModelAdapter } from './transport';

export const tokenHub: ModelAdapter = {
  submit: (profile, payload) => ({ method: 'POST', path: '/v1/api/3d/submit', body: { model: profile.model, ...payload } }),
  receipt: (reply) => remoteId(reply.id),
  query: (profile, id) => ({ method: 'POST', path: '/v1/api/3d/query', body: { model: profile.model, id: remoteId(id) } }),
  result(reply, id) {
    if (reply.id !== undefined && reply.id !== id) throw new Error('三维任务编号不符');
    if (reply.status === 'failed') return { status: 'failed' };
    if (reply.status === 'queued' || reply.status === 'in_progress') return { status: 'pending' };
    if (reply.status !== 'completed' || !Array.isArray(reply.data)) throw new Error('三维建模响应无效');
    const file = reply.data.map(record).find((entry) => entry.type === 'glb');
    const credits = reply.result_credit_consumed;
    return { status: 'complete', url: signedLink(file?.url),
      ...(typeof credits === 'number' && Number.isFinite(credits) && credits >= 0 && { credits }) };
  },
};
