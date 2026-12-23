import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { IDBFactory } from 'fake-indexeddb';
import { expect, it, vi } from 'vitest';

const script = readFileSync(new URL('../../site/demo/demo.js', import.meta.url), 'utf8');
const demoQueryId = 'aicanvas-web-demo';
const demoUuid = '00000000-0000-4000-8000-a1ca0000de00';
const projectId = `p2-${demoUuid}`;
const canvasId = `c2-${demoUuid}`;
const rootRef = `r2-${demoUuid}`;
const dataFolder = `project-${projectId}`;
const fixture = JSON.parse(readFileSync(new URL('../../site/demo/canvas.json', import.meta.url), 'utf8'));
const lastActive = { id: 'last-active-project', projectId: 'another-project' };
const siteUrl = 'https://example.test/AI-Canvas-tauri/';

async function seedLegacyMetadataDb(indexedDB) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('ai-canvas-db', 27);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('metadata', { keyPath: 'id' }).put(lastActive);
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function openNativeTrialDatabase(indexedDB, seed) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('ai-canvas-native-projects-v2', 4);
    request.onupgradeneeded = () => {
      const db = request.result;
      const roots = db.createObjectStore('projectRoots', { keyPath: 'id' });
      const contents = db.createObjectStore('projectContents', { keyPath: 'projectId' });
      const canvases = db.createObjectStore('canvasDocuments', { keyPath: 'id' });
      canvases.createIndex('projectId', 'projectId', { unique: false });
      db.createObjectStore('episodes', { keyPath: 'id' }).createIndex('projectId', 'projectId', { unique: false });
      db.createObjectStore('episodeContents', { keyPath: 'episodeId' });
      db.createObjectStore('retiredIds', { keyPath: 'id' });
      const revisions = db.createObjectStore('projectRevisions', { keyPath: 'projectId' });
      const exchange = db.createObjectStore('nativeProjectExchange', { keyPath: 'projectId' });
      exchange.createIndex('mediaTaskStatus', ['kind', 'ownerProjectId', 'status', 'canvasId']);
      exchange.createIndex('mediaTaskNode', ['kind', 'ownerProjectId', 'canvasId', 'nodeId']);
      exchange.createIndex('mediaTaskMessage', ['kind', 'ownerProjectId', 'canvasId', 'origin.conversationId', 'origin.messageId']);
      exchange.createIndex('nativeAssetByProject', ['kind', 'record.projectId']);
      const transfer = db.createObjectStore('nativeTransferJournal', { keyPath: 'operationId' });
      transfer.createIndex('projectId', 'projectId', { unique: false });
      transfer.createIndex('transferByProjectKindPhase', ['projectId', 'kind', 'phase']);
      transfer.createIndex('transferByKindModePhase', ['kind', 'mode', 'phase']);
      if (seed?.root) roots.put(seed.root);
      if (seed?.content) contents.put(seed.content);
      if (seed?.canvas) canvases.put(seed.canvas);
      if (seed?.revision) revisions.put(seed.revision);
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

function startTrialScript(indexedDB) {
  const opened = [];
  const tryButton = new EventTarget();
  const exitButton = Object.assign(new EventTarget(), { hidden: true });
  const stage = {
    appendChild(frame) {
      opened.push(frame.src);
      queueMicrotask(() => frame.dispatchEvent(new Event('load')));
    },
    querySelectorAll: () => [],
  };
  runInNewContext(script, {
    indexedDB,
    URL,
    fetch: async () => ({ ok: true, json: async () => fixture }),
    setTimeout: vi.fn(),
    document: {
      baseURI: siteUrl,
      createElement: () => Object.assign(new EventTarget(), { remove: vi.fn() }),
      getElementById: (id) => ({
        shot: { querySelector: () => stage, classList: { add: vi.fn(), remove: vi.fn() } },
        tryBtn: tryButton,
        demoExit: exitButton,
      })[id],
    },
  });
  return {
    opened,
    async open() {
      tryButton.dispatchEvent(new Event('click'));
      await vi.waitFor(() => expect(exitButton.hidden).toBe(false));
    },
    close: () => exitButton.dispatchEvent(new Event('click')),
  };
}

async function readNativeTrialData(indexedDB) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('ai-canvas-native-projects-v2', 4);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['projectRoots', 'projectContents', 'canvasDocuments', 'projectRevisions'], 'readonly');
      const root = tx.objectStore('projectRoots').get(projectId);
      const content = tx.objectStore('projectContents').get(projectId);
      const canvas = tx.objectStore('canvasDocuments').get(canvasId);
      const revision = tx.objectStore('projectRevisions').get(projectId);
      tx.oncomplete = () => resolve({
        root: root.result,
        content: content.result,
        canvas: canvas.result,
        revision: revision.result,
      });
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

function readLastActive(metaDb) {
  return new Promise((resolve, reject) => {
    const tx = metaDb.transaction(['metadata'], 'readonly');
    const active = tx.objectStore('metadata').get(lastActive.id);
    tx.oncomplete = () => resolve(active.result);
    tx.onabort = () => reject(tx.error);
  });
}

