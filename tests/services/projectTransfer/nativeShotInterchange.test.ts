/** 原生归档读取器对同一作品的镜头回写及内容校验。 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PROJECT_ARCHIVE_V4_ENTRIES } from '../../../src/types/projectArchiveV4';
import { readProjectArchiveV4 } from '../../../src/services/projectTransfer/projectArchiveV4';
import { findProjectExchangeBaseV2 } from '../../../src/services/projectTransfer/projectExchangeV2Format';
import { buildProjectMergePlanV2 } from '../../../src/services/projectTransfer/projectMergeV2Service';

const fixture = (name: string) => fileURLToPath(new URL(`../../../doc/interop/fixtures/${name}`, import.meta.url));
const basePath = fixture('native-shot-base.aicanvas');
const novelWriterOutput = process.env.AI_CANVAS_NOVELWRITER_ARCHIVE;
const updatedPath = novelWriterOutput ?? fixture('native-shot-updated.aicanvas');
const entries = ['manifest.json', ...PROJECT_ARCHIVE_V4_ENTRIES];
const shotIdentity = { kind: 'shot', scopeId: 'interop-canvas-1', id: 'interop-shot-3a' };

function readArchive(path: string) {
  const members = execFileSync('tar', ['-tzf', path], { encoding: 'utf8' }).trim().split(/\r?\n/);
  expect(members.sort()).toEqual([...entries].sort());
  return readProjectArchiveV4(Object.fromEntries(entries.map((entry) => [
    entry, execFileSync('tar', ['-xOf', path, entry], { encoding: 'utf8' }),
  ])));
}

describe(novelWriterOutput ? 'NovelWriter → AI Canvas native archive' : 'AI Canvas native archive fixtures', () => {
  it('finds the shared parent and changes only the original shot duration', async () => {
    const [before, after] = await Promise.all([readArchive(basePath), readArchive(updatedPath)]);
    const baseRef = before.payload.exchange.head;
    const incomingRef = after.payload.exchange.head;
    expect(incomingRef).not.toEqual(baseRef);
    expect(after.payload.exchange.lineageId).toBe(before.payload.exchange.lineageId);
    expect(await findProjectExchangeBaseV2(baseRef, incomingRef, after.payload.exchange.revisions))
      .toMatchObject({ status: 'found', revision: baseRef });

    const change = await buildProjectMergePlanV2(before.snapshot, before.snapshot, after.snapshot);
    expect(change.changes).toEqual([expect.objectContaining({
      kind: shotIdentity.kind, scopeId: shotIdentity.scopeId,
      entityKey: JSON.stringify(Object.values(shotIdentity)), field: 'duration',
      base: 4, local: 4, incoming: 4.5, conflict: false, automatic: 'incoming',
    })]);
  });

  it('surfaces the competing local duration against the true baseline', async () => {
    const [before, after] = await Promise.all([readArchive(basePath), readArchive(updatedPath)]);
    const local = structuredClone(before.snapshot);
    const shot = local.entities.find((entity) => entity.kind === shotIdentity.kind
      && entity.scopeId === shotIdentity.scopeId && entity.id === shotIdentity.id);
    if (!shot) throw new Error('基准项目缺少原镜头');
    shot.data.duration = 6;

    const change = await buildProjectMergePlanV2(before.snapshot, local, after.snapshot);
    expect(change.changes).toEqual([expect.objectContaining({
      field: 'duration', base: 4, local: 6, incoming: 4.5, conflict: true,
    })]);
  });

  it('rejects a bad canvas entry digest', async () => {
    await expect(readArchive(fixture('native-shot-invalid-digest.aicanvas'))).rejects.toThrow('正文大小或摘要不符');
  });
});
