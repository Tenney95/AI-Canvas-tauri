/**
 * 浏览器试用：把真实的 Web 构建加载进首屏画框，并预置一份原生模型演示画布。
 *
 * 直接写入 `ai-canvas-native-projects-v2`（v4 结构），保留应用内已有演示画布及用户编辑。
 */
(function () {
  'use strict';

  var DB_NAME = 'ai-canvas-native-projects-v2';
  var DB_VERSION = 4;
  var DEMO_QUERY_ID = 'aicanvas-web-demo';
  var DEMO_UUID = '00000000-0000-4000-8000-a1ca0000de00';
  var PROJECT_ID = 'p2-' + DEMO_UUID;
  var CANVAS_ID = 'c2-' + DEMO_UUID;
  var ROOT_REF = 'r2-' + DEMO_UUID;
  var DATA_FOLDER = 'project-' + PROJECT_ID;
  var APP_URL = 'app/';
  var DEMO_URL = APP_URL + '?demoProject=' + DEMO_QUERY_ID;

  var EXCHANGE_INDEXES = {
    mediaTaskStatus: ['kind', 'ownerProjectId', 'status', 'canvasId'],
    mediaTaskNode: ['kind', 'ownerProjectId', 'canvasId', 'nodeId'],
    mediaTaskMessage: ['kind', 'ownerProjectId', 'canvasId', 'origin.conversationId', 'origin.messageId'],
    nativeAssetByProject: ['kind', 'record.projectId'],
  };
  var TRANSFER_INDEXES = {
    transferByProjectKindPhase: ['projectId', 'kind', 'phase'],
    transferByKindModePhase: ['kind', 'mode', 'phase'],
  };

  var shot = document.getElementById('shot');
  if (!shot) return;

  var stage = shot.querySelector('.shot-stage');
  var tryBtn = document.getElementById('tryBtn');
  var loading = shot.querySelector('.try-loading');
  var loadingText = shot.querySelector('.try-loading-text');
  var note = document.getElementById('demoNote');
  var exitBtn = document.getElementById('demoExit');
  var frame = null;
  var started = false;

  function setStatus(text) {
    if (loadingText) loadingText.textContent = text;
  }

  /** 按应用原生项目仓储 v4 schema 打开或初始化库。 */
  function openNativeDb() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function (event) {
        var db = req.result;
        var tx = req.transaction;
        var empty = event.oldVersion === 0 || (event.oldVersion === 1 && db.objectStoreNames.length === 0);
        if (empty) {
          db.createObjectStore('projectRoots', { keyPath: 'id' });
          db.createObjectStore('projectContents', { keyPath: 'projectId' });
          db.createObjectStore('canvasDocuments', { keyPath: 'id' }).createIndex('projectId', 'projectId', { unique: false });
          db.createObjectStore('episodes', { keyPath: 'id' }).createIndex('projectId', 'projectId', { unique: false });
          db.createObjectStore('episodeContents', { keyPath: 'episodeId' });
          db.createObjectStore('retiredIds', { keyPath: 'id' });
          db.createObjectStore('projectRevisions', { keyPath: 'projectId' });
          db.createObjectStore('nativeProjectExchange', { keyPath: 'projectId' });
          db.createObjectStore('nativeTransferJournal', { keyPath: 'operationId' }).createIndex('projectId', 'projectId', { unique: false });
        }
        var exchange = tx.objectStore('nativeProjectExchange');
        Object.keys(EXCHANGE_INDEXES).forEach(function (name) {
          if (!exchange.indexNames.contains(name)) exchange.createIndex(name, EXCHANGE_INDEXES[name]);
        });
        var transfer = tx.objectStore('nativeTransferJournal');
        Object.keys(TRANSFER_INDEXES).forEach(function (name) {
          if (!transfer.indexNames.contains(name)) transfer.createIndex(name, TRANSFER_INDEXES[name]);
        });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
      req.onblocked = function () { reject(new Error('IndexedDB blocked')); };
    });
  }

  function resolveDemoImages(nodes, fixtureNodes, previous) {
    if (!Array.isArray(nodes)) return nodes;
    var base = new URL(APP_URL, document.baseURI);
    var sources = new Map();
    fixtureNodes.forEach(function (node) {
      var path = node?.data?.imageUrl;
      if (typeof path !== 'string' || !/^\.\.\/demo\/[\w-]+\.(?:png|jpe?g|webp)$/i.test(path)) return;
      sources.set(node.id, {
        from: previous ? path.replace(/\.[a-z]+$/i, '.svg') : path,
        to: new URL(path, base).href,
      });
    });
    var changed = false;
    var resolved = nodes.map(function (node) {
      var source = sources.get(node?.id);
      if (!source || node?.data?.imageUrl !== source.from) return node;
      changed = true;
      return { ...node, data: { ...node.data, imageUrl: source.to } };
    });
    return changed ? resolved : nodes;
  }

  function writeDemo(payload) {
    var fixtureNodes = Array.isArray(payload.nodes) ? payload.nodes : [];
    return openNativeDb().then(function (db) {
      var tx;
      try {
        tx = db.transaction(['projectRoots', 'projectContents', 'canvasDocuments', 'projectRevisions'], 'readwrite');
      } catch (error) {
        db.close();
        throw error;
      }
      return new Promise(function (resolve, reject) {
        var roots = tx.objectStore('projectRoots');
        var contents = tx.objectStore('projectContents');
        var canvases = tx.objectStore('canvasDocuments');
        var revisions = tx.objectStore('projectRevisions');
        var now = Date.now();
        var rootReq = roots.get(PROJECT_ID);
        var canvasReq = canvases.get(CANVAS_ID);
        var contentReq = contents.get(PROJECT_ID);
        var revReq = revisions.get(PROJECT_ID);
        var pending = 4;

        function onLoaded() {
          if (--pending !== 0) return;
          var existingRoot = rootReq.result;
          var existingCanvas = canvasReq.result;
          if (!existingRoot) {
            roots.put({
              id: PROJECT_ID,
              name: payload.name || '演示项目',
              kind: 'standalone',
              createdAt: now,
              updatedAt: now,
              epoch: 1,
              dataFolder: DATA_FOLDER,
              storageRootRef: ROOT_REF,
              lastOpenedCanvasId: CANVAS_ID,
              storageBindings: [{
                rootRef: ROOT_REF,
                folderName: DATA_FOLDER,
                sourceRecordIds: [],
                source: 'project-managed',
              }],
            });
          }
          if (!contentReq.result) {
            contents.put({
              projectId: PROJECT_ID,
              revisions: { source: 0, script: 0, storyGraph: 0, assets: 0 },
            });
          }
          if (!existingCanvas) {
            canvases.put({
              id: CANVAS_ID,
              projectId: PROJECT_ID,
              episodeId: null,
              storageRootRef: ROOT_REF,
              nodes: resolveDemoImages(fixtureNodes, fixtureNodes, false),
              edges: payload.edges || [],
              groups: [],
              epoch: 1,
              revision: 0,
              revisionScope: 'project',
            });
          } else {
            // 只迁移仍使用原始占位图的演示节点，保留用户替换的图片与其它编辑。
            var nodes = resolveDemoImages(existingCanvas.nodes, fixtureNodes, true);
            if (nodes !== existingCanvas.nodes) canvases.put({ ...existingCanvas, nodes: nodes });
          }
          if (!revReq.result) {
            revisions.put({ projectId: PROJECT_ID, changeRevision: 0 });
          }
        }

        rootReq.onsuccess = onLoaded;
        canvasReq.onsuccess = onLoaded;
        contentReq.onsuccess = onLoaded;
        revReq.onsuccess = onLoaded;
        tx.oncomplete = function () { db.close(); resolve(true); };
        tx.onabort = function () { db.close(); reject(tx.error); };
      });
    });
  }

  /**
   * 每次都换一个新的 iframe 元素。
   * 复用同一个元素重新赋同样的 src 不保证再次触发 load 事件，会把界面卡在加载态。
   */
  function loadFrame(url) {
    return new Promise(function (resolve) {
      var next = document.createElement('iframe');
      next.className = 'demo-frame';
      next.title = 'AI Canvas 浏览器演示';

      var done = false;
      var finish = function () {
        if (done) return;
        done = true;
        if (frame && frame !== next) frame.remove();
        frame = next;
        resolve();
      };
      next.addEventListener('load', finish, { once: true });
      // 应用初始化失败时不要把界面永久卡在加载态
      setTimeout(finish, 20000);
      next.src = url;
      stage.appendChild(next);
    });
  }

  function start() {
    if (started) return;
    started = true;

    shot.classList.add('is-demo');
    if (loading) loading.hidden = false;
    if (tryBtn) tryBtn.hidden = true;
    setStatus('正在加载应用…');

    var payloadPromise = fetch('demo/canvas.json')
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; });

    payloadPromise
      .then(function (payload) {
        if (!payload) return loadFrame(APP_URL);
        setStatus('正在准备演示画布…');
        return writeDemo(payload).then(function () {
          setStatus('正在打开演示画布…');
          return loadFrame(DEMO_URL);
        }, function () {
          return loadFrame(APP_URL);
        });
      })
      .then(function () {
        if (loading) loading.hidden = true;
        if (note) note.hidden = false;
        if (exitBtn) exitBtn.hidden = false;
        shot.classList.add('is-live');
      })
      .catch(function () {
        if (loading) loading.hidden = true;
        if (tryBtn) tryBtn.hidden = false;
        shot.classList.remove('is-demo');
        started = false;
      });
  }

  function stop() {
    stage.querySelectorAll('.demo-frame').forEach(function (el) { el.remove(); });
    frame = null;
    started = false;
    shot.classList.remove('is-demo', 'is-live');
    if (loading) loading.hidden = true;
    if (note) note.hidden = true;
    if (exitBtn) exitBtn.hidden = true;
    if (tryBtn) tryBtn.hidden = false;
  }

  if (tryBtn) tryBtn.addEventListener('click', start);
  if (exitBtn) exitBtn.addEventListener('click', stop);
})();
