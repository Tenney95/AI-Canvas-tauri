import { useAppStore } from '../../../store/useAppStore';
import type { ModelJob, ModelJobInput } from '../../../types/model3dJob';
import { readModel3D, type ModelView } from '../../../types/model3d';
import { modelLabel } from '../../../types/cinemaLibrary';
import { downloadModelGlb, isTauriEnv } from '../../fileService';
import { saveModelJob, listModelJobs } from '../../indexedDb/model3dJobs';
import { completeCanvasDerivation, registerCanvasDerivation, isCanvasDerivationFresh } from '../../canvasDerivationGuard';
import { captureLegacyCanvasContext } from '../../projectExecutionContext';
import { importProjectModel, InvalidModelResult, loadModelBytes, stageLibraryGlb } from '../../director/cinema/libraryFiles';
import { writeModelToCanvas } from '../../director/cinema/modelCanvas';
import { modelProfile, MESHY_3D, TOKENHUB_3D } from './catalog';
import { prepareModelInput } from './inputs';
import { tokenHub } from './tokenhub';
import { meshy } from './meshy';
import { modelRequest, resolveModelConnection, type ModelAdapter } from './transport';

const adapters = new Map<string, ModelAdapter>([[TOKENHUB_3D.id, tokenHub], [MESHY_3D.id, meshy]]);
const state = useAppStore.getState;
const stale = (): never => { throw new DOMException('三维建模上下文已变化', 'AbortError'); };

function getAdapter(id: string) {
  const adapter = adapters.get(id);
  if (!adapter) throw new Error('三维建模配置不可用');
  return adapter;
}

function scope(canvasId: string) {
  const context = captureLegacyCanvasContext(state());
  if (!isTauriEnv() || !context || context.canvasId !== canvasId || state().projectLoadStatus !== 'ready') return stale();
  return context;
}

function assertProject(job: ModelJob, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const context = scope(job.canvasId);
  if (context.projectId !== job.ownerId || context.projectEpoch !== job.projectEpoch || context.canvasEpoch !== job.canvasEpoch) stale();
}

async function assertReceipt(job: ModelJob, signal?: AbortSignal) {
  const rows = await listModelJobs(job.canvasId);
  const current = rows.find((item) => item.id === job.id);
  if (!current || current.revision !== job.revision || current.status !== job.status
    || current.inputHash !== job.inputHash || current.remoteId !== job.remoteId) return stale();
  assertProject(current, signal);
  return current;
}

export async function loadModelJobs(canvasId: string) {
  const rows = await listModelJobs(canvasId);
  const current = scope(canvasId);
  return rows.filter((job) => current.projectId === job.ownerId && current.projectEpoch === job.projectEpoch
    && current.canvasEpoch === job.canvasEpoch);
}

export async function submitModelJob(canvasId: string, nodeId: string, input: ModelJobInput, signal: AbortSignal) {
  const context = scope(canvasId);
  const original = state().nodes.find((n) => n.id === nodeId && n.data.type === 'ai-3d');
  if (!original) return stale();
  signal.throwIfAborted();
  const profile = modelProfile(input.profileId);
  const prompt = input.prompt?.trim();
  if (input.prompt !== undefined && (profile.operation !== 'text' || input.sourceIds.length || !prompt
    || prompt.length > (profile.maxPrompt ?? 0))) throw new Error('请检查建模描述和字符上限');
  if (!original.data.model3dInstanceId || (prompt && original.data.prompt !== prompt)) {
    state().updateNodeData(nodeId, { model3dInstanceId: original.data.model3dInstanceId || crypto.randomUUID(),
      ...(prompt && { prompt }) });
    state().incrementRevision();
  }
  const node = state().nodes.find((n) => n.id === nodeId && n.data.type === 'ai-3d');
  const instanceId = node?.data.model3dInstanceId;
  if (!node || !instanceId) return stale();
  const adapter = getAdapter(profile.provider);
  const guard = registerCanvasDerivation(state(), nodeId);
  if (!guard) return stale();
  const current = () => {
    signal.throwIfAborted();
    if (!isCanvasDerivationFresh(guard, state()) || state().nodes.find((n) => n.id === nodeId)?.data !== node.data) stale();
  };
  try {
    const connection = await resolveModelConnection(profile, state().config.providers, input.connectionId);
    const { payload, inputHash } = await prepareModelInput(nodeId, profile, input, signal, adapter);
    const request = adapter.submit(profile, payload);
    current();
    if (await state().saveCurrentProjectSilent(current) !== canvasId) throw new Error('无法保存三维任务回执');
    current();
    // Persist an unknown outcome before crossing the billable boundary. A restart must never replay a POST.
    const intent = await saveModelJob({ id: crypto.randomUUID(), version: 1, revision: 0, ownerId: context.projectId,
      projectEpoch: context.projectEpoch, canvasId, canvasEpoch: context.canvasEpoch, nodeId, instanceId,
      profileId: profile.id, connectionId: input.connectionId, connectionHash: connection.hash, inputHash,
      sourceIds: input.sourceIds, faces: input.faces, base: readModel3D(node.data.model3d)?.binding,
      createdAt: Date.now(), status: 'unknown' }, current);
    let id: string;
    try {
      current();
      if (state().config.providers[input.connectionId]?.apiKey.trim() !== connection.apiKey) return stale();
      const reply = await modelRequest(connection, request, signal);
      id = adapter.receipt(reply);
    } catch { return intent; }
    // Persist the ID even if the user has just switched projects. The CAS cannot resurrect a deleted receipt.
    return await saveModelJob({ ...intent, revision: 1, status: 'pending', remoteId: id });
  } finally { completeCanvasDerivation(guard); }
}

