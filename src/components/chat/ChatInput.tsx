/**
 * ChatInput — 输入区组件
 *
 * 常驻对话模型选择器；媒体模型通过轻量 @model mention 按轮覆盖。
 */
import { lazy, Suspense, useRef, useEffect, useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useMotionLevel } from '../../utils/motion';
import { Icon } from '@iconify/react';
import LazyLoadBoundary from '../shared/LazyLoadBoundary';
import SendShortcutMenu from '../shared/SendShortcutMenu';
import ModelSelector from '../nodes/shared/ModelSelector';
import { codexEffortLabel } from '../nodes/shared/useCodexTextModels';
import { parseCodexTextRef } from '../../services/ai/codexTextModel';
import Select from '../shared/Select';
import {
  ANTIGRAVITY_EXTERNAL_PROVIDER_ID,
  CODEX_EXTERNAL_PROVIDER_ID,
  GENERIC_EXTERNAL_AGENT_PROVIDER_IDS,
  getExternalAgentMetadata,
  isAntigravityEffort,
  isCodexEffort,
  isExternalAgentEffort,
  supportsCodexModel,
  supportsExternalAgentModel,
  type ExternalAgentDescriptor,
  type GenericExternalAgentProviderId,
} from '../../types/externalAgent';
import ContextUsageIndicator from './ContextUsageIndicator';
import ChatComposerEditor, { getChatComposerNodeIds, type ChatComposerEditorHandle, type ChatComposerReference } from './ChatComposerEditor';
import ChatImageAttachments from './ChatImageAttachments';
import type { ChatImageReference } from '../../types/chat';
import type { AssistantExecutionSelection } from '../../types/agentTeam';
import { parseChatImageReferences } from '../../services/chat/chatImageReferenceService';
import MentionPicker, { type MentionPickerItem } from '../shared/MentionPicker';
import { resolveDramaMentionItems } from '../nodes/shared/mentionEditorSources';
import { findDramaAsset, listGlobalDramaAssets, resolveDramaAssetImageRef } from '../../services/dramaAssetPrompt';
import { buildDramaMentionId } from '../../types/dramaAssets';
import {
  bestNodeThumb, buildChipEl, buildDramaChipEl, buildSkillChipEl, getNodeMetaMap,
  resolveDramaChipPresentation, syncMediaReferenceLabels,
} from '../nodes/shared/mentionEditorDom';
import { buildReferenceChipEl } from '../shared/referenceChipDom';
import type { GeneralModelConfig, ModelGroup, ModelOption, PromptSubmitShortcut } from '../../types';
import type { SkillPickerOption } from '../../types/agentPackage';
import type { ContextUsageStat } from '../../services/chat/contextManager';
import { useAppStore } from '../../store/useAppStore';
import { createCanvasNodeDataSelector } from '../../utils/canvasNodeDataSelector';
import { t as translate, useT } from '../../i18n';
import { projectSkillPickerOptions } from '../../services/chat/skillCatalog';
import type { MediaModelOption } from '../../services/ai/modelCatalog';
import type { LocalFileGrantSummary } from '../../services/chat/fileGrantService';
import { getPerformanceModeEnabled, subscribePerformanceMode } from '../../services/performanceModeRuntime';
import { getPromptSubmitShortcutHint } from '../../utils/promptSubmitShortcut';

const MetalFx = lazy(() => import('../nodes/shared/PolishMetalFx'));

type PickerTab = 'nodes' | 'assets' | 'models';
const PICKER_TAB_ORDER: readonly PickerTab[] = ['nodes', 'assets', 'models'];
type DramaMentionItem = ReturnType<typeof resolveDramaMentionItems>[number];
type ReferenceSuggestion =
  | { key: string; kind: 'node'; nodeId: string; label: string; displayId?: number }
  | { key: string; kind: 'drama'; item: DramaMentionItem }
  | { key: string; kind: 'model'; model: MediaModelOption };

const DRAMA_KIND_LABELS: Record<string, string> = { character: '角色', scene: '场景', prop: '道具', weapon: '武器' };
const TAB_NOUNS: Record<PickerTab, string> = { nodes: '节点', assets: '资产', models: '模型' };

const MEDIA_KIND_LABELS: Record<string, string> = { image: '图片', video: '视频', audio: '音频' };
const MEDIA_KIND_ICONS: Record<string, string> = {
  image: 'mdi:image-outline',
  video: 'mdi:video-outline',
  audio: 'mdi:music-note-outline',
};

const codexMenuValue = (id: string) => `${CODEX_EXTERNAL_PROVIDER_ID}/${id}`;
const antigravityMenuValue = (id: string) => `${ANTIGRAVITY_EXTERNAL_PROVIDER_ID}/${id}`;
const externalAgentMenuValue = (providerId: GenericExternalAgentProviderId, id: string) => `${providerId}/${id}`;
function externalEffortLabel(effort: string, t: typeof translate): string {
  switch (effort.toLowerCase()) {
    case 'none': return t('无（None）');
    case 'extra': return t('超高（Extra）');
    case 'low':
    case 'medium':
    case 'high':
    case 'xhigh':
    case 'max':
    case 'ultra':
    case 'persistent':
      return codexEffortLabel(effort.toLowerCase(), t);
    default:
      return effort;
  }
}
const REFERENCE_SUGGESTION_LIST_ID = 'chat-reference-suggestions';
const SKILL_SUGGESTION_LIST_ID = 'chat-skill-suggestions';
/** `@` / `/` 补全由键入触发：只做极短淡入淡出，不做位移和缩放，避免打断输入节奏。 */
const KEYBOARD_SUGGESTION_MOTION = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  exit: { opacity: 0 },
  transition: { duration: 0.1 },
} as const;

// 主/独立助手复用节点胶囊；构造时读取当前镜像，避免画布更新重建输入 DOM、打断光标。
const CHAT_REFERENCE_PRESENTATION = {
  createElement: (reference: ChatComposerReference) => {
    if (reference.kind === 'node') {
      return buildChipEl(reference.id, reference.label, getNodeMetaMap(useAppStore.getState().nodes));
    }
    if (reference.kind === 'skill') return buildSkillChipEl(reference.id, reference.label);
    if (reference.kind === 'drama') {
      const presentation = resolveDramaChipPresentation(reference.id);
      return buildDramaChipEl(reference.id, reference.label, presentation.kind, presentation.thumb);
    }
    return buildReferenceChipEl(document, {
      label: reference.label,
      kind: reference.kind === 'image' ? 'image' : 'text',
      iconText: reference.kind === 'image' ? 'I' : 'M',
    });
  },
  synchronize: (root: HTMLDivElement) => syncMediaReferenceLabels(root, getNodeMetaMap(useAppStore.getState().nodes)),
};

interface SkillPickerGroup {
  id: string;
  label: string;
  sourceKind: SkillPickerOption['sourceKind'];
  options: SkillPickerOption[];
}

function filterSkillPickerOptions(
  options: SkillPickerOption[],
  query: string,
): SkillPickerOption[] {
  return options.filter((skill) => fuzzyMatchText(
    query,
    skill.name,
    skill.description,
    skill.fileName,
    skill.sourceLabel,
  ));
}

/** 保持目录原始顺序，只把用户 Skill 分组固定在智能体包之前。 */
function groupSkillPickerOptions(options: SkillPickerOption[]): SkillPickerGroup[] {
  const groups = new Map<string, SkillPickerGroup>();
  for (const option of options) {
    const existing = groups.get(option.sourceGroupId);
    if (existing) {
      existing.options.push(option);
      continue;
    }
    groups.set(option.sourceGroupId, {
      id: option.sourceGroupId,
      label: option.sourceLabel,
      sourceKind: option.sourceKind,
      options: [option],
    });
  }
  return [...groups.values()].sort((left, right) => {
    if (left.sourceKind === right.sourceKind) return 0;
    return left.sourceKind === 'user' ? -1 : 1;
  });
}

function parseReferenceQuery(query: string): { shortcutTab: PickerTab | null; query: string } {
  const shortcut = query.toLocaleLowerCase();
  if (shortcut === 'n') return { shortcutTab: 'nodes', query: '' };
  if (shortcut === 'm') return { shortcutTab: 'models', query: '' };
  if (shortcut === 'a') return { shortcutTab: 'assets', query: '' };
  return { shortcutTab: null, query };
}

function fuzzyMatchModel(model: MediaModelOption, rawQuery: string): boolean {
  const query = rawQuery.trim().toLocaleLowerCase().replace(/\s+/g, '');
  if (!query) return true;
  const text = [model.label, model.value, model.provider, model.groupName, model.description]
    .filter(Boolean)
    .join(' ')
    .toLocaleLowerCase()
    .replace(/\s+/g, '');
  if (text.includes(query)) return true;
  let cursor = 0;
  for (const char of query) {
    cursor = text.indexOf(char, cursor);
    if (cursor < 0) return false;
    cursor += 1;
  }
  return true;
}

