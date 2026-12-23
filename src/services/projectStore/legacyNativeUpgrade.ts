/**
 * projectStore/legacyNativeUpgrade — 现存 `v0.11.x`（`p2/e2/c2`）项目单项目无损懒升级与批量落盘升级。
 *
 * 原则：
 * 1. 原位升级：在原物理绑定目录内生成 `.aicanvas/project.db` + `project.aicproj`，绝不搬移或复制用户目录；
 * 2. 原 IndexedDB 数据只读不删，作为天然回退兜底；
 * 3. 单项目升级完成后做 overview 完整性交叉核对；任一步失败立即回滚注册并透明降级回 IDB，绝不阻断打开项目。
 */
import type { ProjectWriteOp } from './types';
import { folderOutputHistoryWrite } from './folderDomainRepository';
import { inFlightUpgrades, migrateMediaReceipts } from './mediaMigration';
import { reconcileOpeningTransferGuard, serializeProjectTransfers } from './transferGuard';
import {
  decodeCoverDataUrl,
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
  isFolderStoreEnabled,
  isRegisteredFolderProject,
  registerFolderProjectMembers,
  rememberFolderRegistryEntry,
} from './registryCache';
import {
  type FolderProjectOverview,
} from './folderProjectRepository';
import {
  listNativeProjectIdentities,
  listNativeRetiredIdentityIds,
  readNativeCanvasPreviews,
  readNativeProjectCapture,
} from '../indexedDb/nativeProjectRepository';
import { getProjectConversations } from '../indexedDb/chatConversationRepository';
import { getConversationMessages, getProjectMemories } from '../indexedDbService';
import { getProjectAgentTasks } from '../indexedDb/agentTaskRepository';
import { getHistoryEntriesForExport } from '../indexedDb/outputHistoryRepository';
import { listNativeVideoEditorProjectsForProject } from '../indexedDb/nativeVideoEditorRepository';

const CHUNK_LIMIT = 400;

async function commitInChunks(projectId: string, operations: ProjectWriteOp[]): Promise<void> {
  for (let offset = 0; offset < operations.length; offset += CHUNK_LIMIT) {
    const slice = operations.slice(offset, offset + CHUNK_LIMIT);
    await projectStoreCommit(projectId, { operations: slice });
  }
}

/**
 * 将单个现有 `v0.11.x`（p2/e2/c2）项目无损原位落盘为 FolderV1 目录工程库。
 * 返回 `true` 表示升级完成且已登记激活；返回 `false` 表示跳过或降级回原 IDB 读取。
 */
export function upgradeLegacyNativeProjectToFolder(projectId: string): Promise<boolean> {
  if (!isFolderStoreEnabled()) return Promise.resolve(false);
  const existing = inFlightUpgrades.get(projectId);
  if (existing) return existing;

  const task = serializeProjectTransfers(projectId, () => performSingleProjectUpgrade(projectId)).finally(() => {
    if (inFlightUpgrades.get(projectId) === task) inFlightUpgrades.delete(projectId);
  });
  inFlightUpgrades.set(projectId, task);
  return task;
}