export async function checkModelJob(input: ModelJob, signal: AbortSignal, progress?: (bytes: number, total?: number) => void) {
  let job = await assertReceipt(input, signal);
  if (!job.remoteId || !['pending', 'downloading', 'incompatible'].includes(job.status)) return job;
  const profile = modelProfile(job.profileId);
  const adapter = getAdapter(profile.provider);
  const connection = await resolveModelConnection(profile, state().config.providers, job.connectionId);
  if (connection.hash !== job.connectionHash) return stale();
  const assertCurrent = () => assertProject(job, signal);
  const advance = (patch: Partial<ModelJob>) => saveModelJob({ ...job, revision: job.revision + 1, ...patch }, assertCurrent);
  if (profile.validHours && Date.now() - job.createdAt >= profile.validHours * 3600000) return advance({ status: 'expired' });
  assertCurrent();
  const reply = await modelRequest(connection, adapter.query(profile, job.remoteId), signal);
  const result = adapter.result(reply, job.remoteId);
  assertCurrent();
  if (result.status === 'pending') return job;
  if (result.status !== 'complete') return advance({ status: result.status });
  job = await advance({ status: 'downloading', credits: result.credits });
  const bytes = await downloadModelGlb(job.canvasId, result.url, { signal, assertCurrent,
    onProgress: (p) => progress?.(p.transferredBytes, p.totalBytes ?? undefined) });
  assertCurrent();
  try {
    const candidate = await stageLibraryGlb(job.canvasId, bytes, signal, assertCurrent);
    return await advance({ status: 'ready', ...candidate });
  } catch (cause) {
    if (cause instanceof InvalidModelResult) return advance({ status: 'incompatible' });
    throw cause;
  }
}

export async function dismissModelJob(input: ModelJob) {
  const job = await assertReceipt(input);
  return saveModelJob({ ...job, revision: job.revision + 1, status: 'dismissed' }, () => assertProject(job));
}

function boundNode(job: ModelJob) {
  const node = state().nodes.find((n) => n.id === job.nodeId && n.data.type === 'ai-3d');
  if (!node || node.data.model3dInstanceId !== job.instanceId) return;
  const current = readModel3D(node.data.model3d);
  if (JSON.stringify(current?.binding) !== JSON.stringify(job.base)) return;
  return { node, current };
}

/** Publication is durable before any canvas mutation. An orphaned candidate can still be saved as a new library item. */
export async function adoptModelJob(input: ModelJob, name: string, signal: AbortSignal,
  target?: { png: string; view: ModelView; append: boolean }) {
  const job = await assertReceipt(input, signal);
  if (job.status !== 'ready' || !job.candidate) return stale();
  const title = modelLabel(name);
  const source = boundNode(job);
  const guard = target && source ? registerCanvasDerivation(state(), job.nodeId) : null;
  const current = () => {
    assertProject(job, signal);
    if (target && (!guard || !isCanvasDerivationFresh(guard, state()) || boundNode(job)?.node.data !== source?.node.data)) stale();
  };
  try {
    current();
    if (target) {
      const profile = modelProfile(job.profileId);
      const check = await prepareModelInput(job.nodeId, profile, job, signal, getAdapter(profile.provider));
      if (check.inputHash !== job.inputHash) return stale();
    }
    const bytes = await loadModelBytes(job.canvasId, job.candidate, 'glb');
    await assertReceipt(job, signal);
    current();
    const file = new File([Uint8Array.from(bytes)], 'candidate.glb', { type: 'model/gltf-binary' });
    const saved = await importProjectModel({ projectId: job.canvasId, signal, assertFresh: current },
      { kind: 'glb', file }, title, target?.append ? job.base?.modelId : undefined);
    const adopted = { kind: saved.version.kind, modelId: saved.entry.id, revision: saved.version.file.sha256 };
    const published = await saveModelJob({ ...job, revision: job.revision + 1, status: 'published', adopted });
    if (target) {
      try {
        current();
        await writeModelToCanvas({ projectId: job.canvasId, nodeId: job.nodeId, target: 'save', signal,
          model: { binding: adopted, view: target.view, ...(target.append && { bookmarks: source?.current?.bookmarks }) },
          png: target.png });
        return await saveModelJob({ ...published, revision: published.revision + 1, status: 'applied' });
      } catch { return published; }
    }
    return published;
  } finally { if (guard) completeCanvasDerivation(guard); }
}
