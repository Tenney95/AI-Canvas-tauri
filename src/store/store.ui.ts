/**
 * UI slice — panel visibility, menu positioning, dialog state
 */
import type { StateCreator } from 'zustand';
import type { AppState } from './useAppStore';
import type { ReversePromptRequest } from '../types';
import type { AssetFileEntry, AssetFolderSelection, FileTransferOptions, NodeOutputDownloadProgress } from '../services/fileService';
import type { AssetImageRecord, AssetImageSaveInput } from '../types/assetImage';
import type { AppUpdateProgress } from '../services/updateService';
import type { ComfyNodeProgress } from '../types/comfyProgress';
import type { CharacterLibraryOpenRequest } from '../types/dramaAssets';
import { readModel3D } from '../types/model3d';
import type { CinemaBinding } from '../types/cinemaLibrary';
import { isWsagentSharedImagesNode } from '../types/wsagentShared';
import { removeDuplicateShotlistPhotography } from '../services/shotlistPromptService';

export type { ComfyNodeProgress, ComfyNodeProgressStage } from '../types/comfyProgress';

export type SettingsTab = 'general' | 'appearance' | 'files' | 'api' | 'shortcuts' | 'comfyui' | 'storage' | 'plugins' | 'mcp' | 'external-agents';
export const NEW_API_KEY_CONNECTION_ID = '__new__';

export interface ModelStudioRequest {
  nodeId?: string;
  projectId: string;
  selection?: CinemaBinding;
  jobs?: boolean;
  newShape?: boolean;
  importing?: boolean;
}

