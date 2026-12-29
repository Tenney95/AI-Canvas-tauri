/**
 * projectStore/legacyNativeUpgrade — 现存 `v0.11.x`（`p2/e2/c2`）项目单项目无损懒升级与批量落盘升级。
 *
 * 原则：
 * 1. 原位升级：在原物理绑定目录内生成 `.aicanvas/project.db` + `project.aicproj`，绝不搬移或复制用户目录；
 * 2. 原 IndexedDB 数据只读不删，作为天然回退兜底；
 * 3. 存量项目失败时回退到 IDB。新导入须核对落盘结果，失败保留原登记和日志供续接。
 */
import {
  parseProjectStoreError,
  type CandidateInput,
  type ProjectMetaSnapshot,
  type RegistryEntry,
  type ProjectStoreErrorCode,
  type ProjectWriteOp,
} from './types';
import { configValuesEqual } from '../configPatch';
import { extractSafeProjectErrorReason } from '../../utils/projectCreateError';
import { folderOutputHistoryWrite } from './folderDomainRepository';
import { inFlightUpgrades, migrateMediaReceipts } from './mediaMigration';
import { reconcileOpeningTransferGuard, serializeProjectTransfers } from './transferGuard';
import {
  decodeCoverDataUrl,
  projectStoreClose,
  projectStoreCommit,
  projectStoreRead,
  projectStoreRegisterOpen,
  projectStoreUnregister,
  projectStoreWriteCover,
} from './client';
import { computeCanvasGraphPatch } from './canvasDiff';
import {
  beginFolderActivation,
  ensureFolderRegistryLoaded,
  forgetFolderRegistryEntry,
  getActiveFolderProjectId,
  getMaterializingFolderEntry,
  getRegisteredFolderEntry,
  isFolderStoreEnabled,
  isRegisteredFolderProject,
  registerFolderProjectMembers,
  rememberFolderRegistryEntry,
} from './registryCache';
import {
  activateRegisteredFolderProject,
  closeActiveFolderProject,
  type FolderProjectOverview,
} from './folderProjectRepository';
import {
  type NativeProjectAggregate,
  type NativeProjectImportJournal,
  listNativeRetiredIdentityIds,
  readNativeCanvasPreviews,
  readNativeProjectCapture,
  readNativeProjectContent,
} from '../indexedDb/nativeProjectRepository';
import { listNativeProjectUpgradeCandidates } from '../indexedDb/nativeProject/projectRepository';
import { getProjectConversations } from '../indexedDb/chatConversationRepository';
import { getConversationMessages, getProjectMemories } from '../indexedDbService';
import { getProjectAgentTasks } from '../indexedDb/agentTaskRepository';
import { getHistoryEntriesForExport, readActiveIndexedHistory } from '../indexedDb/outputHistoryRepository';
import { listNativeVideoEditorProjectsForProject } from '../indexedDb/nativeVideoEditorRepository';

const CHUNK_LIMIT = 400;

const MATERIALIZATION_KEY = 'folder-materialization-v1';

async function commitInChunks(projectId: string, operations: ProjectWriteOp[], revision: number): Promise<number> {
  for (let offset = 0; offset < operations.length; offset += CHUNK_LIMIT) {
    const slice = operations.slice(offset, offset + CHUNK_LIMIT);
    const receipt = await projectStoreCommit(projectId, { expectedChangeRevision: revision, operations: slice });
    revision = receipt.changeRevision;
  }
  return revision;
}

/**
 * 将单个现有 `v0.11.x`（p2/e2/c2）项目无损原位落盘为 FolderV1 目录工程库。
 * 返回 `true` 表示升级完成且已登记激活；返回 `false` 表示跳过或降级回原 IDB 读取。
 */
export function upgradeLegacyNativeProjectToFolder(projectId: string, selectedFolder?: CandidateInput): Promise<boolean> {
  if (!isFolderStoreEnabled()) return Promise.resolve(false);
  const existing = inFlightUpgrades.get(projectId);
  if (existing) return selectedFolder ? Promise.resolve(false) : existing;

  const task = serializeProjectTransfers(projectId, async () => {
    const result = await performSingleProjectUpgrade(projectId, undefined, undefined, selectedFolder);
    if (selectedFolder && result.failure) throw new Error(result.failure.reason);
    return result.ok;
  }).finally(() => {
    if (inFlightUpgrades.get(projectId) === task) inFlightUpgrades.delete(projectId);
  });
  inFlightUpgrades.set(projectId, task);
  return task;
}