it('在提交原生演示项目与画布后打开演示画布，并保留上次活动项目', async () => {
  const indexedDB = new IDBFactory();
  const metaDb = await seedLegacyMetadataDb(indexedDB);
  try {
    const trial = startTrialScript(indexedDB);
    await trial.open();
    expect(trial.opened).toEqual([`app/?demoProject=${demoQueryId}`]);
    const { root, content, canvas, revision } = await readNativeTrialData(indexedDB);
    expect(root).toMatchObject({
      id: projectId,
      name: fixture.name,
      kind: 'standalone',
      dataFolder,
      storageRootRef: rootRef,
      lastOpenedCanvasId: canvasId,
      epoch: 1,
    });
    expect(content).toEqual({ projectId, revisions: { source: 0, script: 0, storyGraph: 0, assets: 0 } });
    expect(canvas).toMatchObject({ id: canvasId, projectId, episodeId: null, storageRootRef: rootRef, edges: fixture.edges, groups: [] });
    expect(canvas.nodes.map((node) => node.id)).toEqual(fixture.nodes.map((node) => node.id));
    expect(canvas.nodes.map((node) => node.data.imageUrl).filter(Boolean)).toEqual([
      'char-elder', 'char-guard', 'char-envoy', 'scene-peak', 'scene-gate', 'storyboard-3x3',
    ].map((name) => `${siteUrl}demo/${name}.png`));
    expect(revision).toEqual({ projectId, changeRevision: 0 });
    expect(await readLastActive(metaDb)).toEqual(lastActive);
  } finally {
    metaDb.close();
  }
});

it('仅迁移原内置节点的 SVG 引用，并保留用户素材和已有项目根', async () => {
  const indexedDB = new IDBFactory();
  const originalSvg = '../demo/char-elder.svg';
  const previousRoot = {
    id: projectId,
    name: '旧版演示',
    kind: 'standalone',
    createdAt: 12,
    updatedAt: 23,
    epoch: 2,
    dataFolder,
    storageRootRef: rootRef,
    lastOpenedCanvasId: canvasId,
    storageBindings: [{ rootRef, folderName: dataFolder, sourceRecordIds: [], source: 'project-managed' }],
  };
  const previousCanvas = {
    id: canvasId,
    projectId,
    episodeId: null,
    storageRootRef: rootRef,
    nodes: [
      { id: 'demo-char-elder', data: { imageUrl: originalSvg, prompt: '自定义提示词' } },
      { id: 'demo-char-guard', data: { imageUrl: 'https://example.test/user-image.png' } },
      { id: 'duplicate', data: { imageUrl: originalSvg } },
    ],
    edges: [{ id: 'saved-edge' }],
    groups: [],
    epoch: 2,
    revision: 3,
    revisionScope: 'project',
  };
  const db = await openNativeTrialDatabase(indexedDB, {
    root: previousRoot,
    content: { projectId, revisions: { source: 0, script: 0, storyGraph: 0, assets: 0 } },
    canvas: previousCanvas,
    revision: { projectId, changeRevision: 3 },
  });
  db.close();
  const trial = startTrialScript(indexedDB);
  await trial.open();
  const migrated = await readNativeTrialData(indexedDB);
  expect(migrated.root).toEqual(previousRoot);
  expect(migrated.canvas).toEqual({
    ...previousCanvas,
    nodes: [
      { id: 'demo-char-elder', data: { imageUrl: `${siteUrl}demo/char-elder.png`, prompt: '自定义提示词' } },
      ...previousCanvas.nodes.slice(1),
    ],
  });
  trial.close();
  await trial.open();
  expect(await readNativeTrialData(indexedDB)).toEqual(migrated);
});

it('补齐缺失的项目根与版本元数据，反复打开时保留以前的编辑', async () => {
  const indexedDB = new IDBFactory();
  const previousCanvas = {
    id: canvasId,
    projectId,
    episodeId: null,
    storageRootRef: rootRef,
    nodes: [{ id: 'edited-node' }],
    edges: [],
    groups: [],
    epoch: 1,
    revision: 4,
    revisionScope: 'project',
  };
  const db = await openNativeTrialDatabase(indexedDB, { canvas: previousCanvas });
  db.close();
  const trial = startTrialScript(indexedDB);
  await trial.open();
  const firstOpen = await readNativeTrialData(indexedDB);
  expect(firstOpen.canvas).toEqual(previousCanvas);
  expect(firstOpen.root).toMatchObject({ id: projectId, name: fixture.name, lastOpenedCanvasId: canvasId });
  expect(firstOpen.revision).toEqual({ projectId, changeRevision: 0 });
  trial.close();
  await trial.open();
  expect(await readNativeTrialData(indexedDB)).toEqual(firstOpen);
  expect(trial.opened).toEqual([`app/?demoProject=${demoQueryId}`, `app/?demoProject=${demoQueryId}`]);
});