export interface UISlice {
  modelStudio: ModelStudioRequest | null;
  setModelStudio: (request: ModelStudioRequest | null) => void;
  recentAssetsRevision: number;
  markAssetUsed: (file: Pick<AssetFileEntry, 'path' | 'assetId'>) => Promise<boolean>;
  /** 当前运行期入口请求，不进入项目或配置持久化。 */
  assetsPanelRequest: { tab: 'project' | 'permanent' | 'refmods'; projectId?: string; folder?: AssetFolderSelection; targetNodeId?: string } | null;
  saveAssetImageDetails: (file: AssetFileEntry, input: AssetImageSaveInput, options?: FileTransferOptions) => Promise<AssetImageRecord>;
  settingsOpen: boolean;
  /** 打开设置时要激活的标签页；SettingsPanel 消费后清空 */
  settingsInitialTab: SettingsTab | null;
  /** 打开 API Key 设置后要自动打开的连接 id；NEW_API_KEY_CONNECTION_ID 表示直接打开新建连接弹窗 */
  pendingApiKeyConnectionId: string | null;
  /** 连接弹窗内要展开的模型参数；仅当前运行期使用，不持久化。 */
  pendingApiKeyModelId: string | null;
  nodePickerOpen: boolean;
  avatarMenuOpen: boolean;
  projectLibraryOpen: boolean;
  /** 主窗口项目工作区展示方式；仅当前运行期。 */
  projectWorkspaceView: 'canvas' | 'script';
  /** 项目成功打开后的工作台入口请求；仅当前运行期，消费后清空。 */
  scriptWorkbenchOpenProjectId: string | null;
  /** 帮助中心弹窗；侧边栏菜单和首次引导都从这里打开 */
  helpOpen: boolean;
  /** 首次进入画布及帮助中心重看的入口引导；仅当前运行期。 */
  canvasGuideOpen: boolean;
  activeNodeId: string | null;
  dialogPosition: { x: number; y: number } | null;
  assetsPanelOpen: boolean;
  /** 同一资产库的展示方式，仅用于当前界面，不持久化。 */
  assetsPanelMode: 'modal' | 'drawer' | 'page';
  characterLibraryOpen: boolean;
  characterLibraryRequest: CharacterLibraryOpenRequest | null;
  /** 角色库里的动作库弹层；圆环快捷入口要能越过角色列表直接打开它 */
  characterActionLibraryOpen: boolean;
  historyPanelOpen: boolean;
  minimapVisible: boolean;
  directorDeskRuntimeRequest: {
    instanceId: string;
    openAfterInstall: boolean;
  } | null;
  /** 当前在 prompt 里被 hover 的 @引用节点 id — 用于联动 connected-nodes-float 高亮 */
  hoveredMentionNodeId: string | null;
  /** 从 Toolbar 点击快捷指令后，需要 PromptPanel 自动执行的 preset 操作 */
  pendingPresetAction: {
    nodeId: string;
    filledPrompt: string;
    shouldTrigger: boolean;
    postProcess?: string;
    override?: {
      model?: string;
      provider?: string;
      imageSize?: string;
      aspectRatio?: string;
    };
  } | null;
  /** 反推提示词弹窗的当前请求；null 表示弹窗关闭 */
  reversePromptRequest: ReversePromptRequest | null;
  /** 仅当前运行期使用的 ComfyUI 节点进度；不进入项目节点数据或 IndexedDB。 */
  comfyNodeProgress: Record<string, ComfyNodeProgress>;
  /** 吉祥物与关于窗口共用的应用更新进度，不持久化。 */
  appUpdateProgress: AppUpdateProgress | null;
  setAppUpdateProgress: (progress: AppUpdateProgress) => void;
  /** 节点另存为的下载展示，不持久化；取消句柄留在画布 Hook。 */
  nodeOutputDownload: (NodeOutputDownloadProgress & { fileName: string }) | null;
  setNodeOutputDownload: (progress: UISlice['nodeOutputDownload']) => void;
  setSettingsOpen: (open: boolean, tab?: SettingsTab) => void;
  setSettingsInitialTab: (tab: SettingsTab | null) => void;
  /** 打开 API Key 页的指定连接，可同时展开模型参数；不传连接 id 时打开新建弹窗。 */
  openApiKeySettings: (connectionId?: string, modelId?: string) => void;
  setPendingApiKeyConnectionId: (id: string | null) => void;
  openNodePicker: () => void;
  toggleNodePicker: () => void;
  closeNodePicker: () => void;
  toggleAvatarMenu: () => void;
  closeAvatarMenu: () => void;
  setProjectLibraryOpen: (open: boolean) => void;
  setProjectWorkspaceView: (view: UISlice['projectWorkspaceView']) => void;
  requestScriptWorkbenchOpen: (projectId: string) => void;
  clearScriptWorkbenchOpenRequest: () => void;
  setHelpOpen: (open: boolean) => void;
  setCanvasGuideOpen: (open: boolean) => void;
  openNodeDialog: (nodeId: string, position?: { x: number; y: number }) => void;
  closeNodeDialog: () => void;
  setAssetsPanelOpen: (open: boolean, mode?: UISlice['assetsPanelMode'], request?: UISlice['assetsPanelRequest']) => void;
  setCharacterLibraryOpen: (open: boolean, request?: CharacterLibraryOpenRequest) => void;
  setCharacterActionLibraryOpen: (open: boolean) => void;
  setHistoryPanelOpen: (open: boolean) => void;
  toggleMinimap: () => void;
  requestDirectorDeskRuntime: (instanceId: string, openAfterInstall?: boolean) => void;
  clearDirectorDeskRuntimeRequest: () => void;
  setHoveredMentionNodeId: (id: string | null) => void;
  setPendingPresetAction: (action: UISlice['pendingPresetAction']) => void;
  setReversePromptRequest: (request: ReversePromptRequest | null) => void;
  beginComfyNodeProgress: (progress: Omit<ComfyNodeProgress, 'updatedAt'>) => void;
  updateComfyNodeProgress: (
    nodeId: string,
    requestId: string,
    patch: Partial<Omit<ComfyNodeProgress, 'projectId' | 'nodeId' | 'requestId' | 'clientId'>>,
  ) => void;
  clearComfyNodeProgress: (nodeId: string, requestId: string) => void;
}

