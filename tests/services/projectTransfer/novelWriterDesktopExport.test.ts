/** 对 NovelWriter 桌面导出器交付的真实项目包运行原生归档和三方合并。 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parseDramaAssetTransferDocument } from '../../../src/services/dramaAssetTransferFormat';
import { PROJECT_ARCHIVE_V4_ENTRIES } from '../../../src/types/projectArchiveV4';
import { findProjectExchangeBaseV2 } from '../../../src/services/projectTransfer/projectExchangeV2Format';
import { projectArchivePayloadFromSnapshotV2, readProjectArchiveV4 } from '../../../src/services/projectTransfer/projectArchiveV4';
import { buildProjectMergePlanV2, resolveProjectMergeV2 } from '../../../src/services/projectTransfer/projectMergeV2Service';

const outputDirectory = process.env.NOVELWRITER_INTEROP_OUT;
const voiceDirectory = process.env.NOVELWRITER_VOICE_INTEROP_OUT;
const decoder = new TextDecoder('utf-8', { fatal: true });
const jsonEntries = ['manifest.json', ...PROJECT_ARCHIVE_V4_ENTRIES];

// Python 的 tarfile 直接按归档内码读取文件名，避免 Windows tar 按命令行编码匹配中文条目失败。
const listArchiveEntries = `
import base64, json, sys, tarfile

with tarfile.open(sys.argv[1], "r:gz") as archive:
    entries = []
    for member in archive:
        if not member.isfile():
            raise ValueError("expected a regular file in desktop export fixture")
        entries.append([member.name, base64.b64encode(archive.extractfile(member).read()).decode("ascii")])
print(json.dumps(entries))
`;

function readFixtureMembers(archive: string) {
  const encoded: Array<[string, string]> = JSON.parse(execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-X', 'utf8', '-c', listArchiveEntries, archive], {
    encoding: 'utf8',
  }));
  const members = new Map(encoded.map(([path, bytes]) => [path, Buffer.from(bytes, 'base64')]));
  expect(members.size).toBe(encoded.length);
  return members;
}

async function readDesktopArchive(name: string) {
  const members = readFixtureMembers(join(outputDirectory!, name));
  expect([...members.keys()].filter((entry) => !entry.startsWith('assets/')).sort()).toEqual([...jsonEntries].sort());
  const assets = [...members].filter(([path]) => path.startsWith('assets/')).map(([path, bytes]) => {
    return { path: path.slice('assets/'.length), bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  expect(assets.map((asset) => asset.path)).toContain('manuscripts/EP001.txt');
  return readProjectArchiveV4(Object.fromEntries(jsonEntries.map((entry) => [
    entry, decoder.decode(members.get(entry)!),
  ])), assets);
}

it.runIf(Boolean(outputDirectory))('在原生项目中合并 NovelWriter 连续桌面导出的新剧本并保留本机编辑', async () => {
  const [before, after] = await Promise.all([readDesktopArchive('before.aicanvas'), readDesktopArchive('after.aicanvas')]);
  const oldExchange = before.payload.exchange, incoming = after.payload.exchange;
  expect(incoming.lineageId).toBe(oldExchange.lineageId);
  expect(incoming.head).not.toEqual(oldExchange.head);
  expect(after.snapshot.rootProjectId).toBe(before.snapshot.rootProjectId);
  expect(incoming.revisions.find((revision) => revision.revisionId === incoming.head.revisionId)).toMatchObject({
    canonicalVersion: 2, parents: [oldExchange.head],
  });
  const base = await findProjectExchangeBaseV2(oldExchange.head, incoming.head, incoming.revisions, incoming.ancestors, incoming.historyBoundary);
  expect(base).toMatchObject({ status: 'found', revision: oldExchange.head });
  if (base.status !== 'found') throw new Error('缺少桌面项目包的共同版本');

  const local = structuredClone(before.snapshot);
  const project = local.entities.find((entity) => entity.kind === 'project' && entity.id === local.rootProjectId);
  if (!project) throw new Error('初次导入缺少项目实体');
  project.data.name = '画布本机重新命名';
  const plan = await buildProjectMergePlanV2(base.revision.snapshot, local, after.snapshot);
  expect(plan.changes.filter((entry) => entry.conflict)).toEqual([]);
  const merged = projectArchivePayloadFromSnapshotV2(resolveProjectMergeV2(plan, {}));
  const nonce = process.env.NOVELWRITER_INTEROP_NONCE;
  const suffix = nonce === undefined ? '' : ` ${nonce}`;
  expect(before.payload.contents.episodes.find((row) => row.episodeId === 'ep-001')?.data.script).toBe(`第一版剧本${suffix}`);
  expect(merged.contents.episodes.find((row) => row.episodeId === 'ep-001')?.data.script).toBe(`第二版剧本${suffix}`);
  const setup = before.payload.contents.episodes.find((row) => row.episodeId === 'ep-setup-000');
  if (setup) expect(merged.contents.episodes.find((row) => row.episodeId === setup.episodeId)).toEqual(setup);
  expect(merged.project.id).toBe(before.payload.project.id);
  expect(merged.project.name).toBe('画布本机重新命名');
});

it.runIf(Boolean(voiceDirectory))('读取 NovelWriter 桌面声纹素材包，逐项校验相同内容的独立媒体引用', () => {
  const members = readFixtureMembers(join(voiceDirectory!, 'rust-voice.aicassets'));
  const document = parseDramaAssetTransferDocument(decoder.decode(members.get('manifest.json')!));
  expect(document.media).toHaveLength(2);
  expect(new Set(document.media.map((item) => item.id)).size).toBe(2);
  expect(new Set(document.media.map((item) => item.sha256)).size).toBe(1);
  expect(members.size).toBe(1 + document.media.length);
  for (const item of document.media) {
    const bytes = members.get(`assets/${item.path}`)!;
    expect(item.kind).toBe('audio');
    expect(bytes.byteLength).toBe(item.bytes);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(item.sha256);
  }
});
