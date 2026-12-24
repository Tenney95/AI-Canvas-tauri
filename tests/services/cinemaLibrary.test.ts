import { describe, expect, it } from 'vitest';
import { normalizeDramaAssetLibrary } from '../../src/types/dramaAssets';
import { cinemaExample } from '../../src/services/director/cinema/blueprints';
import { normalizeCinemaScene } from '../../src/services/director/cinema/schema';

import { normalizeCinemaModels } from '../../src/types/cinemaLibrary';
import { normalizeStoredCinemaScene } from '../../src/services/director/cinema/schema';
import { appendModelVersion, libraryVersion, switchActorModel } from '../../src/services/director/cinema/library';

const sha256 = '7'.repeat(64);
const file = { relativePath: `director/library/${sha256}.glb`, sha256, bytes: 4512 };
const version = { file, kind: 'glb' as const, addedAt: 1247 };
const entry = { id: 'car-32', name: '黄蜂', versions: [version] };

describe('project cinema model index', () => {
  it('preserves a pinned GLB through the same project-content normalization as characters', () => {
    const value = normalizeDramaAssetLibrary({ cinemaModels: [entry] });
    expect(value).toMatchObject({ version: 2, characters: [], props: [], scenes: [], cinemaModels: [entry] });
  });

  it('keeps old projects unchanged and excludes external model injections', () => {
    expect(normalizeDramaAssetLibrary({})).not.toHaveProperty('cinemaModels');
    const scene = cinemaExample();
    const model = { kind: 'glb', modelId: entry.id, revision: sha256 };
    expect(() => normalizeCinemaScene({ ...scene, actors: [{ ...scene.actors[0], model }] })).toThrow();
  });
  it('keeps old pins stable across duplicate imports, versions and archive relocation', () => {
    const first = appendModelVersion([], '黄蜂', version);
    const pin = { modelId: first.entry.id, revision: sha256, kind: 'glb' as const };
    const a = cinemaExample();
    const bound = switchActorModel(a, a.actors[0].id, { binding: pin });
    const duplicate = appendModelVersion(first.models, '另一个名字', version);
    expect(duplicate.models).toBe(first.models);
    const hash = '2'.repeat(64);
    const newer = appendModelVersion(first.models, 'v2', { ...version,
      file: { ...file, relativePath: file.relativePath.replace(sha256, hash), sha256: hash } }, first.entry.id);
    expect(newer.entry.versions).toHaveLength(2);
    expect(libraryVersion(newer.models, pin).version).toEqual(version);
    expect(normalizeStoredCinemaScene(JSON.parse(JSON.stringify(bound)))).toEqual(bound);
    expect(switchActorModel(bound, a.actors[0].id, null)).toEqual(normalizeCinemaScene(a));
    expect(normalizeCinemaModels([{ ...entry, versions: [{ ...version,
      file: { ...file, relativePath: 'archive-assets/import-1/' + file.relativePath } }] }])).toHaveLength(1);
  });

  it('attaches missing Sculta source once, preserving the relocated mesh and all pins', () => {
    const revision = { ...version, file: { ...file, relativePath: 'archive-assets/import-1/' + file.relativePath } };
    const original = [{ ...entry, versions: [revision] }];
    const hash = '1'.repeat(64);
    const source = { relativePath: `director/library/${hash}.sculta`, sha256: hash, bytes: 256 };
    const result = appendModelVersion(original, '黄蜂', { ...version, source });
    expect(result.entry.versions).toEqual([{ ...revision, source }]);
    expect(result.entry.id).toBe(entry.id);
    expect(result.version.file).toEqual(revision.file);
    expect(original[0].versions[0]).not.toHaveProperty('source');
    expect(appendModelVersion(result.models, '黄蜂', { ...version, source }).duplicate).toBe(true);
    expect(() => appendModelVersion(result.models, '黄蜂', {
      ...version, source: { ...source, sha256: '2'.repeat(64) },
    })).toThrow('其他源文件');
  });

  it('rejects mismatched, missing or ambiguous model identities', () => {
    for (const path of ['../test.glb', 'C:/test.glb', 'director/library/test.glb', 'archive-assets/../' + file.relativePath]) {
      expect(() => normalizeCinemaModels([{ ...entry, versions: [{ ...version, file: { ...file, relativePath: path } }] }])).toThrow();
    }
    expect(() => normalizeCinemaModels([{ ...entry, versions: [version, version] }])).toThrow();
    expect(() => libraryVersion([entry], { kind: 'shape', revision: sha256, modelId: entry.id })).toThrow();
    expect(() => libraryVersion([], { kind: 'glb', revision: sha256, modelId: entry.id })).toThrow();
  });
});