/** 仅处理已提交的新导入。预建目录可能已被启动时的目录扫描发现，登记本身不能证明数据已写入。 */
export async function upgradeImportedProjectToFolder(operation: NativeProjectImportJournal): Promise<void> {
  const { projectId } = operation;
  if (!isFolderStoreEnabled() || operation.phase !== 'db_committed' || operation.mode !== 'import-new'
    || operation.committedToken !== operation.operationId || operation.next.project.id !== projectId) {
    throw new Error('导入项目提交身份无效，请保留原操作');
  }
  const task = serializeProjectTransfers(projectId, async () => (await performSingleProjectUpgrade(projectId, operation)).ok);
  inFlightUpgrades.set(projectId, task);
  try {
    if (!await task) throw new Error('导入项目未能写入目标目录，请保留原操作');
  } finally {
    if (inFlightUpgrades.get(projectId) === task) inFlightUpgrades.delete(projectId);
  }
}

type UpgradeSource = Pick<NativeProjectAggregate, 'project' | 'episodes' | 'canvases'>;

function matchesSource(overview: FolderProjectOverview, { project, episodes, canvases }: UpgradeSource) {
  const byId = new Map(canvases.map(canvas => [canvas.id, canvas]));
  const byEpisode = new Map(episodes.map(episode => [episode.id, episode.canvasId]));
  return overview.meta.projectId === project.id && overview.project?.id === project.id
    && overview.project.kind === project.kind && overview.project.storageRootRef === project.storageRootRef
    && overview.episodes.length === episodes.length && overview.canvases.length === canvases.length
    && overview.episodes.every(ep => ep.projectId === project.id && byEpisode.get(ep.id) === ep.canvasId)
    && overview.canvases.every(row => {
      const canvas = byId.get(row.id);
      return canvas && row.projectId === project.id && row.episodeId === canvas.episodeId
        && row.storageRootRef === canvas.storageRootRef;
    });
}

async function verifyCanvases({ project, canvases }: UpgradeSource, importing: boolean) {
  for (const expected of canvases) {
    const saved = await projectStoreRead<typeof expected | null>(project.id, { op: 'canvasFull', canvasId: expected.id });
    // IPC 遵循 JSON 语义，忽略未定义的可选属性。逐图比对内容和顺序，限制峰值内存。
    if (!saved || saved.id !== expected.id || saved.projectId !== project.id
      || saved.epoch !== expected.epoch || saved.revision !== expected.revision
      || !(['nodes', 'edges', 'groups'] as const).every(key =>
        configValuesEqual(saved[key], JSON.parse(JSON.stringify(expected[key]))))) {
      throw new Error(importing ? '原导入画布内容不完整或已变化，请保留原操作' : '升级画布内容不完整或已变化，已保留原项目');
    }
  }
}

export interface LegacyUpgradeFailure {
  projectId: string;
  name: string;
  code?: ProjectStoreErrorCode;
  reason: string;
  restrictedPath: boolean;
}

interface SingleUpgradeOutcome {
  ok: boolean;
  failure?: LegacyUpgradeFailure;
}

const RESTRICTED_PATH_HINTS = [
  '操作系统保留目录',
  '安装或私有安全区域',
  '私有安全区域',
  '磁盘根目录',
  '用户主目录',
  '符号链接',
  '目录联接',
];

function classifyUpgradeFailure(projectId: string, name: string, error: unknown): LegacyUpgradeFailure {
  const parsed = parseProjectStoreError(error);
  const code = parsed?.code;
  const reason = extractSafeProjectErrorReason(error) ?? '目录不可用或写入失败';
  const restrictedPath = code === 'invalidPath'
    || code === 'permissionDenied'
    || RESTRICTED_PATH_HINTS.some((hint) => reason.includes(hint));
  return { projectId, name, code, reason, restrictedPath };
}

