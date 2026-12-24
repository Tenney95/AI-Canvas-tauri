import type { CinemaActor, CinemaPart, CinemaScene } from '../../../types/directorCinema';
import { cinemaBinding, modelLabel, normalizeCinemaModels,
  type CinemaBinding, type CinemaModelEntry, type CinemaModelVersion } from '../../../types/cinemaLibrary';
import { cinemaParts, normalizeStoredCinemaScene, object } from './schema';

export function libraryVersion(models: readonly CinemaModelEntry[], pin: CinemaBinding) {
  const model = models.find((entry) => entry.id === pin.modelId);
  const version = model?.versions.find((v) => v.file.sha256 === pin.revision && v.kind === pin.kind);
  if (!model || !version) throw new Error('镜头引用的三维资产版本不存在');
  return { model, version };
}

export function appendModelVersion(models: CinemaModelEntry[], name: string, version: CinemaModelVersion,
  targetId?: string) {
  const target = models.find((item) => item.id === targetId);
  if (targetId !== undefined && !target) throw new Error('三维资产已变更');
  const existing = (target ? [target] : models).find((item) =>
    item.versions.some((v) => v.file.sha256 === version.file.sha256));
  if (existing) {
    const saved = existing.versions.find((v) => v.file.sha256 === version.file.sha256)!;
    if (version.source && !saved.source) {
      const next = models.map((item) => item === existing
        ? { ...item, versions: item.versions.map((v) => v === saved ? { ...v, source: version.source } : v) }
        : item);
      const validated = normalizeCinemaModels(next);
      const entry = validated.find((item) => item.id === existing.id)!;
      return { models: validated, entry, version: entry.versions[existing.versions.indexOf(saved)], duplicate: false };
    }
    if (version.source && version.source.sha256 !== saved.source?.sha256) {
      throw new Error('该网格已有其他源文件，请先导出新的 GLB');
    }
    return { models, entry: existing, version: saved, duplicate: true };
  }
  const id = target?.id ?? crypto.randomUUID();
  const next = target
    ? models.map((item) => item === target ? { ...item, versions: [...item.versions, version] } : item)
    : [...models, { id, name: modelLabel(name), versions: [version] }];
  const validated = normalizeCinemaModels(next);
  return { models: validated, entry: validated.find((item) => item.id === id)!, version, duplicate: false };
}

export function readLibraryShape(text: string): CinemaPart[] {
  const shape = object(JSON.parse(text), ['version', 'parts'], '库造型');
  if (shape.version !== 1) throw new Error('三维资产版本无效');
  return cinemaParts(shape.parts);
}

export interface ModelReplacement {
  binding: CinemaBinding;
  parts?: CinemaPart[];
}

export function switchActorModel(scene: CinemaScene, actorId: string, change: ModelReplacement | null): CinemaScene {
  const target = scene.actors.find((actor) => actor.id === actorId);
  if (!target) throw new Error('镜头对象已变更');
  const actor: CinemaActor = { ...target };
  if (!change) delete actor.model;
  else {
    actor.model = cinemaBinding(change.binding);
    if (actor.model.kind === 'shape') actor.parts = cinemaParts(change.parts);
  }
  return normalizeStoredCinemaScene({ ...scene, actors: scene.actors.map((item) => item === target ? actor : item) });
}