function fuzzyMatchText(rawQuery: string, ...values: Array<string | number | undefined>): boolean {
  const query = rawQuery.trim().toLocaleLowerCase().replace(/\s+/g, '');
  if (!query) return true;
  const text = values.filter((value) => value != null).join(' ').toLocaleLowerCase().replace(/\s+/g, '');
  if (text.includes(query)) return true;
  let cursor = 0;
  for (const char of query) {
    cursor = text.indexOf(char, cursor);
    if (cursor < 0) return false;
    cursor += 1;
  }
  return true;
}

interface ChatInputProps {
  /** 当前选中的文本模型 ID */
  assistantModelId?: string;
  onAssistantModelChange: (modelId?: string) => void;
  assistantModelDisabled?: boolean;
  assistantModelHint?: string;
  /** 独立窗口由主窗口下发的脱敏文本模型分组。 */
  assistantModelGroups?: ModelGroup[];
  executionSelection?: AssistantExecutionSelection;
  codexConversationId?: string;
  codexProvider?: ExternalAgentDescriptor;
  codexRefreshing?: boolean;
  codexRefreshFailed?: boolean;
  onRefreshCodex?: (force: boolean) => void;
  antigravityProvider?: ExternalAgentDescriptor;
  antigravityRefreshing?: boolean;
  antigravityRefreshFailed?: boolean;
  onRefreshAntigravity?: (force: boolean) => void;
  externalAgentProviders?: ExternalAgentDescriptor[];
  refreshingExternalProviders?: Partial<Record<GenericExternalAgentProviderId, boolean>>;
  failedExternalProviders?: Partial<Record<GenericExternalAgentProviderId, boolean>>;
  onRefreshExternalAgent?: (providerId: GenericExternalAgentProviderId, force: boolean) => void;
  onCodexChange?: (selection: AssistantExecutionSelection) => void;
  teamConfiguration?: ReactNode;
  teamContextHint?: string;
  appearanceMode: 'dark' | 'light';
  mediaModels: GeneralModelConfig[];
  mediaModelOptions: MediaModelOption[];
  mediaModelAvailability: Record<string, boolean>;
  inputValue: string;
  onInputChange: (value: string) => void;
  onSend: () => void;
  submitShortcut?: PromptSubmitShortcut;
  onSubmitShortcutChange?: (value: PromptSubmitShortcut) => void;
  shortcutSettingsDisabled?: boolean;
  hasActiveTask?: boolean;
  onInterject?: () => void;
  localFileGrants?: LocalFileGrantSummary[];
  imageDrafts?: ChatImageReference[];
  imagePreviewUrls?: Record<string, string>;
  onRemoveImage?: (fileName: string) => void;
  onAuthorizeLocalFiles?: () => void;
  onRevokeLocalFile?: (grantId: string) => void;
  /** 当前会话上下文占用（估算）；无会话时为 null */
  contextUsage?: ContextUsageStat | null;
  disabled?: boolean;
  /** 独立窗口是只读镜像，上传只会写进本窗口 Store 并被下一帧同步覆盖 */
  allowSkillUpload?: boolean;
  /** 独立窗口只接收可选择的 Skill 元数据，不同步正文或来源路径。 */
  skillOptions?: SkillPickerOption[];
  /** 引用插入成功后记录用户使用；独立窗口由主窗口保存。 */
  onSkillUsed?: (skillId: string) => void;
}