async function performSingleProjectUpgrade(
  projectId: string,
  operation?: NativeProjectImportJournal,
  targetParentCandidate?: CandidateInput,
  selectedFolder?: CandidateInput,
): Promise<SingleUpgradeOutcome> {
  await ensureFolderRegistryLoaded();
  if (selectedFolder && (isRegisteredFolderProject(projectId) || getMaterializingFolderEntry(projectId))) {
    throw new Error('已有同一身份的项目登记，请核对项目目录后重试');
  }
  if (!operation && isRegisteredFolderProject(projectId)) return { ok: true };

  // commitNativeProjectImport 已在同一事务中核验并提交 next 和 exchange，不能从预建空库反读。
  const capture = operation ? { aggregate: operation.next, exchange: operation.exchange }
    : await readNativeProjectCapture(projectId).catch(() => null);
  if (!capture) {
    return {
      ok: false,
      failure: {
        projectId,
        name: projectId,
        reason: '无法读取原项目数据记录',
        restrictedPath: false,
      },
    };
  }

  const { aggregate } = capture;
  const { project, content, episodes, episodeContents, canvases } = aggregate;
  const allScopeIds = [project.id, ...canvases.map((c) => c.id)];

  const pending = getMaterializingFolderEntry(projectId);
  let registration: RegistryEntry | undefined;
  try {
    // 1. 在原物理目录原地初始化空骨架（或按用户选择的合法目录安全复制迁出，绝不删改原目录）；
    //    注意：先不登记到前端 registryCache，确保下方第 4 步仍从原 IndexedDB 读取完整历史/会话/记忆/剪辑数据。
    // 较早的待续接日志没有自选标记。已登记的外部根也必须保留原归属。
    const external = operation && (operation.targetParentSelected
      || (pending ?? getRegisteredFolderEntry(projectId))?.origin === 'external');
    const opened = await projectStoreRegisterOpen(external || pending ? {
      projectId, mode: 'open-registered', resumeMaterialization: true,
      ...(targetParentCandidate ? { candidate: targetParentCandidate } : {}),
    } : targetParentCandidate ? {
      projectId: project.id,
      mode: 'migrate-legacy-native',
      candidate: targetParentCandidate,
      initName: project.name,
      initKind: project.kind,
      initStorageRootRef: project.storageRootRef,
    } : {
      projectId: project.id,
      mode: 'upgrade-legacy-native',
      ...(selectedFolder ? { candidate: selectedFolder } : {}),
      initName: project.name,
      initKind: project.kind,
      initStorageRootRef: project.storageRootRef,
    });
    registration = opened.entry;
    const openedPending = registration.materializing;
    if (openedPending) rememberFolderRegistryEntry(registration);
    else if (operation) forgetFolderRegistryEntry(projectId);
    const publish = beginFolderActivation(project.id);
    if (operation && (opened.entry.projectId !== projectId || opened.entry.kind !== project.kind
      || opened.entry.storageFormat !== 'folder-v1' || (external && opened.entry.origin !== 'external'))) {
      throw new Error('导入目标目录登记与项目身份不一致');
    }

    // 若目录内已有完整的同名工程库（此前已落盘或其它设备已升级），直接校验复用。
    const existingOverview = await projectStoreRead<FolderProjectOverview>(
      project.id,
      { op: 'projectOverview' },
      { binary: false },
    );
    const { meta, project: root, canvases: rows, episodes: existingEpisodes } = existingOverview;
    const initial = meta.changeRevision === 0 && !existingEpisodes.length
      && (external && project.kind === 'standalone'
        ? rows.length === 1 && rows[0].id === canvases[0]?.id && rows[0].projectId === projectId
          && rows[0].episodeId === null && rows[0].revision === 0
        : !rows.length);
    if (meta.projectId !== projectId || root?.id !== projectId || root.kind !== project.kind
      || (!initial && !matchesSource(existingOverview, aggregate))) {
      throw new Error('目标目录的画布或素材根与原项目不一致');
    }
    const source = operation?.operationId ?? ('changeRevision' in capture ? capture.changeRevision : null);
    const progress = (complete: boolean): ProjectWriteOp => ({
      op: 'putProjectKv', key: MATERIALIZATION_KEY, category: 'migration',
      payloadJson: JSON.stringify({ projectId, source, complete }),
    });
    if (openedPending) {
      const stages = await projectStoreRead<{ category: string; payload: { projectId: string; source: unknown } }[]>(
        projectId, { op: 'projectKv', key: MATERIALIZATION_KEY },
      );
      if ((stages.length > 0 || meta.changeRevision > 0) && (stages.length !== 1 || stages[0].category !== 'migration'
        || stages[0].payload?.projectId !== projectId || stages[0].payload.source !== source)) {
        throw new Error('上次升级或导入的源数据已变化，请保留原目录和原操作');
      }
    }
    const hint = { name: project.name, kind: project.kind, updatedAt: project.updatedAt };
    let revision = meta.changeRevision;
    if (revision > 0) {
      // 已发布库只能核验复用。中断的工程库仍要完整接续关联数据，不能仅凭版本号宣布成功。
      await verifyCanvases(aggregate, Boolean(operation));
      if (!openedPending) {
        await migrateMediaReceipts(existingOverview);
        await reconcileOpeningTransferGuard(project.id);
        rememberFolderRegistryEntry(opened.entry, Boolean(opened.manifest.cover));
        publish();
        registerFolderProjectMembers(project.id, [...episodes.map(e => e.id), ...canvases.map(c => c.id)]);
        return { ok: true };
      }
    } else {
      // 2. 写入核心结构：project_root + project_content + episodes + episode_contents + canvases
      const coreOps: ProjectWriteOp[] = [
        {
          op: 'putProjectRoot',
          name: project.name,
          kind: project.kind,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
          epoch: project.epoch,
          dataFolder: project.dataFolder,
          storageRootRef: project.storageRootRef,
          storageBindingsJson: JSON.stringify(project.storageBindings),
          defaultSettingsJson: project.defaultSettings ? JSON.stringify(project.defaultSettings) : null,
          lastOpenedCanvasId: project.lastOpenedCanvasId ?? null,
        },
        {
          op: 'putProjectContent',
          originalWorkJson: content.originalWork ? JSON.stringify(content.originalWork) : null,
          script: content.script ?? null,
          storyGraphJson: content.storyGraph ? JSON.stringify(content.storyGraph) : null,
          dramaAssetsJson: content.dramaAssets ? JSON.stringify(content.dramaAssets) : null,
          standaloneCreativeJson: content.standaloneCreative ? JSON.stringify(content.standaloneCreative) : null,
          revSource: content.revisions.source,
          revScript: content.revisions.script,
          revStoryGraph: content.revisions.storyGraph,
          revAssets: content.revisions.assets,
        },
      ];

      for (const ep of episodes) {
        coreOps.push({
          op: 'putEpisode',
          id: ep.id,
          canvasId: ep.canvasId,
          name: ep.name,
          orderRank: ep.orderRank,
          displayNo: ep.displayNo ?? null,
          createdAt: ep.createdAt,
          updatedAt: ep.updatedAt,
          epoch: ep.epoch,
          revision: ep.revision,
          settingsPolicyJson: JSON.stringify(ep.settingsPolicy),
          creationProfileJson: ep.creationProfile ? JSON.stringify(ep.creationProfile) : null,
          teamProfileOverrideJson: ep.teamProfileOverride ? JSON.stringify(ep.teamProfileOverride) : null,
        });
      }
      for (const body of episodeContents) {
        coreOps.push({
          op: 'putEpisodeContent',
          episodeId: body.episodeId,
          outline: body.outline ?? null,
          script: body.script ?? null,
          scriptFileJson: body.scriptFile ? JSON.stringify(body.scriptFile) : null,
          creativeJson: body.creative ? JSON.stringify(body.creative) : null,
          assetRosterJson: body.assetRoster ? JSON.stringify(body.assetRoster) : null,
          revision: body.revision,
          storageRootRef: body.storageRootRef,
        });
      }
      for (const canvas of canvases) {
        coreOps.push({
          op: 'putCanvasMeta',
          id: canvas.id,
          episodeId: canvas.episodeId,
          storageRootRef: canvas.storageRootRef,
          epoch: canvas.epoch,
          revision: canvas.revision,
          revisionScope: canvas.revisionScope,
          nodeOrderJson: JSON.stringify((canvas.nodes as Array<{ id: string }>).map((n) => n.id)),
          edgeOrderJson: JSON.stringify((canvas.edges as Array<{ id: string }>).map((e) => e.id)),
          groupOrderJson: JSON.stringify((canvas.groups as Array<{ id: string }>).map((g) => g.id)),
        });
      }

      const retiredIds = await listNativeRetiredIdentityIds(project.id);
      for (const retiredId of retiredIds) {
        coreOps.push({
          op: 'putRetiredId',
          id: retiredId,
          payloadJson: JSON.stringify({
            id: retiredId,
            projectId: project.id,
            kind: retiredId.startsWith('e2-') ? 'episode' : 'canvas',
          }),
        });
      }

      if (capture.exchange) {
        coreOps.push({
          op: 'putExchangeRecord',
          recordKey: project.id,
          kind: 'native-project-exchange',
          payloadJson: JSON.stringify({ projectId: project.id, exchange: capture.exchange }),
        });
      }

      // 保留逐画布传输，避免大项目整包超过 IPC 限额。最后一张图成功前
      // 版本保持 0，异常退出后续接可以重写未发布的图，不能将仅有元数据的空库当作成品。
      if (openedPending) coreOps.push(progress(false));
      const core = await projectStoreCommit(project.id, {
        expectedChangeRevision: 0,
        bumpChangeRevision: canvases.length === 0,
        updateManifest: hint,
        operations: coreOps,
      });
      revision = core.changeRevision;

      // 3. 逐画布落盘全部节点/连线/分组行
      for (const canvas of canvases) {
        const patchOp = computeCanvasGraphPatch({
          canvasId: canvas.id,
          nextEpoch: canvas.epoch,
          nextRevision: canvas.revision,
          previous: null,
          next: { nodes: canvas.nodes, edges: canvas.edges, groups: canvas.groups },
          replaceAll: true,
        });
        const graph = await projectStoreCommit(project.id, {
          expectedChangeRevision: 0, bumpChangeRevision: canvas === canvases.at(-1),
          operations: [patchOp],
        });
        revision = graph.changeRevision;
      }
      await verifyCanvases(aggregate, Boolean(operation));
    }

    // 4. 迁移项目级 AI 助手对话、消息、任务、项目记忆、剪辑工程与输出历史（保留原 IDB 不删）
    const domainOps: ProjectWriteOp[] = [];
    const seenConvIds = new Set<string>();
    for (const scopeId of allScopeIds) {
      const convs = await getProjectConversations(scopeId, { includeDeleted: true });
      for (const conv of convs) {
        if (seenConvIds.has(conv.id)) continue;
        seenConvIds.add(conv.id);
        domainOps.push({
          op: 'putChatConversation',
          id: conv.id,
          scopeId: conv.projectId,
          updatedAt: conv.updatedAt,
          deletedAt: conv.deletedAt ?? null,
          pinned: Boolean(conv.pinned),
          payloadJson: JSON.stringify(conv),
        });
        let offset = 0;
        while (true) {
          const page = await getConversationMessages(conv.id, offset, 200);
          for (const msg of page.messages) {
            domainOps.push({
              op: 'putChatMessage',
              id: msg.id,
              conversationId: msg.conversationId,
              sequence: msg.sequence,
              requestId: msg.requestId ?? null,
              payloadJson: JSON.stringify(msg),
            });
          }
          offset += page.messages.length;
          if (offset >= page.total) break;
          if (!page.messages.length) throw new Error('读取原项目会话消息不完整');
        }
      }

      const tasks = await getProjectAgentTasks(scopeId);
      for (const task of tasks) {
        domainOps.push({
          op: 'putAgentTask',
          id: task.id,
          scopeId: task.projectId,
          conversationId: task.conversationId,
          status: task.status,
          updatedAt: task.updatedAt,
          payloadJson: JSON.stringify(task),
        });
      }
    }

    const memories = await getProjectMemories(project.id);
    for (const memory of memories) {
      domainOps.push({
        op: 'putProjectMemory',
        id: memory.id,
        updatedAt: memory.updatedAt,
        conversationId: memory.source?.conversationId ?? null,
        payloadJson: JSON.stringify(memory),
      });
    }

    const editorProjects = await listNativeVideoEditorProjectsForProject(project.id);
    for (const editor of editorProjects) {
      const nodeId = editor.id.includes('::') ? editor.id.slice(editor.id.indexOf('::') + 2) : null;
      domainOps.push({
        op: 'putVideoEditorProject',
        id: editor.id,
        canvasId: editor.projectId,
        nodeId,
        updatedAt: editor.updatedAt,
        payloadJson: JSON.stringify(editor),
      });
    }

    // 复制和新导入已提交历史，但尚未发布目标目录。仅迁移仍有效且与原操作一致的记录。
    const importedOutputs = operation && new Map(operation.history
      .filter(item => item.kind === 'output').map(item => [item.value.id, item.value]));
    for (const canvas of canvases) {
      const historyRows = importedOutputs
        ? await readActiveIndexedHistory(canvas.id)
        : await getHistoryEntriesForExport(canvas.id);
      for (const row of historyRows) {
        if (importedOutputs) {
          const source = importedOutputs.get(row.id);
          if (!source || source.projectId !== canvas.id || source.nodeId !== row.nodeId || source.nodeType !== row.nodeType
            || source.relativePath !== row.relativePath || source.storageRootRef !== row.storageRootRef || row.filePath !== undefined
            || (row.storageRootRef && !project.storageBindings.some(binding => binding.rootRef === row.storageRootRef))) {
            throw new Error('导入输出历史身份不符，请保留原操作');
          }
        }
        domainOps.push(folderOutputHistoryWrite(row));
      }
    }

    if (domainOps.length > 0) {
      revision = await commitInChunks(project.id, domainOps, revision);
    }

    // 5. 同步现有封面预览到 .aicanvas/cover.webp 与本机缓存
    const previews = await readNativeCanvasPreviews(
      canvases.map((c) => ({ projectId: project.id, canvasId: c.id })),
    ).catch(() => new Map());
    let primaryCoverWritten = false;
    for (const canvas of canvases) {
      const preview = previews.get(canvas.id);
      const decoded = preview ? decodeCoverDataUrl(preview.snapshot) : null;
      if (!decoded) continue;
      if (!primaryCoverWritten) {
        primaryCoverWritten = await projectStoreWriteCover(project.id, decoded.bytes).then(() => true, () => false);
      }
      await projectStoreWriteCover(project.id, decoded.bytes, canvas.id).catch(() => undefined);
    }

    // 6. 完整性核对：确认落盘结果与源项目画布/分集数一致
    const verified = await projectStoreRead<FolderProjectOverview>(
      project.id,
      { op: 'projectOverview' },
      { binary: false },
    );
    if (verified.meta.changeRevision !== revision || revision < 1 || !matchesSource(verified, aggregate)) {
      throw new Error('升级后完整性核对未通过');
    }

    await migrateMediaReceipts(verified);
    await reconcileOpeningTransferGuard(project.id);
    if (openedPending) {
      if (!operation && (await readNativeProjectContent(projectId))?.changeRevision !== source) {
        throw new Error('原项目在升级期间已变化，已中止发布并保留原项目');
      }
      // 媒体回执和传输保护也可能推进版本。由持锁的原生会话最后写完成记录、清单和登记。
      const current = await projectStoreRead<ProjectMetaSnapshot>(projectId, { op: 'meta' });
      await projectStoreCommit(projectId, {
        expectedChangeRevision: current.changeRevision,
        expectedProjectEpoch: project.epoch,
        updateManifest: { ...hint, finishMaterialization: true },
        operations: [progress(true)],
      });
    }
    rememberFolderRegistryEntry({ ...opened.entry, materializing: false }, primaryCoverWritten || Boolean(opened.manifest.cover));
    publish();
    registerFolderProjectMembers(project.id, [
      ...episodes.map((e) => e.id),
      ...canvases.map((c) => c.id),
    ]);
    return { ok: true };
  } catch (error) {
    if (registration) {
      if (registration.materializing || operation) await projectStoreClose(projectId).catch(() => undefined);
      else await projectStoreUnregister(projectId).catch(() => undefined);
      if (registration.materializing) rememberFolderRegistryEntry(registration);
      else forgetFolderRegistryEntry(projectId);
    }
    if (operation) throw error;
    return { ok: false, failure: classifyUpgradeFailure(project.id, project.name, error) };
  }
}