async function performSingleProjectUpgrade(projectId: string): Promise<boolean> {
  await ensureFolderRegistryLoaded();
  if (isRegisteredFolderProject(projectId)) return true;

  const capture = await readNativeProjectCapture(projectId).catch(() => null);
  if (!capture) return false;

  const { aggregate } = capture;
  const { project, content, episodes, episodeContents, canvases } = aggregate;
  const allScopeIds = [project.id, ...canvases.map((c) => c.id)];

  let registered = false;
  try {
    // 1. 在原物理目录原地初始化空骨架（绝不搬迁目录）；
    //    注意：先不登记到前端 registryCache，确保下方第 4 步仍从原 IndexedDB 读取完整历史/会话/记忆/剪辑数据。
    const opened = await projectStoreRegisterOpen({
      projectId: project.id,
      mode: 'upgrade-legacy-native',
      initName: project.name,
      initKind: project.kind,
      initStorageRootRef: project.storageRootRef,
    });
    registered = true;
    const publish = beginFolderActivation(project.id);

    // 若目录内已有完整的同名工程库（此前已落盘或其它设备已升级），直接校验复用。
    const existingOverview = await projectStoreRead<FolderProjectOverview>(
      project.id,
      { op: 'projectOverview' },
      { binary: false },
    );
    if (
      existingOverview.project
      && existingOverview.canvases.length >= canvases.length
      && existingOverview.meta.changeRevision > 0
    ) {
      await migrateMediaReceipts(existingOverview);
      await reconcileOpeningTransferGuard(project.id);
      rememberFolderRegistryEntry(opened.entry, Boolean(opened.manifest.cover));
      // 核验过程中可能已打开其他项目。保留已接续的目录登记，不抢回活动会话。
      publish();
      registerFolderProjectMembers(project.id, [
        ...existingOverview.episodes.map((e) => e.id),
        ...existingOverview.canvases.map((c) => c.id),
      ]);
      return true;
    }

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

    const retiredIds = await listNativeRetiredIdentityIds(project.id).catch(() => []);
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

    await projectStoreCommit(project.id, {
      bumpChangeRevision: true,
      updateManifest: { name: project.name, kind: project.kind, updatedAt: project.updatedAt },
      operations: coreOps,
    });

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
      await projectStoreCommit(project.id, { operations: [patchOp] });
    }

    // 4. 迁移项目级 AI 助手对话、消息、任务、项目记忆、剪辑工程与输出历史（保留原 IDB 不删）
    const domainOps: ProjectWriteOp[] = [];
    const seenConvIds = new Set<string>();
    for (const scopeId of allScopeIds) {
      const convs = await getProjectConversations(scopeId, { includeDeleted: true }).catch(() => []);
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
          const page = await getConversationMessages(conv.id, offset, 200).catch(() => ({
            messages: [],
            total: 0,
          }));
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
          if (offset >= page.total || page.messages.length === 0) break;
        }
      }

      const tasks = await getProjectAgentTasks(scopeId).catch(() => []);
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

    const memories = await getProjectMemories(project.id).catch(() => []);
    for (const memory of memories) {
      domainOps.push({
        op: 'putProjectMemory',
        id: memory.id,
        updatedAt: memory.updatedAt,
        conversationId: memory.source?.conversationId ?? null,
        payloadJson: JSON.stringify(memory),
      });
    }

    const editorProjects = await listNativeVideoEditorProjectsForProject(project.id).catch(() => []);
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

    for (const canvas of canvases) {
      const historyRows = await getHistoryEntriesForExport(canvas.id).catch(() => []);
      for (const row of historyRows) {
        domainOps.push(folderOutputHistoryWrite(row));
      }
    }

    if (domainOps.length > 0) {
      await commitInChunks(project.id, domainOps);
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
        await projectStoreWriteCover(project.id, decoded.bytes).catch(() => undefined);
        primaryCoverWritten = true;
      }
      await projectStoreWriteCover(project.id, decoded.bytes, canvas.id).catch(() => undefined);
    }

    // 6. 完整性核对：确认落盘结果与源项目画布/分集数一致
    const verified = await projectStoreRead<FolderProjectOverview>(
      project.id,
      { op: 'projectOverview' },
      { binary: false },
    );
    if (
      !verified.project
      || verified.project.id !== project.id
      || verified.episodes.length !== episodes.length
      || verified.canvases.length !== canvases.length
    ) {
      throw new Error('升级后完整性核对未通过');
    }

    await migrateMediaReceipts(verified);
    await reconcileOpeningTransferGuard(project.id);
    rememberFolderRegistryEntry(opened.entry, primaryCoverWritten || Boolean(opened.manifest.cover));
    publish();
    registerFolderProjectMembers(project.id, [
      ...episodes.map((e) => e.id),
      ...canvases.map((c) => c.id),
    ]);
    return true;
  } catch (error) {
    console.warn('[项目存储升级] 原位落盘升级失败，自动保留原 IndexedDB 读取:', projectId, error);
    if (registered) {
      await projectStoreUnregister(projectId).catch(() => undefined);
      forgetFolderRegistryEntry(projectId);
    }
    return false;
  }
}

export interface BatchUpgradeSummary {
  total: number;
  upgraded: number;
  alreadyUpgraded: number;
  failed: string[];
}

/** 供「设置 → 存储」调用的可选批量落盘升级入口。 */
export async function upgradeAllLegacyNativeProjectsToFolder(): Promise<BatchUpgradeSummary> {
  if (!isFolderStoreEnabled()) {
    return { total: 0, upgraded: 0, alreadyUpgraded: 0, failed: [] };
  }
  await ensureFolderRegistryLoaded();
  const list = await listNativeProjectIdentities().catch(() => []);
  let upgraded = 0;
  let alreadyUpgraded = 0;
  const failed: string[] = [];

  for (const item of list) {
    const pid = item.project.id;
    if (isRegisteredFolderProject(pid)) {
      alreadyUpgraded += 1;
      continue;
    }
    const ok = await upgradeLegacyNativeProjectToFolder(pid);
    if (ok) upgraded += 1;
    else failed.push(pid);
  }

  return { total: list.length, upgraded, alreadyUpgraded, failed };
}
