/** 生成 AI Canvas v4 分镜交换基准包。仅使用合成内容，不读取本机项目。 */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const outputDirectory = process.argv[2];
if (!outputDirectory || process.argv.length !== 3) {
  throw new Error('用法：node scripts/generate-interchange-fixtures.mjs <输出目录>');
}

const [archiveBuild, workerBuild] = await Promise.all([
  build({
    stdin: {
      resolveDir: root,
      loader: 'ts',
      contents: `
        export { buildProjectExchangeSnapshotV2, serializeProjectArchiveV4 } from './src/services/projectTransfer/projectArchiveV4';
        export { createProjectExchangeRevisionV2 } from './src/services/projectTransfer/projectExchangeV2Format';
      `,
    },
    bundle: true, write: false, platform: 'node', format: 'esm',
    // Worker 启动前计算相对 URL；用本脚本的 file URL 作为内存 bundle 的基址。
    define: { 'import.meta.url': JSON.stringify(import.meta.url) },
  }),
  build({
    absWorkingDir: root,
    entryPoints: ['src/services/projectTransfer/projectArchiveSerializationWorker.ts'],
    bundle: true, write: false, platform: 'neutral', format: 'iife',
  }),
]);

// 样例在 Node 中运行原有 Worker 正文，桥接浏览器的消息接口。
globalThis.Worker = class ArchiveFixtureWorker {
  postMessage(data) {
    const self = { postMessage: (result) => queueMicrotask(() => this.onmessage?.({ data: result })) };
    runInNewContext(workerBuild.outputFiles[0].text, { self });
    self.onmessage({ data });
  }

  terminate() {}
};

const {
  buildProjectExchangeSnapshotV2, createProjectExchangeRevisionV2, serializeProjectArchiveV4,
} = await import(`data:text/javascript;base64,${Buffer.from(archiveBuild.outputFiles[0].contents).toString('base64')}`);

const projectId = 'interop-series';
const lineageId = 'interop-shot-lineage';
const episodeId = 'interop-episode-1';
const canvasId = 'interop-canvas-1';
const shot = {
  id: 'interop-shot-3a', shotNo: '3a', duration: 4,
  content: '门外风声渐近。', dialogue: '等一下。', note: '保留原备注 🎬',
};
const business = {
  project: {
    id: projectId, name: '镜头互通样例', kind: 'series',
    storageRoots: [{ id: 'interop-shared', role: 'shared' }],
  },
  episodes: [{
    id: episodeId, projectId, canvasId, name: '第一集', orderRank: 1, displayNo: 1,
    settingsPolicy: { mode: 'inherit', overrides: {} },
  }],
  canvases: [{
    id: canvasId, projectId, episodeId, storageRootRef: 'interop-shared', revisionScope: 'project',
    nodes: [{
      id: 'interop-shotlist', type: 'ai-shotlist', position: { x: 80, y: 80 },
      data: { type: 'ai-shotlist', label: '第一集分镜', shotlistRows: [shot] },
    }],
    edges: [], groups: [],
  }],
  contents: {
    project: { projectId, data: { script: '全剧稿' } },
    episodes: [{ episodeId, data: { script: '第一集\n门后传来脚步声。\n' } }],
  },
};

const revisionReference = ({ canonicalVersion, revisionId }) => ({ canonicalVersion, revisionId });
const snapshot = () => buildProjectExchangeSnapshotV2(business, lineageId, [], []);
async function createArchive(packageId, exportedAt, revision, revisions) {
  const exchange = {
    format: 'ai-canvas-project-exchange', version: 2, packageId, lineageId,
    head: revisionReference(revision), revisions, ancestors: [], files: [],
  };
  return serializeProjectArchiveV4({ ...business, exchange }, { packageId, exportedAt });
}

const base = await createProjectExchangeRevisionV2(snapshot());
const baseEntries = await createArchive('interop-shot-base', 1, base, [base]);
shot.duration = 4.5;
const updated = await createProjectExchangeRevisionV2(snapshot(), [revisionReference(base)]);
const updatedEntries = await createArchive('interop-shot-updated', 2, updated, [updated, base]);
const invalidEntries = baseEntries.map((entry) => {
  if (entry.path !== 'manifest.json') return entry;
  const manifest = JSON.parse(entry.content);
  manifest.entries.find(({ path }) => path === 'canvases.json').sha256 = '0'.repeat(64);
  return { ...entry, content: JSON.stringify(manifest) };
});

// 固定 tar 元数据和 gzip 时间，避免生成机器与日期改变归档字节。
const packArchives = `
import gzip, io, json, sys, tarfile
from pathlib import Path

archives = json.load(sys.stdin)
directory = Path(sys.argv[1])
directory.mkdir(parents=True, exist_ok=True)
for name in archives:
    if (directory / name).exists():
        raise FileExistsError(directory / name)
for name, entries in archives.items():
    buffer = io.BytesIO()
    with gzip.GzipFile(fileobj=buffer, filename="", mode="wb", mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode="w|", format=tarfile.USTAR_FORMAT) as archive:
            for entry in entries:
                data = entry["content"].encode("utf-8")
                member = tarfile.TarInfo(entry["path"])
                member.size = len(data)
                archive.addfile(member, io.BytesIO(data))
    with (directory / name).open("xb") as output:
        output.write(buffer.getvalue())
`;
const packed = spawnSync('python', ['-X', 'utf8', '-c', packArchives, resolve(outputDirectory)], {
  input: JSON.stringify({
    'native-shot-base.aicanvas': baseEntries,
    'native-shot-updated.aicanvas': updatedEntries,
    'native-shot-invalid-digest.aicanvas': invalidEntries,
  }),
  encoding: 'utf8',
});
if (packed.error) throw packed.error;
if (packed.status !== 0) throw new Error(packed.stderr || '样例打包失败');
console.log(`native-shot-base.aicanvas revision=${base.revisionId}`);
console.log(`native-shot-updated.aicanvas revision=${updated.revisionId} parent=${base.revisionId}`);
