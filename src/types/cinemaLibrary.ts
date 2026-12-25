/** The catalog owns portable file references. Shots only pin a model and a content digest. */
import type { ProjectFileReference } from '../services/fs/projectFiles';
import { projectArchiveAssetSuffix, PROJECT_CINEMA_LIBRARY_DIRECTORY } from '../utils/projectArchivePaths';
import type { Vec3 } from './directorCinema';

export const MODEL_LIMITS = {
  glb: 64 * 1024 * 1024, shape: 512 * 1024, sculta: 2 * 1024 * 1024,
  models: 256, versions: 64, triangles: 2_000_000, vertices: 1_800_000, meshes: 512,
} as const;

export interface CinemaModelVersion {
  kind: 'shape' | 'glb';
  file: ProjectFileReference;
  source?: ProjectFileReference;
  addedAt: number;
}

export interface CinemaModelEntry {
  id: string;
  name: string;
  versions: CinemaModelVersion[];
}

export interface CinemaBinding {
  kind: CinemaModelVersion['kind'];
  modelId: string;
  revision: string;
  /** A named assembly child, in its own coordinates. */
  group?: string;
  /** Fit to the previous object. If absent, retain source units and origin. */
  fit?: true;
  /** Undo a pose baked into a static assembly before applying the shot's motion. */
  restRotation?: Vec3;
}

const digest = /^[a-f0-9]{64}$/;
const identity = /^[\w-]{1,80}$/;
const invalid = (): never => { throw new Error('三维资产引用无效'); };

export function modelLabel(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 96
    || /[<>\\/:|?*\p{Cc}]/u.test(value)) return invalid();
  return value.trim();
}

function record(value: unknown, fields: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => !fields.includes(key))) return invalid();
  return value as Record<string, unknown>;
}

export function cinemaBinding(value: unknown): CinemaBinding {
  const { kind, modelId, revision, group, fit, restRotation } = record(value,
    ['kind', 'modelId', 'revision', 'group', 'fit', 'restRotation']);
  if ((kind !== 'glb' && kind !== 'shape') || typeof modelId !== 'string' || !identity.test(modelId)
    || typeof revision !== 'string' || !digest.test(revision)
    || (fit !== undefined && fit !== true)
    || (kind === 'shape' && (fit || group !== undefined || restRotation !== undefined))) return invalid();
  if (restRotation !== undefined && (!Array.isArray(restRotation) || restRotation.length !== 3
    || restRotation.some((v) => !Number.isFinite(v) || Math.abs(v) > 36000))) return invalid();
  return { kind, modelId, revision, ...(group !== undefined && { group: modelLabel(group) }),
    ...(fit && { fit }), ...(restRotation && { restRotation: [...restRotation] as Vec3 }) };
}

export function modelPath(kind: 'glb' | 'shape' | 'sculta', hash: string) {
  return `${PROJECT_CINEMA_LIBRARY_DIRECTORY}/${hash}.${kind === 'shape' ? 'json' : kind}`;
}

export function modelFile(value: unknown, kind: 'glb' | 'shape' | 'sculta'): ProjectFileReference {
  const { relativePath, sha256, bytes } = record(value, ['relativePath', 'sha256', 'bytes']);
  if (typeof relativePath !== 'string' || typeof sha256 !== 'string' || !digest.test(sha256)
    || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MODEL_LIMITS[kind]
    || !/^[\w./-]+$/.test(relativePath) || relativePath.split('/').some((p) => !p || p === '.' || p === '..')) return invalid();
  const expected = modelPath(kind, sha256);
  const suffix = projectArchiveAssetSuffix(relativePath)?.split('/');
  if (relativePath !== expected && (!suffix || (suffix.slice(1).join('/') !== expected
    && !(suffix.length === 3 && suffix[2] === expected.split('/').at(-1))))) return invalid();
  return { relativePath, sha256, bytes };
}

/** Reject ambiguous revisions instead of silently picking the first matching file. */
export function normalizeCinemaModels(input: unknown): CinemaModelEntry[] {
  if (!Array.isArray(input) || input.length > MODEL_LIMITS.models) return invalid();
  const ids = new Set<string>();
  return input.map((value) => {
    const { id, name, versions } = record(value, ['id', 'name', 'versions']);
    if (typeof id !== 'string' || !identity.test(id) || ids.has(id) || !Array.isArray(versions)
      || !versions.length || versions.length > MODEL_LIMITS.versions) return invalid();
    ids.add(id);
    const revisions = new Set<string>();
    return { id, name: modelLabel(name), versions: versions.map((raw): CinemaModelVersion => {
      const { kind, file, source, addedAt } = record(raw, ['kind', 'file', 'source', 'addedAt']);
      if ((kind !== 'glb' && kind !== 'shape') || typeof addedAt !== 'number'
        || !Number.isSafeInteger(addedAt) || addedAt < 0 || (kind === 'shape' && source !== undefined)) return invalid();
      const ref = modelFile(file, kind);
      if (revisions.has(ref.sha256)) return invalid();
      revisions.add(ref.sha256);
      return { kind, file: ref, ...(source !== undefined && { source: modelFile(source, 'sculta') }), addedAt };
    }) };
  });
}