export default function ChatInput({
  assistantModelId,
  onAssistantModelChange,
  assistantModelDisabled = false,
  assistantModelHint,
  assistantModelGroups,
  executionSelection,
  codexConversationId,
  codexProvider,
  codexRefreshing = false,
  codexRefreshFailed = false,
  onRefreshCodex,
  antigravityProvider,
  antigravityRefreshing = false,
  antigravityRefreshFailed = false,
  onRefreshAntigravity,
  externalAgentProviders,
  refreshingExternalProviders,
  failedExternalProviders,
  onRefreshExternalAgent,
  onCodexChange,
  teamConfiguration,
  teamContextHint,
  appearanceMode,
  mediaModels,
  mediaModelOptions,
  mediaModelAvailability,
  inputValue,
  onInputChange,
  onSend,
  submitShortcut = 'enter',
  onSubmitShortcutChange,
  shortcutSettingsDisabled = false,
  hasActiveTask = false,
  onInterject,
  localFileGrants = [],
  imageDrafts = [],
  imagePreviewUrls,
  onRemoveImage,
  onAuthorizeLocalFiles,
  onRevokeLocalFile,
  contextUsage,
  disabled = false,
  allowSkillUpload = true,
  skillOptions,
  onSkillUsed,
}: ChatInputProps) {
  const t = useT();
  const codex = executionSelection?.kind === 'codex' ? executionSelection : undefined;
  const antigravity = executionSelection?.kind === 'antigravity' ? executionSelection : undefined;
  const genericExternal = executionSelection?.kind === 'external-agent' ? executionSelection : undefined;
  const externalChat = codex ?? antigravity ?? genericExternal;
  const inputRef = useRef<ChatComposerEditorHandle>(null);
  const motionLevel = useMotionLevel();
  const performanceMode = useSyncExternalStore(subscribePerformanceMode, getPerformanceModeEnabled, getPerformanceModeEnabled);
  const suggestionMotion = performanceMode || motionLevel === 'off' ? undefined : KEYBOARD_SUGGESTION_MOTION;
  const [shortcutMenuAnchor, setShortcutMenuAnchor] = useState<HTMLElement | null>(null);
  const closeShortcutMenu = useCallback(() => setShortcutMenuAnchor(null), []);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [referenceQuery, setReferenceQuery] = useState('');
  const [pickerTab, setPickerTab] = useState<PickerTab | null>(null);
  const { shortcutTab, query: modelQuery } = parseReferenceQuery(referenceQuery);
  const [mediaKind, setMediaKind] = useState<string>('all');
  const [assetKind, setAssetKind] = useState<string>('all');
  const [skillMenuOpen, setSkillMenuOpen] = useState(false);
  const [skillQuery, setSkillQuery] = useState('');
  const [skillUploading, setSkillUploading] = useState(false);
  const [activeSuggestionIndex, setActiveSuggestionIndex] = useState(0);
  const selectPickerNodes = useMemo(() => createCanvasNodeDataSelector(
    ['displayId', 'imageUrl', 'videoUrl', 'thumbnailUrl', 'filePath'],
  ), []);
  const canvasNodes = useAppStore((state) => selectPickerNodes(modelMenuOpen ? state.nodes : undefined));
  const selectDraftNodes = useMemo(() => createCanvasNodeDataSelector(
    ['displayId', 'imageUrl', 'videoUrl', 'thumbnailUrl', 'filePath'], getChatComposerNodeIds(inputValue),
  ), [inputValue]);
  const draftNodes = useAppStore((state) => selectDraftNodes(state.nodes));
  const dramaAssets = useAppStore((state) => state.dramaAssets);
  const globalCharacters = useAppStore((state) => state.globalCharacters);
  const globalScenes = useAppStore((state) => state.globalScenes);
  const globalProps = useAppStore((state) => state.globalProps);
  const globalAssets = useMemo(() => listGlobalDramaAssets({ globalCharacters, globalScenes, globalProps }),
    [globalCharacters, globalScenes, globalProps]);
  const hasGlobalAssetReference = inputValue.includes('@drama{global/');
  useEffect(() => {
    if (modelMenuOpen || hasGlobalAssetReference) void useAppStore.getState().loadGlobalDramaAssets()
      .catch(() => useAppStore.getState().showToast(translate('全局创作资产加载失败，请重试'), 'error'));
  }, [modelMenuOpen, hasGlobalAssetReference]);
  const userSkills = useAppStore((state) => state.userSkills);
  const agentPackageSkills = useAppStore((state) => state.agentPackageSkills);
  const uploadSkill = useAppStore((state) => state.uploadSkill);
  const showToast = useAppStore((state) => state.showToast);
  const storeSkillOptions = useMemo(
    () => projectSkillPickerOptions(userSkills, agentPackageSkills),
    [agentPackageSkills, userSkills],
  );
  const availableSkillOptions = skillOptions ?? storeSkillOptions;
  const compatibleMediaModels = mediaModelOptions;
  const filteredMediaModels = useMemo(
    () => modelMenuOpen ? compatibleMediaModels.filter((model) => fuzzyMatchModel(model, modelQuery)) : [],
    [compatibleMediaModels, modelQuery, modelMenuOpen],
  );
  const filteredCanvasNodes = useMemo(() => canvasNodes
    .filter((node) => node.type !== 'group')
    .filter((node) => fuzzyMatchText(
      modelQuery,
      node.data.label,
      node.data.displayId,
      node.data.displayId != null ? `#${String(node.data.displayId)}` : undefined,
      node.data.type,
      node.id,
    )), [canvasNodes, modelQuery]);
  const filteredSkills = useMemo(
    () => filterSkillPickerOptions(availableSkillOptions, skillQuery),
    [availableSkillOptions, skillQuery],
  );
  const groupedSkills = useMemo(
    () => groupSkillPickerOptions(filteredSkills),
    [filteredSkills],
  );
  const orderedSkills = useMemo(
    () => groupedSkills.flatMap((group) => group.options),
    [groupedSkills],
  );
  const nodeDisplayIds = useMemo(
    () => new Map(draftNodes.map((node) => [node.id, node.data.displayId])),
    [draftNodes],
  );
  // 媒体模型按类型分档，作为「模型」Tab 的筛选芯片
  const mediaKindChips = useMemo(() => {
    const counts = new Map<string, number>();
    for (const model of filteredMediaModels) {
      counts.set(model.mediaKind, (counts.get(model.mediaKind) ?? 0) + 1);
    }
    if (counts.size === 0) return [];
    return [
      { id: 'all', label: t('全部'), count: filteredMediaModels.length },
      ...[...counts].map(([kind, count]) => ({ id: kind, label: t(MEDIA_KIND_LABELS[kind] ?? kind), count })),
    ];
  }, [filteredMediaModels, t]);
  const kindedMediaModels = useMemo(
    () => (mediaKind === 'all' ? filteredMediaModels : filteredMediaModels.filter((m) => m.mediaKind === mediaKind)),
    [filteredMediaModels, mediaKind],
  );
  // 资产库（短剧人物/场景/道具），与节点提示词的 @ 用同一份数据源
  const filteredDramaAssets = useMemo(
    () => modelMenuOpen ? resolveDramaMentionItems(dramaAssets, modelQuery, undefined, globalAssets) : [],
    [dramaAssets, globalAssets, modelQuery, modelMenuOpen],
  );
  const assetKindChips = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of filteredDramaAssets) counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
    if (counts.size === 0) return [];
    return [
      { id: 'all', label: t('全部'), count: filteredDramaAssets.length },
      ...[...counts].map(([kind, count]) => ({ id: kind, label: t(DRAMA_KIND_LABELS[kind] ?? kind), count })),
    ];
  }, [filteredDramaAssets, t]);
  const kindedDramaAssets = useMemo(
    () => (assetKind === 'all' ? filteredDramaAssets : filteredDramaAssets.filter((a) => a.category === assetKind)),
    [assetKind, filteredDramaAssets],
  );

  // 自动模式优先展示有结果的分类；显式选择的分类即使为空也保持选中。
  const tabCounts: Record<PickerTab, number> = {
    nodes: filteredCanvasNodes.length,
    assets: filteredDramaAssets.length,
    models: filteredMediaModels.length,
  };
  const effectiveTab = pickerTab ?? shortcutTab ?? PICKER_TAB_ORDER.find((tab) => tabCounts[tab] > 0) ?? 'nodes';
  const visibleCanvasNodes = useMemo(
    () => effectiveTab === 'nodes' ? filteredCanvasNodes : [],
    [filteredCanvasNodes, effectiveTab],
  );
  const visibleDramaAssets = useMemo(
    () => effectiveTab === 'assets' ? kindedDramaAssets.flatMap((item) => {
      if (item.kind === 'character' || !item.referenceImages?.length) return [item];
      const asset = findDramaAsset(dramaAssets, item.id, globalAssets);
      if (!asset) return [item];
      return item.referenceImages.flatMap((reference, index) => {
        const image = resolveDramaAssetImageRef(asset, item.id.startsWith('global/') ? [] : canvasNodes, reference.id);
        return image ? [{ ...item, id: buildDramaMentionId(item.id, reference.id),
          name: `${item.name} · ${'label' in reference && reference.label || t('参考图 {number}', { number: index + 1 })}`,
          imageNodeId: undefined, imageUrl: image.imageUrl, referenceImages: undefined }] : [];
      });
    }) : [],
    [effectiveTab, kindedDramaAssets, dramaAssets, globalAssets, canvasNodes, t],
  );
  const visibleMediaModels = useMemo(
    () => effectiveTab === 'models' ? kindedMediaModels : [],
    [kindedMediaModels, effectiveTab],
  );

  const modelGroupAvailability = useMemo(() => {
    const availability: Record<string, boolean> = { 'general-models': true };
    for (const model of compatibleMediaModels) {
      availability[model.groupId] = availability[model.groupId]
        || !!mediaModelAvailability[model.value];
    }
    return availability;
  }, [compatibleMediaModels, mediaModelAvailability]);

  const isModelAvailable = useCallback(
    (model: MediaModelOption) => !!mediaModelAvailability[model.value],
    [mediaModelAvailability],
  );

  const handleTextModelSelect = useCallback((model: ModelOption) => {
    if (disabled || assistantModelDisabled) return;
    const modelId = model.value.startsWith('general/')
      ? model.value.slice('general/'.length)
      : model.value;
    onAssistantModelChange(modelId);
  }, [assistantModelDisabled, disabled, onAssistantModelChange]);

  const selectedTextModel = useMemo(() => {
    if (!assistantModelId || assistantModelId.startsWith('general/')) return assistantModelId;
    const isGeneralModel = mediaModels.some((model) => (
      model.category === 'text' && model.id === assistantModelId
    ));
    return isGeneralModel ? `general/${assistantModelId}` : assistantModelId;
  }, [assistantModelId, mediaModels]);

  const insertModelMention = useCallback((model: MediaModelOption) => {
    if (disabled) return;
    inputRef.current?.insertReference({
      kind: 'model',
      id: model.value,
      label: model.label,
    });
    setModelMenuOpen(false);
    setReferenceQuery('');
    setPickerTab(null);
    setMediaKind('all');
    setActiveSuggestionIndex(0);
  }, [disabled]);

  const insertNodeMention = useCallback((nodeId: string, label: string, displayId?: number) => {
    if (disabled) return;
    inputRef.current?.insertReference({
      kind: 'node',
      id: nodeId,
      label,
      displayId,
    });
    setModelMenuOpen(false);
    setReferenceQuery('');
    setPickerTab(null);
    setMediaKind('all');
    setActiveSuggestionIndex(0);
  }, [disabled]);

  // 资产芯片走 @drama{id:name}，发送前由 promptResolver 展开成设定正文或参考图
  const insertDramaMention = useCallback((item: DramaMentionItem) => {
    if (disabled) return;
    inputRef.current?.insertReference({ kind: 'drama', id: item.id, label: item.name });
    setModelMenuOpen(false);
    setReferenceQuery('');
    setPickerTab(null);
    setAssetKind('all');
    setActiveSuggestionIndex(0);
  }, [disabled]);

  const insertSkillReference = useCallback((skillId: string, skillName: string) => {
    if (disabled) return;
    const editor = inputRef.current;
    if (!editor) return;
    editor.insertReference({
      kind: 'skill',
      id: skillId,
      label: skillName,
    });
    onSkillUsed?.(skillId);
    setSkillMenuOpen(false);
    setSkillQuery('');
    setActiveSuggestionIndex(0);
  }, [disabled, onSkillUsed]);

  const referenceSuggestions = useMemo<ReferenceSuggestion[]>(() => [
    ...visibleCanvasNodes.map((node) => ({
      key: `node:${node.id}`,
      kind: 'node' as const,
      nodeId: node.id,
      label: String(node.data.label || t('节点')),
      displayId: node.data.displayId,
    })),
    ...visibleDramaAssets.map((item) => ({
      key: `drama:${item.id}`,
      kind: 'drama' as const,
      item,
    })),
    ...visibleMediaModels
      .filter(isModelAvailable)
      .map((model) => ({
        key: `model:${model.mediaKind}:${model.value}`,
        kind: 'model' as const,
        model,
      })),
  ], [isModelAvailable, t, visibleCanvasNodes, visibleDramaAssets, visibleMediaModels]);
  const skillSuggestions = useMemo(
    () => orderedSkills.map((skill) => ({ key: `skill:${skill.id}`, skill })),
    [orderedSkills],
  );
  const skillSuggestionIndexes = useMemo(
    () => new Map(skillSuggestions.map((suggestion, index) => [suggestion.skill.id, index])),
    [skillSuggestions],
  );
  const referenceSuggestionIndexes = useMemo(
    () => new Map(referenceSuggestions.map((suggestion, index) => [suggestion.key, index])),
    [referenceSuggestions],
  );
  const activeSuggestionCount = modelMenuOpen
    ? referenceSuggestions.length
    : skillMenuOpen
      ? skillSuggestions.length
      : 0;
  const resolvedActiveSuggestionIndex = activeSuggestionCount > 0
    ? Math.min(activeSuggestionIndex, activeSuggestionCount - 1)
    : 0;

  const selectReferenceSuggestion = useCallback((suggestion: ReferenceSuggestion) => {
    if (suggestion.kind === 'node') {
      insertNodeMention(suggestion.nodeId, suggestion.label, suggestion.displayId);
    } else if (suggestion.kind === 'drama') {
      insertDramaMention(suggestion.item);
    } else {
      insertModelMention(suggestion.model);
    }
  }, [insertDramaMention, insertModelMention, insertNodeMention]);

  const handleSuggestionKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || externalChat) return false;
    const suggestionsOpen = modelMenuOpen || skillMenuOpen;
    if (!suggestionsOpen) return false;
    if (!['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(event.key)) return false;
    if (event.key === 'Enter' && event.shiftKey) return false;

    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      setModelMenuOpen(false);
      setSkillMenuOpen(false);
      setReferenceQuery('');
      setSkillQuery('');
      setPickerTab(null);
      setMediaKind('all');
      return true;
    }

    const suggestionCount = modelMenuOpen
      ? referenceSuggestions.length
      : skillSuggestions.length;
    if (suggestionCount === 0) return true;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const offset = event.key === 'ArrowDown' ? 1 : -1;
      setActiveSuggestionIndex((index) => (index + offset + suggestionCount) % suggestionCount);
      return true;
    }

    if (modelMenuOpen) {
      const suggestion = referenceSuggestions[resolvedActiveSuggestionIndex] ?? referenceSuggestions[0];
      if (suggestion) selectReferenceSuggestion(suggestion);
    } else {
      const suggestion = skillSuggestions[resolvedActiveSuggestionIndex] ?? skillSuggestions[0];
      if (suggestion) insertSkillReference(suggestion.skill.id, suggestion.skill.name);
    }
    return true;
  }, [
    externalChat,
    disabled,
    insertSkillReference,
    modelMenuOpen,
    referenceSuggestions,
    resolvedActiveSuggestionIndex,
    selectReferenceSuggestion,
    skillMenuOpen,
    skillSuggestions,
  ]);

  // @ 面板卡片：先节点后模型，顺序与 referenceSuggestions 一致，键盘高亮才对得上
  const referenceItems: MentionPickerItem[] = [
    ...visibleCanvasNodes.map((node) => {
      const label = String(node.data.label || t('节点'));
      const index = referenceSuggestionIndexes.get(`node:${node.id}`);
      return {
        key: `node:${node.id}`,
        domId: index == null ? undefined : `chat-reference-suggestion-${index}`,
        label,
        thumbnailUrl: bestNodeThumb(node.data),
        video: node.data.type === 'ai-video' || node.data.type === 'source-video' || node.data.videoUrl
          ? { src: node.data.videoUrl, filePath: node.data.filePath } : undefined,
        badge: node.data.displayId != null ? `#${String(node.data.displayId)}` : undefined,
        title: `${label} · ${String(node.data.type)}`,
        onSelect: () => insertNodeMention(node.id, label, node.data.displayId),
      };
    }),
    ...visibleDramaAssets.map((item) => {
      const index = referenceSuggestionIndexes.get(`drama:${item.id}`);
      const boundNode = item.imageNodeId ? canvasNodes.find((n) => n.id === item.imageNodeId) : undefined;
      const thumbnailUrl = (boundNode ? bestNodeThumb(boundNode.data) : undefined)
        || item.imageUrl
        || item.referenceImages?.find((reference) => !!reference.imageUrl)?.imageUrl;
      return {
        key: `drama:${item.id}`,
        domId: index == null ? undefined : `chat-reference-suggestion-${index}`,
        label: item.name,
        thumbnailUrl,
        icon: item.category === 'weapon' ? 'lucide:swords' : item.kind === 'scene' ? 'lucide:mountain' : item.kind === 'prop' ? 'lucide:box' : 'mdi:account-box-outline',
        badge: `${item.id.startsWith('global/') ? `${t('全局')} · ` : ''}${t(DRAMA_KIND_LABELS[item.category] ?? item.category)}`,
        title: thumbnailUrl ? t('{name}（引用参考图）', { name: item.name }) : t('{name}（引用设定文字）', { name: item.name }),
        onSelect: () => insertDramaMention(item),
      };
    }),
    ...visibleMediaModels.map((model) => {
      const available = isModelAvailable(model);
      const index = referenceSuggestionIndexes.get(`model:${model.mediaKind}:${model.value}`);
      const detail = available ? model.description : t('请先配置对应供应商');
      return {
        key: `model:${model.mediaKind}:${model.value}`,
        domId: index == null ? undefined : `chat-reference-suggestion-${index}`,
        label: model.label,
        icon: MEDIA_KIND_ICONS[model.mediaKind],
        badge: available ? t(MEDIA_KIND_LABELS[model.mediaKind]) : t('未配置'),
        disabled: !available,
        title: detail,
        tooltip: model.workflowId ? [model.label, detail].filter(Boolean).join('\n') : undefined,
        onSelect: () => insertModelMention(model),
      };
    }),
  ];

  const modelMenuVisible = !disabled && !externalChat && modelMenuOpen;
  const skillMenuVisible = !disabled && !externalChat && skillMenuOpen;
  const activeSuggestionId = modelMenuVisible
    ? (referenceSuggestions.length > 0
      ? `chat-reference-suggestion-${resolvedActiveSuggestionIndex}`
      : undefined)
    : skillMenuVisible && skillSuggestions.length > 0
      ? `chat-skill-suggestion-${resolvedActiveSuggestionIndex}`
      : undefined;

  const handleUploadSkill = useCallback(async (source: 'file' | 'folder') => {
    if (disabled || skillUploading) return;
    setSkillUploading(true);
    try {
      await uploadSkill(source);
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('上传 Skill 失败'), 'error');
    } finally {
      setSkillUploading(false);
    }
  }, [disabled, showToast, skillUploading, t, uploadSkill]);

  // 自动聚焦
  useEffect(() => {
    if (!disabled) {
      inputRef.current?.focus();
    }
  }, [disabled]);

  useEffect(() => {
    const openModelReferences = () => {
      if (disabled) return;
      setSkillMenuOpen(false);
      setSkillQuery('');
      setPickerTab('models');
      setMediaKind('all');
      setReferenceQuery('');
      setModelMenuOpen(true);
      setActiveSuggestionIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    };
    window.addEventListener('chat-open-reference-menu', openModelReferences);
    return () => window.removeEventListener('chat-open-reference-menu', openModelReferences);
  }, [disabled]);

  const codexConnected = codexProvider?.available && !!codexProvider.executionFingerprint;
  const codexModel = codexConnected && codex?.executionFingerprint === codexProvider.executionFingerprint
    ? codexProvider.models.find((model) => model.id === codex.modelId) : undefined;
  const codexEfforts = codexModel?.reasoningEfforts?.filter(isCodexEffort) ?? [];
  const codexEffort = codex?.effort ?? codexModel?.defaultReasoningEffort;
  const invalidEffort = !!codexModel && codexEffort !== undefined && !codexEfforts.includes(codexEffort);
  const codexBlocked = !!codex && (codexRefreshing || !codexModel || invalidEffort);
  const codexLocked = disabled || hasActiveTask || codexRefreshing;
  const catalogFailed = codexRefreshFailed || !!codexProvider?.modelCatalogError;
  const catalogEmpty = !codexProvider?.models.length;
  const showApiBilling = codexConnected && codexProvider.authMode !== 'chatgpt';
  const staleModel = codexConnected && !catalogEmpty && !!codex?.modelId && !codexModel;
  const catalogHint = codexRefreshing ? t('正在刷新 Codex 模型…')
    : catalogFailed && catalogEmpty && !codex ? t('模型列表加载失败，请重新打开菜单重试。')
    : catalogFailed ? (catalogEmpty ? t('模型列表刷新失败，请重试。') : t('刷新失败，正在使用上次的模型列表。'))
      : !codexConnected ? t('请在设置里的「外部 Agent」连接 Codex')
        : catalogEmpty ? t('没有可用的 Codex 模型，请刷新。') : undefined;
  const showCodexStatus = codex && (showApiBilling || catalogHint || invalidEffort || staleModel);
  // 临时切回普通模型时，仅在同一对话、同一执行身份下沿用推理档位。
  const lastCodex = useRef<{ conversationId: string; fingerprint: string; effort: string } | null>(null);
  const lastAntigravity = useRef<{ conversationId: string; fingerprint: string; effort: string } | null>(null);
  const lastGenericExternal = useRef<Partial<Record<GenericExternalAgentProviderId, { conversationId: string; fingerprint: string; effort: string }>>>({});
  const antigravityConnected = antigravityProvider?.available && !!antigravityProvider.executionFingerprint;
  const antigravityModel = antigravityConnected && antigravity?.executionFingerprint === antigravityProvider.executionFingerprint
    ? antigravityProvider.models.find((model) => model.id === antigravity.modelId) : undefined;
  const antigravityEfforts = antigravityModel?.reasoningEfforts?.filter(isAntigravityEffort) ?? [];
  const antigravityEffort = antigravity?.effort ?? antigravityModel?.defaultReasoningEffort;
  const invalidAntigravityEffort = !!antigravityModel && antigravityEffort !== undefined && !antigravityEfforts.includes(antigravityEffort);
  const antigravityBlocked = !!antigravity && (antigravityRefreshing || !antigravityModel || invalidAntigravityEffort);
  const antigravityLocked = disabled || hasActiveTask || antigravityRefreshing;
  const antigravityCatalogFailed = antigravityRefreshFailed || !!antigravityProvider?.modelCatalogError;
  const antigravityCatalogEmpty = !antigravityProvider?.models.length;
  const showAntigravityApiBilling = antigravityConnected && antigravityProvider.authMode !== 'google';
  const staleAntigravityModel = antigravityConnected && !antigravityCatalogEmpty && !!antigravity?.modelId && !antigravityModel;
  const antigravityCatalogHint = antigravityRefreshing ? t('正在刷新 Antigravity 模型…')
    : antigravityCatalogFailed && antigravityCatalogEmpty && !antigravity ? t('模型列表加载失败，请重新打开菜单重试。')
    : antigravityCatalogFailed ? (antigravityCatalogEmpty ? t('模型列表刷新失败，请重试。') : t('刷新失败，正在使用上次的模型列表。'))
      : !antigravityConnected ? t('请在设置里的「外部 Agent」连接 Antigravity')
        : antigravityCatalogEmpty ? t('没有可用的 Antigravity 模型，请刷新。') : undefined;
  const showAntigravityStatus = antigravity && (showAntigravityApiBilling || antigravityCatalogHint || invalidAntigravityEffort || staleAntigravityModel);
  const selectCodexModel = (value: string) => {
    if (codexLocked || !codexProvider?.available || !codexProvider.executionFingerprint) return;
    const target = codexProvider.models.find((model) => codexMenuValue(model.id) === value);
    if (!target) return;
    if (antigravity) {
      lastAntigravity.current = codexConversationId && antigravityModel && antigravityEffort && !invalidAntigravityEffort
        ? { conversationId: codexConversationId, fingerprint: antigravity.executionFingerprint, effort: antigravityEffort }
        : null;
    }
    const cached = lastCodex.current;
    const previous = codexModel ? codexEffort
      : !codex && cached && cached.conversationId === codexConversationId && cached.fingerprint === codexProvider.executionFingerprint
        ? cached.effort : undefined;
    const effort = previous && target.reasoningEfforts?.includes(previous) ? previous : target.defaultReasoningEffort;
    if (!supportsCodexModel(codexProvider.models, target.id, effort)) return;
    onCodexChange?.({ kind: 'codex', modelId: target.id, executionFingerprint: codexProvider.executionFingerprint,
      ...(effort ? { effort } : {}) });
    if (previous && effort && previous !== effort) showToast(t('已切换到该模型的默认思考强度「{effort}」', { effort: codexEffortLabel(effort, t) }));
  };
  const selectAntigravityModel = (value: string) => {
    if (antigravityLocked || !antigravityProvider?.available || !antigravityProvider.executionFingerprint) return;
    const target = antigravityProvider.models.find((model) => antigravityMenuValue(model.id) === value);
    if (!target) return;
    if (codex) {
      lastCodex.current = codexConversationId && codexModel && codexEffort && !invalidEffort
        ? { conversationId: codexConversationId, fingerprint: codex.executionFingerprint, effort: codexEffort }
        : null;
    }
    const cached = lastAntigravity.current;
    const previous = antigravityModel ? antigravityEffort
      : !antigravity && cached && cached.conversationId === codexConversationId && cached.fingerprint === antigravityProvider.executionFingerprint
        ? cached.effort : undefined;
    const effort = previous && target.reasoningEfforts?.includes(previous) ? previous : target.defaultReasoningEffort;
    if (!supportsExternalAgentModel(ANTIGRAVITY_EXTERNAL_PROVIDER_ID, antigravityProvider.models, target.id, effort)) return;
    onCodexChange?.({ kind: 'antigravity', modelId: target.id, executionFingerprint: antigravityProvider.executionFingerprint,
      ...(effort ? { effort } : {}) });
    if (previous && effort && previous !== effort) showToast(t('已切换到该模型的默认思考强度「{effort}」', { effort: externalEffortLabel(effort, t) }));
  };
  const projectCodex = !externalChat && parseCodexTextRef(selectedTextModel);
  const projectCodexLabel = projectCodex && (codexProvider?.executionFingerprint === projectCodex.executionFingerprint
    ? codexProvider.models.find((model) => model.id === projectCodex.modelId)?.name : undefined);
  const allowExternalGroups = !assistantModelDisabled && executionSelection?.kind !== 'team';
  const showCodexGroup = allowExternalGroups && !!(codex || onCodexChange);
  const showAntigravityGroup = allowExternalGroups && !!(antigravity || antigravityProvider || onRefreshAntigravity);
  const codexGroups = showCodexGroup ? [{
    id: CODEX_EXTERNAL_PROVIDER_ID,
    label: 'Codex',
    badgeText: 'CX',
    activeLabel: codex ? codexModel?.name ?? t('选择 Codex 模型')
      : projectCodex ? projectCodexLabel || projectCodex.modelId : undefined,
    description: catalogHint ?? t('与 Codex 文字对话，不调用画布工具'),
    disabled: codexLocked || !codexConnected || catalogEmpty,
    disabledReason: catalogHint,
    items: codexConnected && !catalogEmpty
      ? codexProvider.models.map(({ id, name, isDefault }) => ({
        value: codexMenuValue(id), label: isDefault ? `${name} · ${t('默认')}` : name,
      }))
      : [{ value: codexMenuValue(''), label: catalogHint ?? t('选择 Codex 模型'), disabled: true }],
    onMenuOpen: !codex && !codexLocked && (!codexConnected || catalogEmpty) ? () => onRefreshCodex?.(false) : undefined,
    onSelect: selectCodexModel,
  }] : [];
  const antigravityGroups = showAntigravityGroup ? [{
    id: ANTIGRAVITY_EXTERNAL_PROVIDER_ID,
    label: 'Antigravity',
    badgeText: 'AG',
    activeLabel: antigravity ? antigravityModel?.name ?? t('选择 Antigravity 模型') : undefined,
    description: antigravityCatalogHint ?? t('与 Antigravity 文字对话，不调用画布工具'),
    disabled: antigravityLocked || !antigravityConnected || antigravityCatalogEmpty,
    disabledReason: antigravityCatalogHint,
    items: antigravityConnected && !antigravityCatalogEmpty
      ? antigravityProvider.models.map(({ id, name, isDefault }) => ({
        value: antigravityMenuValue(id), label: isDefault ? `${name} · ${t('默认')}` : name,
      }))
      : [{ value: antigravityMenuValue(''), label: antigravityCatalogHint ?? t('选择 Antigravity 模型'), disabled: true }],
    onMenuOpen: !antigravity && !antigravityLocked && (!antigravityConnected || antigravityCatalogEmpty)
      ? () => onRefreshAntigravity?.(false) : undefined,
    onSelect: selectAntigravityModel,
  }] : [];
  const activeGenericProviderId = genericExternal?.providerId;
  const activeGenericMeta = activeGenericProviderId ? getExternalAgentMetadata(activeGenericProviderId) : undefined;
  const activeGenericProvider = activeGenericProviderId
    ? externalAgentProviders?.find((entry) => entry.id === activeGenericProviderId) : undefined;
  const activeGenericRefreshing = !!(activeGenericProviderId && refreshingExternalProviders?.[activeGenericProviderId]);
  const activeGenericConnected = !!(activeGenericProvider?.available && activeGenericProvider.executionFingerprint);
  const activeGenericModel = activeGenericConnected
    && genericExternal?.executionFingerprint === activeGenericProvider?.executionFingerprint
    ? activeGenericProvider.models.find((model) => model.id === genericExternal.modelId) : undefined;
  const activeGenericEfforts = activeGenericProviderId && activeGenericModel?.reasoningEfforts
    ? activeGenericModel.reasoningEfforts.filter((effort) => isExternalAgentEffort(activeGenericProviderId, effort))
    : [];
  const activeGenericEffort = genericExternal?.effort ?? activeGenericModel?.defaultReasoningEffort;
  const invalidGenericEffort = !!activeGenericModel && activeGenericEffort !== undefined
    && !activeGenericEfforts.includes(activeGenericEffort);
  const activeGenericBlocked = !!genericExternal
    && (activeGenericRefreshing || !activeGenericModel || invalidGenericEffort);
  const activeGenericLocked = disabled || hasActiveTask || activeGenericRefreshing;
  const activeGenericCatalogEmpty = !activeGenericProvider?.models.length;
  const staleGenericModel = activeGenericConnected && !activeGenericCatalogEmpty
    && !!genericExternal?.modelId && !activeGenericModel;
  const genericCatalogHintFor = (
    providerId: GenericExternalAgentProviderId,
    provider: ExternalAgentDescriptor | undefined,
    isSelected: boolean,
  ) => {
    const meta = getExternalAgentMetadata(providerId);
    const refreshing = !!refreshingExternalProviders?.[providerId];
    const failed = !!failedExternalProviders?.[providerId] || !!provider?.modelCatalogError;
    const connected = !!(provider?.available && provider.executionFingerprint);
    const empty = !provider?.models.length;
    if (refreshing) return t('正在刷新 {name} 模型…', { name: meta.shortName });
    if (failed && empty && !isSelected) return t('模型列表加载失败，请重新打开菜单重试。');
    if (failed) return empty ? t('模型列表刷新失败，请重试。') : t('刷新失败，正在使用上次的模型列表。');
    if (!connected) return t('请在设置里的「外部 Agent」连接 {name}', { name: meta.shortName });
    if (empty) return t('没有可用的 {name} 模型，请刷新。', { name: meta.shortName });
    return undefined;
  };
  const activeGenericCatalogHint = activeGenericProviderId
    ? genericCatalogHintFor(activeGenericProviderId, activeGenericProvider, true) : undefined;
  const showGenericExternalStatus = !!genericExternal
    && !!(activeGenericCatalogHint || invalidGenericEffort || staleGenericModel);
  const selectGenericExternalModel = (providerId: GenericExternalAgentProviderId, value: string) => {
    const provider = externalAgentProviders?.find((entry) => entry.id === providerId);
    const locked = disabled || hasActiveTask || !!refreshingExternalProviders?.[providerId];
    if (locked || !provider?.available || !provider.executionFingerprint) return;
    const target = provider.models.find((model) => externalAgentMenuValue(providerId, model.id) === value);
    if (!target) return;
    if (codex) {
      lastCodex.current = codexConversationId && codexModel && codexEffort && !invalidEffort
        ? { conversationId: codexConversationId, fingerprint: codex.executionFingerprint, effort: codexEffort }
        : null;
    }
    if (antigravity) {
      lastAntigravity.current = codexConversationId && antigravityModel && antigravityEffort && !invalidAntigravityEffort
        ? { conversationId: codexConversationId, fingerprint: antigravity.executionFingerprint, effort: antigravityEffort }
        : null;
    }
    if (genericExternal && genericExternal.providerId !== providerId && activeGenericModel && activeGenericEffort && !invalidGenericEffort && codexConversationId) {
      lastGenericExternal.current[genericExternal.providerId] = {
        conversationId: codexConversationId,
        fingerprint: genericExternal.executionFingerprint,
        effort: activeGenericEffort,
      };
    }
    const cached = lastGenericExternal.current[providerId];
    const previous = genericExternal?.providerId === providerId && activeGenericModel
      ? activeGenericEffort
      : cached && cached.conversationId === codexConversationId && cached.fingerprint === provider.executionFingerprint
        ? cached.effort : undefined;
    const effort = previous && target.reasoningEfforts?.includes(previous) ? previous : target.defaultReasoningEffort;
    if (!supportsExternalAgentModel(providerId, provider.models, target.id, effort)) return;
    onCodexChange?.({
      kind: 'external-agent',
      providerId,
      modelId: target.id,
      executionFingerprint: provider.executionFingerprint,
      ...(effort ? { effort } : {}),
    });
    if (previous && effort && previous !== effort) {
      showToast(t('已切换到该模型的默认思考强度「{effort}」', { effort: externalEffortLabel(effort, t) }));
    }
  };
  const genericExternalGroups = allowExternalGroups && onCodexChange
    ? GENERIC_EXTERNAL_AGENT_PROVIDER_IDS.flatMap((providerId) => {
      const provider = externalAgentProviders?.find((entry) => entry.id === providerId);
      const isSelected = activeGenericProviderId === providerId;
      if (!isSelected && !provider?.available) return [];
      const meta = getExternalAgentMetadata(providerId);
      const refreshing = !!refreshingExternalProviders?.[providerId];
      const locked = disabled || hasActiveTask || refreshing;
      const connected = !!(provider?.available && provider.executionFingerprint);
      const empty = !provider?.models.length;
      const hint = genericCatalogHintFor(providerId, provider, isSelected);
      return [{
        id: providerId,
        label: meta.shortName,
        badgeText: meta.badgeText,
        activeLabel: isSelected ? activeGenericModel?.name ?? t('选择 {name} 模型', { name: meta.shortName }) : undefined,
        description: hint ?? t('与 {name} 文字对话，不调用画布工具', { name: meta.shortName }),
        disabled: locked || !connected || empty,
        disabledReason: hint,
        items: connected && !empty
          ? provider.models.map(({ id, name, isDefault }) => ({
            value: externalAgentMenuValue(providerId, id), label: isDefault ? `${name} · ${t('默认')}` : name,
          }))
          : [{ value: externalAgentMenuValue(providerId, ''), label: hint ?? t('选择 {name} 模型', { name: meta.shortName }), disabled: true }],
        onMenuOpen: !isSelected && !locked && (!connected || empty)
          ? () => onRefreshExternalAgent?.(providerId, false) : undefined,
        onSelect: (value: string) => selectGenericExternalModel(providerId, value),
      }];
    }) : [];
  const hasGenericExternalGroups = !!(allowExternalGroups && onCodexChange
    && GENERIC_EXTERNAL_AGENT_PROVIDER_IDS.some((providerId) => {
      const provider = externalAgentProviders?.find((entry) => entry.id === providerId);
      return activeGenericProviderId === providerId || !!provider?.available;
    }));
  const extraModelGroups = showCodexGroup || showAntigravityGroup || hasGenericExternalGroups
    ? [...codexGroups, ...antigravityGroups, ...genericExternalGroups] : undefined;
  const externalBlocked = codexBlocked || antigravityBlocked || activeGenericBlocked;
  const codexLabel = (label: string, isDefault?: boolean) => isDefault
    ? <>{label}<span className="text-canvas-text-muted [.ui-select__trigger-text_&]:hidden"> · {t('默认')}</span></>
    : label;
  const inputImages = parseChatImageReferences(inputValue);
  const images = [...new Map([...inputImages, ...imageDrafts].map((image) => [image.fileName, image])).values()];
  const sendDisabled = (!inputValue.trim() && !images.length) || disabled || externalBlocked;
  const sendButton = (
    <button type="button" disabled={sendDisabled} onClick={onSend}
      className="ui-ai-input__icon-btn ui-ai-input__submit chat-panel-send-btn"
      aria-haspopup="menu" aria-expanded={!disabled && !!shortcutMenuAnchor}
      aria-label={hasActiveTask ? t('将消息加入队列') : t('发送消息')}
      title={`${hasActiveTask ? t('当前任务完成后发送') : t('发送消息')} · ${getPromptSubmitShortcutHint(submitShortcut)} · ${t('右键设置发送快捷键')}`}>
      {/* 输入框失焦时图标路径可能重建，让按钮始终接收按下和松开。 */}
      <Icon icon={hasActiveTask ? 'mdi:playlist-plus' : 'lucide:arrow-up'} className="pointer-events-none" width={16} height={16} aria-hidden="true" />
    </button>
  );

  return (
    <div className="chat-panel-input-area flex-shrink-0 px-3 py-2">
      <div className="ui-ai-input chat-panel-input-box">
        <div className="ui-ai-input__body">
          <ChatImageAttachments images={images} previews={imagePreviewUrls} onRemove={(fileName) => {
            if (disabled) return;
            const nextValue = inputImages.filter((image) => image.fileName === fileName)
              .reduce((text, image) => text.replaceAll(image.raw, ''), inputValue);
            if (nextValue !== inputValue) onInputChange(nextValue);
            onRemoveImage?.(fileName);
          }} />
          {!externalChat && localFileGrants.length > 0 && (
            <div className="mb-2 flex max-h-16 flex-wrap gap-1.5 overflow-y-auto">
              {localFileGrants.map((grant) => (
                <span
                  key={grant.id}
                  title={`${grant.displayName} · ${Math.ceil(grant.size / 1024)} KB`}
                  className="inline-flex items-center gap-1 rounded-full border border-canvas-border/60
                             bg-canvas-hover/70 py-1 pl-2.5 pr-1 text-[11px] leading-none text-canvas-text-secondary"
                >
                  <Icon icon="mdi:file-document-outline" width="12" className="shrink-0 text-canvas-text-muted/80" />
                  <span className="max-w-[100px] truncate">{grant.displayName}</span>
                  {onRevokeLocalFile && (
                    <button
                      type="button"
                      disabled={disabled}
                      aria-label={t('撤销 {name} 的读取授权', { name: grant.displayName })}
                      onClick={() => onRevokeLocalFile(grant.id)}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-canvas-text-muted transition-colors
                                 hover:bg-red-500/15 hover:text-red-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400/50"
                    >
                      <Icon icon="mdi:close" width="11" />
                    </button>
                  )}
                </span>
              ))}
            </div>
          )}
          <ChatComposerEditor
            ref={inputRef}
            value={inputValue}
            onChange={(value) => { if (!disabled) onInputChange(value); }}
            onSubmit={externalBlocked ? () => undefined : onSend}
            canSubmitEmpty={imageDrafts.length > 0}
            submitShortcut={submitShortcut}
            nodeDisplayIds={nodeDisplayIds}
            referencePresentation={CHAT_REFERENCE_PRESENTATION}
            onMentionQueryChange={(query) => {
              if (disabled || externalChat) return;
              setModelMenuOpen(query != null);
              setActiveSuggestionIndex(0);
              const nextQuery = query ?? '';
              if (query == null || parseReferenceQuery(nextQuery).shortcutTab) setPickerTab(null);
              if (query == null) {
                setMediaKind('all');
                setAssetKind('all');
              }
              setReferenceQuery(nextQuery);
              if (query != null) setSkillMenuOpen(false);
            }}
            onSlashQueryChange={(query) => {
              if (disabled || externalChat) return;
              setSkillMenuOpen(query != null);
              setActiveSuggestionIndex(0);
              setSkillQuery(query ?? '');
              if (query != null) setModelMenuOpen(false);
            }}
            onSuggestionKeyDown={handleSuggestionKeyDown}
            suggestionListId={modelMenuOpen ? REFERENCE_SUGGESTION_LIST_ID : SKILL_SUGGESTION_LIST_ID}
            activeSuggestionId={activeSuggestionId}
            suggestionsOpen={modelMenuVisible || skillMenuVisible}
            placeholder={`${codex ? t('与 Codex 文字对话，不调用画布工具') : antigravity ? t('与 Antigravity 文字对话，不调用画布工具') : activeGenericMeta ? t('与 {name} 文字对话，不调用画布工具', { name: activeGenericMeta.shortName }) : t('输入消息，@n 节点 · @a 资产 · @m 模型 · / 调用 Skill')}\n${getPromptSubmitShortcutHint(submitShortcut)}`}
            disabled={disabled}
          />
        </div>

        {executionSelection?.kind === 'team' && teamContextHint && (
          <p className="min-w-0 px-2 pb-1 text-xs leading-relaxed text-canvas-text-secondary">{teamContextHint}</p>
        )}
        {assistantModelHint && <p className="ui-hint px-2 pb-1">{assistantModelHint}</p>}
        {showCodexStatus && <div className="ui-hint flex flex-wrap items-center gap-x-2 gap-y-1 px-2 pb-1" role="status">
          {showApiBilling && t('使用 OpenAI API Key，按 API 用量计费')}
          {catalogHint}
          {!codexRefreshing && invalidEffort && t('请重新选择思考强度。')}
          {!codexRefreshing && staleModel && t('请刷新 Codex 连接并重新选择模型')}
        </div>}
        {showAntigravityStatus && <div className="ui-hint flex flex-wrap items-center gap-x-2 gap-y-1 px-2 pb-1" role="status">
          {showAntigravityApiBilling && t('使用 Gemini API Key，按 API 用量计费')}
          {antigravityCatalogHint}
          {!antigravityRefreshing && invalidAntigravityEffort && t('请重新选择思考强度。')}
          {!antigravityRefreshing && staleAntigravityModel && t('请刷新 Antigravity 连接并重新选择模型')}
        </div>}
        {showGenericExternalStatus && activeGenericMeta && <div className="ui-hint flex flex-wrap items-center gap-x-2 gap-y-1 px-2 pb-1" role="status">
          {activeGenericCatalogHint}
          {!activeGenericRefreshing && invalidGenericEffort && t('请重新选择思考强度。')}
          {!activeGenericRefreshing && staleGenericModel && t('请刷新 {name} 连接并重新选择模型', { name: activeGenericMeta.shortName })}
        </div>}
        <div className="ui-ai-input__footer ui-ai-input__footer--single-row chat-panel-input-toolbar">
          <AnimatePresence>
            {modelMenuVisible && (
            <motion.div
              {...suggestionMotion}
              className="absolute bottom-[calc(100%+8px)] left-0 right-0 z-20"
            >
              <MentionPicker
                listId={REFERENCE_SUGGESTION_LIST_ID}
                ariaLabel={t('节点与模型引用')}
                tabs={[
                  { id: 'nodes', label: t('画布节点'), icon: 'mdi:image-multiple-outline' },
                  { id: 'assets', label: t('资产库'), icon: 'mdi:bookshelf' },
                  { id: 'models', label: t('模型'), icon: 'mdi:cube-outline' },
                ]}
                activeTab={effectiveTab}
                onTabChange={(id) => {
                  setPickerTab(id as PickerTab);
                  setActiveSuggestionIndex(0);
                }}
                chips={effectiveTab === 'models'
                  ? mediaKindChips
                  : effectiveTab === 'assets' ? assetKindChips : undefined}
                activeChip={effectiveTab === 'assets' ? assetKind : mediaKind}
                onChipChange={(id) => {
                  if (effectiveTab === 'assets') setAssetKind(id);
                  else setMediaKind(id);
                  setActiveSuggestionIndex(0);
                }}
                items={referenceItems}
                activeKey={referenceSuggestions[resolvedActiveSuggestionIndex]?.key}
                onItemHover={(key) => {
                  const index = referenceSuggestionIndexes.get(key);
                  if (index != null) setActiveSuggestionIndex(index);
                }}
                emptyText={modelQuery
                  ? t('没有匹配"{query}"的{noun}', { query: modelQuery, noun: t(TAB_NOUNS[effectiveTab]) })
                  : t('暂无可引用的{noun}', { noun: t(TAB_NOUNS[effectiveTab]) })}
              />
            </motion.div>
          )}
          </AnimatePresence>
          <AnimatePresence>
          {skillMenuVisible && (
            <motion.div
              {...suggestionMotion}
               id={SKILL_SUGGESTION_LIST_ID}
               role="listbox"
               aria-label={t('Skill 引用')}
               className="absolute bottom-[calc(100%+8px)] left-0 right-0 z-20 max-h-72 overflow-y-auto rounded-xl border border-canvas-border bg-canvas-surface shadow-xl">
              <div className="sticky top-0 z-20 flex items-center justify-between bg-canvas-surface px-3 py-1.5 text-[10px] font-medium text-canvas-text-muted">
                <span>Skill</span>
                <span className="flex items-center gap-2">
                  <span>{filteredSkills.length}</span>
                  {allowSkillUpload && ([
                    { source: 'folder', label: '上传 Skill 文件夹', title: '上传 Skill 文件夹', icon: 'mdi:folder-plus-outline' },
                    { source: 'file', label: '上传 Skill 文件', title: '上传 Skill 文件（支持 .zip / .tar.gz / .tgz）', icon: 'mdi:file-plus-outline' },
                  ] as const).map((upload) => (
                    <button
                      key={upload.source}
                      type="button"
                      disabled={disabled || skillUploading}
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleUploadSkill(upload.source);
                      }}
                      aria-label={t(upload.label)}
                      title={t(upload.title)}
                      className="ui-btn ui-btn--ghost ui-btn--sm"
                    >
                      <Icon icon={skillUploading ? 'mdi:loading' : upload.icon} width="15" className={skillUploading ? 'animate-spin' : ''} />
                    </button>
                  ))}
                </span>
              </div>
              <div className="px-1 pb-1">
                {filteredSkills.length > 0 ? groupedSkills.map((group) => (
                  <section
                    key={group.id}
                    role="group"
                    aria-label={group.sourceKind === 'user' ? t('我的 Skill') : group.label}
                  >
                    <div className="flex items-center justify-between px-3 pb-1 pt-2 text-[10px] font-medium text-canvas-text-muted">
                      <span className="truncate">
                        {group.sourceKind === 'user' ? t('我的 Skill') : group.label}
                      </span>
                      <span className="ml-2 shrink-0">{group.options.length}</span>
                    </div>
                    {group.options.map((skill) => {
                      const skillIndex = skillSuggestionIndexes.get(skill.id) ?? 0;
                      return (
                        <button
                          key={skill.id}
                          id={`chat-skill-suggestion-${skillIndex}`}
                          type="button"
                          role="option"
                          aria-selected={skillIndex === resolvedActiveSuggestionIndex}
                          onMouseEnter={() => setActiveSuggestionIndex(skillIndex)}
                          onClick={() => insertSkillReference(skill.id, skill.name)}
                          title={skill.description}
                          className={`flex min-h-9 w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-[11px] text-canvas-text transition-colors ${skillIndex === resolvedActiveSuggestionIndex ? 'bg-canvas-hover ring-1 ring-inset ring-indigo-400/25' : 'hover:bg-canvas-hover'}`}
                        >
                          <Icon icon={skill.sourceKind === 'agent-package' ? 'lucide:bot' : 'mdi:puzzle-outline'} width="16" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">{skill.name}</span>
                            <span className="block truncate text-[10px] text-canvas-text-muted">{skill.description}</span>
                          </span>
                        </button>
                      );
                    })}
                  </section>
                )) : (
                  <p className="px-3 py-3 text-center text-[11px] text-canvas-text-muted">
                    {skillQuery ? t('没有匹配"{query}"的 Skill', { query: skillQuery }) : t('暂无可调用 Skill')}
                  </p>
                )}
              </div>
            </motion.div>
          )}
          </AnimatePresence>

          {teamConfiguration}

          {/* 外部执行器只在对话内选择，不进入普通模型目录或节点偏好。 */}
          {executionSelection?.kind !== 'team' && <ModelSelector
            appearance="pill"
            theme={appearanceMode}
            nodeType="ai-text"
            selectedModel={codex ? codexModel && codexMenuValue(codexModel.id)
              : antigravity ? antigravityModel && antigravityMenuValue(antigravityModel.id)
                : genericExternal ? activeGenericModel && externalAgentMenuValue(genericExternal.providerId, activeGenericModel.id)
                  : selectedTextModel ?? ''}
            disabled={disabled || assistantModelDisabled || (!!codex && codexLocked) || (!!antigravity && antigravityLocked) || (!!genericExternal && activeGenericLocked)}
            onSelect={(model) => {
              if (codex) {
                lastCodex.current = codexConversationId && codexModel && codexEffort && !invalidEffort
                  ? { conversationId: codexConversationId, fingerprint: codex.executionFingerprint, effort: codexEffort }
                  : null;
              }
              if (antigravity) {
                lastAntigravity.current = codexConversationId && antigravityModel && antigravityEffort && !invalidAntigravityEffort
                  ? { conversationId: codexConversationId, fingerprint: antigravity.executionFingerprint, effort: antigravityEffort }
                  : null;
              }
              if (genericExternal && codexConversationId && activeGenericModel && activeGenericEffort && !invalidGenericEffort) {
                lastGenericExternal.current[genericExternal.providerId] = {
                  conversationId: codexConversationId,
                  fingerprint: genericExternal.executionFingerprint,
                  effort: activeGenericEffort,
                };
              }
              handleTextModelSelect(model);
            }}
            extraGroups={extraModelGroups}
            configuredGroupsOverride={assistantModelGroups}
            generalModelsOverride={assistantModelGroups ? [] : mediaModels}
            groupAvailability={modelGroupAvailability}
          />}

          {codex && <div className="flex min-w-0 items-center gap-1">
            {codexModel && codexEfforts.length > 0 && <Select size="sm" className="min-w-0 flex-[0_1_8rem]"
              aria-label={t('思考强度')} placeholder={t('思考强度')} disabled={codexLocked}
              title={codexEffort && !invalidEffort ? t('思考强度 · {effort}', { effort: codexEffortLabel(codexEffort, t) }) : t('思考强度')}
              value={invalidEffort ? '' : codexEffort ?? ''}
              options={codexEfforts.map((value) => ({
                value, label: codexLabel(codexEffortLabel(value, t), value === codexModel.defaultReasoningEffort),
              }))}
              onChange={(effort) => {
                if (!codexLocked && codexEfforts.includes(effort)) onCodexChange?.({ ...codex, effort });
              }} />}
            <button type="button" className="ui-ai-input__icon-btn shrink-0" onClick={() => onRefreshCodex?.(true)}
              aria-label={t('刷新 Codex 模型')} title={t('刷新 Codex 模型')} disabled={codexLocked} aria-busy={codexRefreshing}>
              <Icon icon={codexRefreshing ? 'mdi:loading' : 'mdi:refresh'} width="14"
                className={codexRefreshing ? 'animate-spin motion-reduce:animate-none' : undefined} />
            </button>
          </div>}

          {antigravity && <div className="flex min-w-0 items-center gap-1">
            {antigravityModel && antigravityEfforts.length > 0 && <Select size="sm" className="min-w-0 flex-[0_1_8rem]"
              aria-label={t('思考强度')} placeholder={t('思考强度')} disabled={antigravityLocked}
              title={antigravityEffort && !invalidAntigravityEffort ? t('思考强度 · {effort}', { effort: externalEffortLabel(antigravityEffort, t) }) : t('思考强度')}
              value={invalidAntigravityEffort ? '' : antigravityEffort ?? ''}
              options={antigravityEfforts.map((value) => ({
                value, label: codexLabel(externalEffortLabel(value, t), value === antigravityModel.defaultReasoningEffort),
              }))}
              onChange={(effort) => {
                if (!antigravityLocked && antigravityEfforts.includes(effort)) onCodexChange?.({ ...antigravity, effort });
              }} />}
            <button type="button" className="ui-ai-input__icon-btn shrink-0" onClick={() => onRefreshAntigravity?.(true)}
              aria-label={t('刷新 Antigravity 模型')} title={t('刷新 Antigravity 模型')} disabled={antigravityLocked} aria-busy={antigravityRefreshing}>
              <Icon icon={antigravityRefreshing ? 'mdi:loading' : 'mdi:refresh'} width="14"
                className={antigravityRefreshing ? 'animate-spin motion-reduce:animate-none' : undefined} />
            </button>
          </div>}

          {genericExternal && activeGenericMeta && <div className="flex min-w-0 items-center gap-1">
            {activeGenericModel && activeGenericEfforts.length > 0 && <Select size="sm" className="min-w-0 flex-[0_1_8rem]"
              aria-label={t('思考强度')} placeholder={t('思考强度')} disabled={activeGenericLocked}
              title={activeGenericEffort && !invalidGenericEffort ? t('思考强度 · {effort}', { effort: externalEffortLabel(activeGenericEffort, t) }) : t('思考强度')}
              value={invalidGenericEffort ? '' : activeGenericEffort ?? ''}
              options={activeGenericEfforts.map((value) => ({
                value, label: codexLabel(externalEffortLabel(value, t), value === activeGenericModel.defaultReasoningEffort),
              }))}
              onChange={(effort) => {
                if (!activeGenericLocked && activeGenericEfforts.includes(effort)) {
                  onCodexChange?.({ ...genericExternal, effort });
                }
              }} />}
            <button type="button" className="ui-ai-input__icon-btn shrink-0"
              onClick={() => onRefreshExternalAgent?.(genericExternal.providerId, true)}
              aria-label={t('刷新 {name} 模型', { name: activeGenericMeta.shortName })}
              title={t('刷新 {name} 模型', { name: activeGenericMeta.shortName })}
              disabled={activeGenericLocked} aria-busy={activeGenericRefreshing}>
              <Icon icon={activeGenericRefreshing ? 'mdi:loading' : 'mdi:refresh'} width="14"
                className={activeGenericRefreshing ? 'animate-spin motion-reduce:animate-none' : undefined} />
            </button>
          </div>}

          <div className="ui-ai-input__tools">
            {!externalChat && <div className="ui-ai-input__actions">
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  setReferenceQuery('');
                  setPickerTab(null);
                  setMediaKind('all');
                  setSkillMenuOpen(false);
                  setActiveSuggestionIndex(0);
                  setModelMenuOpen((open) => !open);
                  inputRef.current?.focus();
                }}
                aria-label={t('引用画布节点或媒体模型')}
                title={t('引用画布节点或媒体模型')}
                className={`ui-ai-input__icon-btn${modelMenuVisible ? ' is-active' : ''}`}
              >
                <Icon icon="mdi:at" width="14" />
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  setSkillQuery('');
                  setModelMenuOpen(false);
                  setActiveSuggestionIndex(0);
                  setSkillMenuOpen((open) => !open);
                  inputRef.current?.focus();
                }}
                aria-label={t('调用 Skill')}
                title={t('调用 Skill')}
                className={`ui-ai-input__icon-btn${skillMenuVisible ? ' is-active' : ''}`}
              >
                <Icon icon="mdi:slash-forward" width="14" />
              </button>
              {onAuthorizeLocalFiles && (
                <button
                  type="button"
                  onClick={onAuthorizeLocalFiles}
                  disabled={disabled}
                  aria-label={t('添加图片或文本附件')}
                  title={t('添加参考图（PNG/JPEG/WebP，单图最多 8 MB、每条消息最多 6 张），或授权读取文本文件')}
                  className="ui-ai-input__icon-btn"
                >
                  <Icon icon="mdi:paperclip" width="14" />
                </button>
              )}
            </div>}
            {!externalChat && <div className="flex h-7 w-7 items-center justify-center">
              <ContextUsageIndicator usage={contextUsage ?? null} />
            </div>}

            {!externalChat && hasActiveTask && onInterject && (inputValue.trim() || images.length > 0) && !disabled && (
              <button
                type="button"
                onClick={onInterject}
                aria-label={t('调整当前任务')}
                title={t('在下一个安全步骤调整当前任务')}
                className="ui-ai-input__icon-btn"
              >
                <Icon icon="mdi:source-branch-sync" width="16" height="16" />
              </button>
            )}

            <div className="inline-flex shrink-0" onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (disabled) return;
              setModelMenuOpen(false);
              setSkillMenuOpen(false);
              setShortcutMenuAnchor(event.currentTarget);
            }}>
              {performanceMode || motionLevel !== 'full' ? sendButton : (
                <LazyLoadBoundary label={t('助手发送按钮特效')} errorFallback={sendButton}>
                  <Suspense fallback={sendButton}>
                    <MetalFx className="ui-ai-input__send-metal" variant="circle"
                      preset={appearanceMode === 'light' ? 'silver' : 'chromatic'} theme={appearanceMode}
                      strength={appearanceMode === 'light' ? 0.65 : 0.81} paused={sendDisabled}
                      normalizeHostStyles={false} innerShadow>
                      {sendButton}
                    </MetalFx>
                  </Suspense>
                </LazyLoadBoundary>
              )}
            </div>
          </div>
        </div>
      </div>

      {!disabled && shortcutMenuAnchor && <SendShortcutMenu anchor={shortcutMenuAnchor} value={submitShortcut}
        onChange={(shortcut) => onSubmitShortcutChange?.(shortcut)} onClose={closeShortcutMenu}
        disabled={disabled || shortcutSettingsDisabled || !onSubmitShortcutChange} />}
    </div>
  );
}