export const createUISlice: StateCreator<AppState, [], [], UISlice> = (set, get) => ({
  recentAssetsRevision: 0,
  assetsPanelRequest: null,
  modelStudio: null,
  setModelStudio: (modelStudio) => set({ modelStudio }),
  markAssetUsed: async (file) => {
    try {
      const { markRecentAssetUsed } = await import('../services/fs/recentAssets');
      const recorded = await markRecentAssetUsed(file);
      if (recorded) set((state) => ({ recentAssetsRevision: state.recentAssetsRevision + 1 }));
      return recorded;
    } catch { return false; } // 最近记录写入失败不阻断预览或导入。
  },
  saveAssetImageDetails: async (file, input, options) => {
    const { saveAssetImageMetadata } = await import('../services/fs/assetImageMetadata');
    const record = await saveAssetImageMetadata(file, input, options);
    if (input.tagReplacement) set((state) => ({ recentAssetsRevision: state.recentAssetsRevision + 1 }));
    return record;
  },
  settingsOpen: false,
  settingsInitialTab: null,
  pendingApiKeyConnectionId: null,
  pendingApiKeyModelId: null,
  nodePickerOpen: false,
  avatarMenuOpen: false,
  projectLibraryOpen: false,
  projectWorkspaceView: 'canvas',
  scriptWorkbenchOpenProjectId: null,
  helpOpen: false,
  canvasGuideOpen: false,
  activeNodeId: null,
  dialogPosition: null,
  assetsPanelOpen: false,
  assetsPanelMode: 'modal',
  characterLibraryOpen: false,
  characterLibraryRequest: null,
  characterActionLibraryOpen: false,
  historyPanelOpen: false,
  minimapVisible: true,
  directorDeskRuntimeRequest: null,
  hoveredMentionNodeId: null,
  pendingPresetAction: null,
  reversePromptRequest: null,
  comfyNodeProgress: {},
  appUpdateProgress: null,
  setAppUpdateProgress: (progress) => set({ appUpdateProgress: progress }),
  nodeOutputDownload: null,
  setNodeOutputDownload: (progress) => set({ nodeOutputDownload: progress }),

  setSettingsOpen: (open, tab) => set(open
    ? {
        settingsOpen: true,
        settingsInitialTab: tab ?? null,
        assetsPanelOpen: false,
        characterLibraryOpen: false,
        characterActionLibraryOpen: false,
        historyPanelOpen: false,
        dramaAssetsPanelOpen: false,
        chatOpen: false,
      }
    : { settingsOpen: false, settingsInitialTab: null, pendingApiKeyConnectionId: null, pendingApiKeyModelId: null }),
  setSettingsInitialTab: (tab) => set({ settingsInitialTab: tab }),
  openApiKeySettings: (connectionId, modelId) => set({
    settingsOpen: true,
    settingsInitialTab: 'api',
    pendingApiKeyConnectionId: connectionId ?? NEW_API_KEY_CONNECTION_ID,
    pendingApiKeyModelId: connectionId ? modelId ?? null : null,
    assetsPanelOpen: false,
    characterLibraryOpen: false,
    historyPanelOpen: false,
    dramaAssetsPanelOpen: false,
    chatOpen: false,
  }),
  setPendingApiKeyConnectionId: (id) => set({ pendingApiKeyConnectionId: id, pendingApiKeyModelId: null }),
  openNodePicker: () => set({ nodePickerOpen: true, avatarMenuOpen: false }),
  toggleNodePicker: () => set((s) => ({ nodePickerOpen: !s.nodePickerOpen, avatarMenuOpen: false })),
  closeNodePicker: () => set({ nodePickerOpen: false }),
  toggleAvatarMenu: () => set((s) => ({ avatarMenuOpen: !s.avatarMenuOpen, nodePickerOpen: false })),
  closeAvatarMenu: () => set({ avatarMenuOpen: false }),
  setProjectLibraryOpen: (open) => set({ projectLibraryOpen: open }),
  setProjectWorkspaceView: (view) => set({ projectWorkspaceView: view }),
  requestScriptWorkbenchOpen: (projectId) => set({ scriptWorkbenchOpenProjectId: projectId, projectWorkspaceView: 'script' }),
  clearScriptWorkbenchOpenRequest: () => set({ scriptWorkbenchOpenProjectId: null }),
  setHelpOpen: (open) => set({ helpOpen: open }),
  setCanvasGuideOpen: (open) => set({ canvasGuideOpen: open }),
  openNodeDialog: (nodeId, position) => {
    const state = get();
    const node = state.nodes.find((item) => item.id === nodeId);
    if (node?.data.type === 'ai-3d') {
      if (state.currentProjectId && state.projectLoadStatus === 'ready') {
        set({ activeNodeId: null, dialogPosition: null, pendingPresetAction: null,
          modelStudio: { projectId: state.currentProjectId, nodeId, selection: readModel3D(node.data.model3d)?.binding } });
      }
      return;
    }
    // 宫格、画布智能体与 WSAGENT 互联节点各自处理节点操作，所有入口共用此边界。
    if (node?.type === 'ai-storyboard' || node?.data.type === 'ai-storyboard' || node?.data.type === 'ai-agent' || isWsagentSharedImagesNode(node?.data)) {
      set({ activeNodeId: null, dialogPosition: null, pendingPresetAction: null });
      return;
    }
    if (state.currentProjectId && state.projectLoadStatus === 'ready' && node?.data.shotlistProductionSource?.promptMode === 'snapshot'
      && typeof node.data.prompt === 'string' && node.data.status !== 'loading') {
      const prompt = removeDuplicateShotlistPhotography(node.data.prompt, node.data.cameraSettings);
      if (prompt !== node.data.prompt) state.updateNodeDataTransient(nodeId, { prompt });
    }
    set({ activeNodeId: nodeId, dialogPosition: position ?? null });
  },
  closeNodeDialog: () => set({ activeNodeId: null, dialogPosition: null, pendingPresetAction: null }),
  setAssetsPanelOpen: (open, mode = 'modal', request = null) => set((state) => open
    ? {
        settingsOpen: false,
        assetsPanelOpen: true,
        assetsPanelMode: mode,
        assetsPanelRequest: request,
        ...(request ? { dramaAssetsPanelOpen: false } : {}),
        characterLibraryOpen: false,
        characterActionLibraryOpen: false,
        characterLibraryRequest: null,
        historyPanelOpen: false,
        dramaAssetsPanelOpen: false,
        chatOpen: false,
      }
    : {
        assetsPanelOpen: false,
        assetsPanelMode: 'modal',
        assetsPanelRequest: null,
        dramaAssetsPanelOpen: false,
        ...(state.characterLibraryRequest?.origin === 'assets' ? {
          characterLibraryOpen: false,
          characterActionLibraryOpen: false,
          characterLibraryRequest: null,
        } : {}),
      }),
  setCharacterLibraryOpen: (open, request) => set((state) => open
    ? {
        settingsOpen: false,
        assetsPanelOpen: request?.origin === 'assets' && state.assetsPanelOpen,
        characterLibraryOpen: true,
        characterLibraryRequest: request ?? null,
        characterActionLibraryOpen: request?.section === 'action',
        historyPanelOpen: false,
        dramaAssetsPanelOpen: request?.origin === 'assets' && state.assetsPanelOpen && state.dramaAssetsPanelOpen,
        chatOpen: false,
      }
    : { characterLibraryOpen: false, characterActionLibraryOpen: false, characterLibraryRequest: null }),
  // 角色库里点开时两个都开着（关掉动作库退回角色库）；圆环直接进来时只开这一个
  setCharacterActionLibraryOpen: (open) => set((state) => open
    ? {
        settingsOpen: false,
        assetsPanelOpen: state.characterLibraryOpen && state.characterLibraryRequest?.origin === 'assets' && state.assetsPanelOpen,
        historyPanelOpen: false,
        dramaAssetsPanelOpen: state.characterLibraryOpen && state.characterLibraryRequest?.origin === 'assets' && state.assetsPanelOpen && state.dramaAssetsPanelOpen,
        chatOpen: false,
        characterActionLibraryOpen: true,
      }
    : { characterActionLibraryOpen: false }),
  setHistoryPanelOpen: (open) => set(open
    ? {
        settingsOpen: false,
        assetsPanelOpen: false,
        characterLibraryOpen: false,
        characterActionLibraryOpen: false,
        historyPanelOpen: true,
        dramaAssetsPanelOpen: false,
        chatOpen: false,
      }
    : { historyPanelOpen: false }),
  toggleMinimap: () => set((s) => ({ minimapVisible: !s.minimapVisible })),
  requestDirectorDeskRuntime: (instanceId, openAfterInstall = true) => set((state) => {
    const normalized = instanceId.trim();
    if (!normalized || state.directorDeskRuntimeRequest) return {};
    return { directorDeskRuntimeRequest: { instanceId: normalized, openAfterInstall } };
  }),
  clearDirectorDeskRuntimeRequest: () => set({ directorDeskRuntimeRequest: null }),
  setHoveredMentionNodeId: (id) => set((state) => state.hoveredMentionNodeId === id ? state : { hoveredMentionNodeId: id }),
  setPendingPresetAction: (action) => set({ pendingPresetAction: action }),
  setReversePromptRequest: (request) => set({ reversePromptRequest: request }),
  beginComfyNodeProgress: (progress) => set((state) => ({
    comfyNodeProgress: {
      ...state.comfyNodeProgress,
      [progress.nodeId]: { ...progress, updatedAt: Date.now() },
    },
  })),
  updateComfyNodeProgress: (nodeId, requestId, patch) => set((state) => {
    const current = state.comfyNodeProgress[nodeId];
    if (!current || current.requestId !== requestId) return {};
    return {
      comfyNodeProgress: {
        ...state.comfyNodeProgress,
        [nodeId]: { ...current, ...patch, updatedAt: Date.now() },
      },
    };
  }),
  clearComfyNodeProgress: (nodeId, requestId) => set((state) => {
    const current = state.comfyNodeProgress[nodeId];
    if (!current || current.requestId !== requestId) return {};
    const next = { ...state.comfyNodeProgress };
    delete next[nodeId];
    return { comfyNodeProgress: next };
  }),
});