export interface BatchUpgradeSummary {
  total: number;
  upgraded: number;
  alreadyUpgraded: number;
  failed: string[];
  failedDetails: LegacyUpgradeFailure[];
  hasRestrictedFailure: boolean;
}

/** 供「设置 → 文件与应用」调用的批量原位升级或安全迁出升级入口。 */
export async function upgradeAllLegacyNativeProjectsToFolder(
  options?: { targetParentCandidate?: CandidateInput; projectId?: string },
): Promise<BatchUpgradeSummary> {
  if (!isFolderStoreEnabled()) {
    return {
      total: 0,
      upgraded: 0,
      alreadyUpgraded: 0,
      failed: [],
      failedDetails: [],
      hasRestrictedFailure: false,
    };
  }
  await ensureFolderRegistryLoaded();
  const catalog = await listNativeProjectUpgradeCandidates();
  const list = options?.projectId ? catalog.filter(item => item.id === options.projectId) : catalog;
  if (options?.projectId && !list.length) throw new Error('未找到原项目，请刷新项目列表后重试');
  let upgraded = 0;
  let alreadyUpgraded = 0;
  const failed: string[] = [];
  const failedDetails: LegacyUpgradeFailure[] = [];

  let parentFailure: LegacyUpgradeFailure | undefined;
  for (const item of list) {
    const pid = item.id;
    if (item.invalid) {
      failed.push(pid);
      failedDetails.push({ projectId: pid, name: item.name,
        reason: '原项目的画布或分集记录不完整，已保留原数据', restrictedPath: false });
      continue;
    }
    if (isRegisteredFolderProject(pid)) {
      alreadyUpgraded += 1;
      continue;
    }
    if (parentFailure) {
      failed.push(pid);
      failedDetails.push({ ...parentFailure, projectId: pid, name: item.name,
        reason: '目标目录不可用，尚未尝试升级此项目' });
      continue;
    }
    const existing = inFlightUpgrades.get(pid);
    if (existing) {
      const ok = await existing.catch(() => false);
      if (ok) upgraded += 1;
      else {
        failed.push(pid);
        failedDetails.push({
          projectId: pid,
          name: item.name,
          reason: '原项目升级未完成，请稍后重试',
          restrictedPath: false,
        });
      }
      continue;
    }
    const previous = getActiveFolderProjectId();
    let outcome: SingleUpgradeOutcome = { ok: false };
    const task = serializeProjectTransfers(pid, async () => {
      try {
        outcome = await performSingleProjectUpgrade(pid, undefined, options?.targetParentCandidate);
      } catch (error) {
        outcome = { ok: false, failure: classifyUpgradeFailure(pid, item.name, error) };
      }
      return outcome.ok;
    }).finally(() => {
      if (inFlightUpgrades.get(pid) === task) inFlightUpgrades.delete(pid);
    });
    inFlightUpgrades.set(pid, task);
    const ok = await task;
    // 批量升级仅借用原生连接。用户已切到其他作品时，不得再抢回活动会话。
    const active = getActiveFolderProjectId();
    if (active === pid && previous !== pid) {
      if (previous && isRegisteredFolderProject(previous)) await activateRegisteredFolderProject(previous);
      else await closeActiveFolderProject(pid);
    }
    if (ok) {
      upgraded += 1;
    } else {
      failed.push(pid);
      const detail = outcome.failure ?? {
        projectId: pid,
        name: item.name,
        reason: '目录不可用或写入失败',
        restrictedPath: false,
      };
      failedDetails.push({ ...detail, name: item.name });
      // 迁出模式下若目标父目录本身被安全规则拒绝，直接终止后续重复尝试。
      if (options?.targetParentCandidate && detail.restrictedPath) parentFailure = detail;
    }
  }

  return {
    total: list.length,
    upgraded,
    alreadyUpgraded,
    failed,
    failedDetails,
    hasRestrictedFailure: failedDetails.some((item) => item.restrictedPath),
  };
}
