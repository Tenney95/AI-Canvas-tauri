import { useAppStore } from '../../../store/useAppStore';
import type { CinemaBinding } from '../../../types/cinemaLibrary';
import type { ModelJobInput } from '../../../types/model3dJob';
import { libraryVersion } from '../../director/cinema/library';
import { loadModelBytes } from '../../director/cinema/libraryFiles';
import { decodeLibraryMesh } from '../../director/cinema/libraryMesh';
import { MAX_EDIT_BYTES, verifyClosedMesh } from '../../director/cinema/modelTopology';
import { downloadModelGlb } from '../../fileService';
import { sha256Hex } from '../../fs/projectFiles';
import type { ModelProfile } from './catalog';
import { meshEditPayload } from './meshy';
import { segmentPayload } from './tokenhub';
import { fingerprint, signedLink } from './transport';

const invalid = (): never => { throw new Error('请检查模型版本、选区和改型参数'); };

export async function sourceGlb(projectId: string, binding?: CinemaBinding) {
  if (binding?.kind !== 'glb' || binding.group) return invalid();
  const { version } = libraryVersion(useAppStore.getState().dramaAssets.cinemaModels ?? [], binding);
  return loadModelBytes(projectId, version.file, 'glb');
}

/** Only the immutable GLB and the explicit edit may leave the project. No Sculta attachment is read. */
export async function prepareGeometryInput(projectId: string, binding: CinemaBinding | undefined, profile: ModelProfile,
  input: ModelJobInput, signal: AbortSignal, assertCurrent: () => void, fromTask: (id: string) => Promise<string>) {
  const mesh = input.mesh;
  if (!mesh || !binding || binding.group || binding.kind !== 'glb' || mesh.binding.kind !== 'glb'
    || mesh.binding.group || binding.modelId !== mesh.binding.modelId || binding.revision !== mesh.binding.revision
    || input.sourceIds.length || input.faces !== undefined || input.prompt !== undefined
    || mesh.operation !== profile.operation || mesh.instruction.length > (profile.maxPrompt ?? 0)) return invalid();
  const prompt = mesh.instruction.trim();
  const bytes = await sourceGlb(projectId, binding);
  assertCurrent();
  if (mesh.operation === 'edit') {
    if (bytes.length > MAX_EDIT_BYTES) throw new Error('选面改型仅支持不超过 24 MiB 的 GLB');
    const model = await decodeLibraryMesh(bytes, signal, 'viewer');
    try {
      const { triangles } = verifyClosedMesh(model.editable);
      const { selection, scope } = mesh;
      if (!prompt || !['faces', 'whole'].includes(scope) || !Array.isArray(selection)
        || (scope === 'faces' ? !selection.length : !!selection.length)
        || selection.length > triangles || new Set(selection).size !== selection.length
        || selection.some((id) => !Number.isSafeInteger(id) || id < 0 || id >= triangles)) return invalid();
      const inputHash = await fingerprint([profile.id, binding.revision, prompt, scope, selection]);
      assertCurrent();
      return { payload: await meshEditPayload(bytes, prompt, selection, signal), inputHash };
    } finally { model.dispose(); }
  }
  if (!['coarse', 'medium', 'fine'].includes(mesh.granularity) || !!mesh.url === !!mesh.originJobId) return invalid();
  const url = signedLink(mesh.originJobId ? await fromTask(mesh.originJobId) : mesh.url);
  assertCurrent();
  // SmartSegment only accepts a link or file token. Verify the supplied file through the bounded
  // native GLB transfer before the billable request. This is not an implicit upload to a host.
  const remote = await downloadModelGlb(projectId, url, { signal, assertCurrent });
  if (remote.length !== bytes.length || await sha256Hex(remote) !== binding.revision) {
    throw new Error('外部文件与当前模型摘要不符，未提交分割');
  }
  assertCurrent();
  return { payload: segmentPayload(url, mesh.granularity, prompt),
    inputHash: await fingerprint([profile.id, binding.revision, prompt, mesh.granularity]) };
}
