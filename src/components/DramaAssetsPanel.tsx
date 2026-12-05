/**
 * DramaAssetsPanel — 项目级短剧资产库（人物 / 场景 / 道具）
 * 资产管理：本地上传 / 查看 / 编辑 / 删除 / 绑图 / 资产包导入导出。
 * 生图在画布图像节点完成：@ 资产（无图=简介，有图=参考图）+ slash 人设参考等。
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '@iconify/react';
import { Download } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { t as translate, useT } from '../i18n';
import { useAppStore } from '../store/useAppStore';
import type { DramaAsset, DramaAssetCategory, DramaAssetKind, DramaAssetWriteOptions, DramaCharacter } from '../types/dramaAssets';
import { DRAMA_ASSET_CATEGORY_LABEL, MAX_DRAMA_REFERENCE_IMAGES, normalizeDramaVisualAsset } from '../types/dramaAssets';
import { findDramaAssetByKind, formatDramaAssetTextBrief } from '../services/dramaAssetPrompt';
import { confirmAction } from '../services/confirmDialog';
import Select from './shared/Select';
import { uploadSourceFileToProject, isTauriEnv } from '../services/fileService';
import { generateId, seriesOwnerId } from '../store/store.utils';
import { normalizeAssetKey } from '../services/dramaAssetExtract';
import { generateCharacterVoicePrompt } from '../services/characterVoicePrompt';
import { exportProjectDramaAssets, importProjectDramaAssets } from '../services/dramaAssetTransferService';
import type { DramaAssetIdentity } from '../services/dramaAssetTransferFormat';
import { dramaAssetIdentityKey, getDramaAssetCategory, matchesDramaAssetCategory } from '../services/dramaAssetSearch';
import { copyDramaAssetSelection } from '../services/dramaAssetBatchCopy';
import { useDramaAssetList } from './assets/useDramaAssetList';
import { useDramaAssetImportDialog } from './assets/useDramaAssetImportDialog';
import { DramaAssetCard } from './assets/DramaAssetCard';
import { assetEditFields, type DramaAssetEditFields } from './assets/dramaAssetEditFields';
import DramaAssetListControls from './assets/DramaAssetListControls';

const AssetUsageDialog = lazy(() => import('./assets/AssetUsageDialog'));
const DramaVisualReferencesDialog = lazy(() => import('./assets/DramaVisualReferencesDialog'));

const KIND_TABS: Array<{ key: DramaAssetCategory | 'all'; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'character', label: '人物' },
  { key: 'scene', label: '场景' },
  { key: 'prop', label: '道具' },
  { key: 'weapon', label: '武器' },
];

function resolveThumb(
  asset: DramaAsset,
  nodes: Array<{ id: string; data: Record<string, unknown> }>,
): string | undefined {
  if (asset.imageNodeId) {
    const n = nodes.find((x) => x.id === asset.imageNodeId);
    const url =
      (n?.data?.imageUrl as string | undefined)
      || (n?.data?.thumbnailUrl as string | undefined);
    if (url) return url;
  }
  return asset.imageUrl;
}

export default function DramaAssetsPanel({ compact = false }: { compact?: boolean }) {
  const t = useT();
  const {
    dramaAssets,
    nodes,
    deleteDramaAsset,
    updateDramaAssetFields,
    clearDramaAssetsByKind,
    bindDramaAssetImage,
    setCharacterLibraryOpen,
    showToast,
  } = useAppStore(
    useShallow((s) => ({
      dramaAssets: s.dramaAssets,
      nodes: s.nodes,
      deleteDramaAsset: s.deleteDramaAsset,
      updateDramaAssetFields: s.updateDramaAssetFields,
      clearDramaAssetsByKind: s.clearDramaAssetsByKind,
      bindDramaAssetImage: s.bindDramaAssetImage,
      setCharacterLibraryOpen: s.setCharacterLibraryOpen,
      showToast: s.showToast,
    })),
  );

  const [tab, setTab] = useState<DramaAssetCategory | 'all'>('all');
  const [search, setSearch] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [uploadKind, setUploadKind] = useState<DramaAssetCategory>('character');
  const [creatingAsset, setCreatingAsset] = useState<DramaAsset | null>(null);
  const [operationKind, setOperationKind] = useState<'upload' | 'import' | 'export' | 'copy' | 'save' | null>(null);
  const [lastImported, setLastImported] = useState<DramaAssetIdentity[]>([]);
  const [onlyImported, setOnlyImported] = useState(false);
  const [usage, setUsage] = useState<{ asset: DramaAsset; deleting: boolean } | null>(null);
  const [clearAssets, setClearAssets] = useState<DramaAsset[] | null>(null);
  const [galleryAsset, setGalleryAsset] = useState<DramaAsset | null>(null);
  const { chooseAssets, dialog: importDialog } = useDramaAssetImportDialog();
  const projectId = useAppStore((state) => state.currentProjectId);
  const [previousProjectId, setPreviousProjectId] = useState(projectId);
  if (previousProjectId !== projectId) {
    setPreviousProjectId(projectId); setLastImported([]); setOnlyImported(false); setUsage(null); setClearAssets(null); setGalleryAsset(null); setEditingId(null); setCreatingAsset(null);
  }
  const usageTarget = useMemo(() => usage && projectId ? { kind: 'creative' as const, scope: 'project' as const,
    assetKind: usage.asset.kind, assetId: usage.asset.id, name: usage.asset.name,
    ownerId: seriesOwnerId(useAppStore.getState().projects, projectId) } : null, [usage, projectId]);
  const clearTargets = useMemo(() => clearAssets && projectId ? clearAssets.map((asset) => ({
    kind: 'creative' as const, scope: 'project' as const, assetKind: asset.kind, assetId: asset.id, name: asset.name,
    ownerId: seriesOwnerId(useAppStore.getState().projects, projectId),
  })) : null, [clearAssets, projectId]);
  const [operationProgress, setOperationProgress] = useState('');
  const [cancelRequested, setCancelRequested] = useState(false);
  const [savingAssets, setSavingAssets] = useState(false);
  const operationRef = useRef<{
    controller: AbortController; projectId?: string; ownerId?: string; saving: boolean;
  } | null>(null);
  const mounted = useRef(true);
  const busy = operationKind !== null;
  const uploading = operationKind === 'upload';
  const unbindPending = useRef(false);

  useEffect(() => {
    mounted.current = true;
    const unsubscribe = useAppStore.subscribe((state) => {
      const operation = operationRef.current;
      if (operation && (!state.assetsPanelOpen || !state.dramaAssetsPanelOpen
        || (operation.projectId && (state.currentProjectId !== operation.projectId
          || seriesOwnerId(state.projects, operation.projectId) !== operation.ownerId)))) {
        operation.controller.abort();
      }
    });
    return () => {
      mounted.current = false;
      operationRef.current?.controller.abort();
      unsubscribe();
    };
  }, []);

  const runOperation = async (
    kind: 'upload' | 'import' | 'export' | 'copy' | 'save',
    task: (projectId: string, ownerId: string, options: DramaAssetWriteOptions & { signal: AbortSignal; onProgress: (text: string) => void }) => Promise<void>,
  ) => {
    const initial = useAppStore.getState();
    if (operationRef.current || !initial.assetsPanelOpen || !initial.dramaAssetsPanelOpen) return;
    const operation = { controller: new AbortController(), projectId: initial.currentProjectId ?? undefined,
      ownerId: initial.currentProjectId ? seriesOwnerId(initial.projects, initial.currentProjectId) : undefined, saving: false };
    operationRef.current = operation;
    setOperationKind(kind);
    setCancelRequested(false);
    setSavingAssets(false);
    setOperationProgress(t(kind === 'upload' ? '正在上传素材' : kind === 'import' ? '正在导入创作资产' : kind === 'copy' ? '正在复制资产' : kind === 'save' ? '正在保存资产' : '正在导出创作资产'));
    const assertCurrent = () => {
      const current = useAppStore.getState();
      if (operationRef.current !== operation || operation.controller.signal.aborted || !mounted.current || !current.assetsPanelOpen || !current.dramaAssetsPanelOpen
        || (operation.projectId && (current.currentProjectId !== operation.projectId
          || seriesOwnerId(current.projects, operation.projectId) !== operation.ownerId))) {
        operation.controller.abort();
        throw new Error(t('资产操作已取消'));
      }
    };
    try {
      assertCurrent();
      const projectId = initial.currentProjectId || await initial.saveCurrentProjectSilent();
      assertCurrent();
      if (!projectId || useAppStore.getState().currentProjectId !== projectId) throw new Error(t('请先保存项目，再管理创作资产'));
      operation.projectId = projectId;
      const ownerId = seriesOwnerId(useAppStore.getState().projects, projectId);
      operation.ownerId = ownerId;
      assertCurrent();
      await task(projectId, ownerId, {
        signal: operation.controller.signal, assertCurrent,
        onProgress: (text) => {
          operation.saving = text === translate('正在保存资产');
          if (mounted.current && !operation.controller.signal.aborted) {
            setSavingAssets(operation.saving);
            setOperationProgress(text);
          }
        },
      });
    } catch (error) {
      if (!operation.controller.signal.aborted || operation.saving) {
        showToast(error instanceof Error ? error.message : t('资产操作失败，请重试'), 'error');
      }
    } finally {
      if (operationRef.current === operation) {
        operationRef.current = null;
        if (mounted.current) {
          setOperationKind(null);
          setOperationProgress('');
          setCancelRequested(false);
          setSavingAssets(false);
        }
      }
    }
  };

  const handleTransfer = (kind: 'import' | 'export', selectedAsset?: DramaAsset, subset?: readonly DramaAsset[]) => runOperation(kind, async (projectId, ownerId, options) => {
    const current = useAppStore.getState();
    const assets = [...current.dramaAssets.characters, ...current.dramaAssets.scenes, ...current.dramaAssets.props];
    const selected = selectedAsset ? assets.find((asset) => asset.kind === selectedAsset.kind && asset.id === selectedAsset.id) : undefined;
    if (selectedAsset && !selected) throw new Error(t('资产已删除，请重新选择'));
    const selectedKeys = subset ? new Set(subset.map(dramaAssetIdentityKey)) : null;
    const exportAssets = selected ? [selected] : selectedKeys ? assets.filter((asset) => selectedKeys.has(dramaAssetIdentityKey(asset))) : assets;
    if (selectedKeys && exportAssets.length !== selectedKeys.size) throw new Error(t('资产已删除，请重新选择'));
    const result = kind === 'export' ? await exportProjectDramaAssets({
      projectId, ownerId, projectName: current.projects.find((project) => project.id === ownerId)?.name || t('创作资产'),
      ...(selected ? { assetName: selected.name } : {}),
      assets: exportAssets, allAssets: assets, nodes: current.nodes,
    }, options) : await importProjectDramaAssets({ projectId, ownerId, existingAssets: assets, commit: async (assets) => {
      options.assertCurrent?.();
      await useAppStore.getState().importDramaAssets(assets, options);
    } }, { ...options, chooseAssets });
    if (!result || options.signal?.aborted) return;
    options.assertCurrent?.();
    if (kind === 'import') { setLastImported(result.assets); setOnlyImported(false); }
    showToast(t(kind === 'export' ? translate('已导出 {count} 项创作资产，包含 {mediaCount} 份媒体') : translate('已导入 {count} 项创作资产，包含 {mediaCount} 份媒体'), {
      count: result.assetCount, mediaCount: result.mediaCount,
    }), 'success');
  });

  const copyToGlobal = (assets: readonly DramaAsset[]) => runOperation('copy', async (_projectId, _ownerId, options) => {
    const count = await copyDramaAssetSelection('project', assets, options);
    options.assertCurrent?.();
    showToast(t('已复制 {count} 项资产', { count }), 'success');
  });

  const handleUnbindImage = async (asset: DramaAsset) => {
    if (unbindPending.current) return;
    const initial = useAppStore.getState();
    const target = findDramaAssetByKind(initial.dramaAssets, asset.kind, asset.id);
    if (!target) return;
    unbindPending.current = true;
    try {
      const message = asset.kind === 'character'
        ? translate('确定解绑「{name}」的全部参考图并清除头像设置？声音、动作、画布节点和原图片文件会保留。', { name: target.name })
        : translate('确定解绑「{name}」的图片？画布节点和原图片文件会保留。', { name: target.name });
      if (!await confirmAction(message, { title: translate('解绑图片'), okLabel: translate('确认解绑'), cancelLabel: translate('取消') })) return;
      const latest = useAppStore.getState();
      if (latest.currentProjectId !== initial.currentProjectId
        || !latest.assetsPanelOpen || !latest.dramaAssetsPanelOpen
        || findDramaAssetByKind(latest.dramaAssets, asset.kind, asset.id) !== target) {
        showToast('项目、资产或页面已变化，请重新确认解绑', 'info');
        return;
      }
      latest.unbindDramaAssetImage(asset.kind, asset.id);
      showToast('已解绑');
    } catch {
      showToast('解绑失败，请重试', 'error');
    } finally {
      unbindPending.current = false;
    }
  };

  const handleUpload = (category: DramaAssetCategory, assetId?: string) => runOperation('upload', async (projectId, ownerId, options) => {
      const kind: DramaAssetKind = category === 'weapon' ? 'prop' : category;
      const before = findDramaAssetByKind(useAppStore.getState().dramaAssets, kind, assetId ?? '');
      if (before && before.kind !== 'character' && (normalizeDramaVisualAsset(before).referenceImages?.length ?? 0) >= MAX_DRAMA_REFERENCE_IMAGES) {
        throw new Error(t('每个场景或道具最多保存 {count} 张参考图', { count: MAX_DRAMA_REFERENCE_IMAGES }));
      }
      const uploaded = await uploadSourceFileToProject('.png,.jpg,.jpeg,.webp,.gif,.bmp', ownerId, 'Library');
      options.assertCurrent?.();
      if (!uploaded) return;
      const latest = useAppStore.getState();
      const library = latest.dramaAssets;
      const existing = [...library.characters, ...library.scenes, ...library.props]
        .find((asset) => asset.kind === kind && asset.id === assetId);
      if (assetId && !existing) {
        showToast('资产已删除，上传素材未绑定', 'info');
        return;
      }
      const now = Date.now();
      const base = existing ?? {
        id: `${kind}-${generateId()}`,
        name: uploaded.fileName.replace(/\.[^.]+$/, '') || uploaded.fileName,
        key: normalizeAssetKey(uploaded.fileName.replace(/\.[^.]+$/, '') || uploaded.fileName),
        summary: '', visualNotes: '', importance: 'supporting' as const,
        confirmed: true, createdAt: now, updatedAt: now, source: 'manual' as const,
      };
      const asset = { ...base, kind, ...(kind === 'prop' && !existing ? { propType: category === 'weapon' ? 'weapon' as const : undefined } : {}), imageNodeId: undefined, imageUrl: uploaded.dataUrl, filePath: uploaded.filePath,
        assetId: undefined, relativePath: undefined, imageAssetId: undefined, imageRelativePath: undefined, updatedAt: now };
      if (kind === 'character') {
        const referenceId = `reference-${generateId()}`;
        const character = existing?.kind === 'character' ? existing : undefined;
        const nextCharacter: DramaCharacter = {
          ...asset, kind: 'character', identity: character?.identity ?? '',
          referenceImages: [...(character?.referenceImages ?? []), {
            id: referenceId, kind: 'primary', imageUrl: uploaded.dataUrl, prompt: '',
            relativePath: uploaded.filePath?.split(/[\\/]/).slice(-2).join('/'),
            createdAt: now, updatedAt: now,
          }],
          primaryReferenceImageId: referenceId,
          avatarReferenceImageId: undefined, avatarCrop: undefined,
        };
        const voice = character ? undefined : await generateCharacterVoicePrompt(nextCharacter, projectId, options.signal);
        options.assertCurrent?.();
        if (voice?.status === 'generated') nextCharacter.voiceNotes = voice.text;
        const saved = await latest.saveCharacterCard('project', nextCharacter, character ? options : { ...options, awaitProjectSave: true });
        options.assertCurrent?.();
        if (!saved) throw new Error(translate('角色素材保存失败'));
        if (voice?.status === 'unavailable' || voice?.status === 'failed') {
          showToast(t('音色提示词未生成，可稍后补填'), 'info');
          return;
        }
      } else {
        const referenceId = `reference-${generateId()}`;
        const visual = existing && existing.kind !== 'character' ? normalizeDramaVisualAsset(existing) : undefined;
        if ((visual?.referenceImages?.length ?? 0) >= MAX_DRAMA_REFERENCE_IMAGES) throw new Error(t('每个场景或道具最多保存 {count} 张参考图', { count: MAX_DRAMA_REFERENCE_IMAGES }));
        const saved = await latest.saveDramaVisualAsset('project', {
          ...asset, kind, referenceImages: [...(visual?.referenceImages ?? []), {
            id: referenceId, label: uploaded.fileName.replace(/\.[^.]+$/, ''), prompt: '',
            imageUrl: uploaded.dataUrl, filePath: uploaded.filePath, createdAt: now, updatedAt: now,
          }], primaryReferenceImageId: referenceId,
        }, options);
        if (!saved) throw new Error(t('参考图保存失败，素材文件已保留，请重试'));
      }
      showToast(isTauriEnv() ? translate('素材已保存到 Library') : translate('素材已添加；浏览器模式不支持本地目录保存'));
  });

  const imageNodes = useMemo(
    () =>
      nodes
        .filter((n) => {
          const t = n.data?.type as string;
          return (
            t === 'ai-image'
            || t === 'source-image'
            || t === 'ai-panorama'
            || t === 'ai-storyboard'
          );
        })
        .map((n) => ({
          id: n.id,
          label: `${(n.data?.label as string) || '图像'} #${n.data?.displayId ?? ''}`,
        })),
    [nodes],
  );

  const totals = useMemo(
    () => ({
      character: dramaAssets.characters.length,
      scene: dramaAssets.scenes.length,
      prop: dramaAssets.props.filter((asset) => matchesDramaAssetCategory(asset, 'prop')).length,
      weapon: dramaAssets.props.filter((asset) => matchesDramaAssetCategory(asset, 'weapon')).length,
      all:
        dramaAssets.characters.length +
        dramaAssets.scenes.length +
        dramaAssets.props.length,
    }),
    [dramaAssets],
  );

  const sourceItems = useMemo(() => {
    let list: DramaAsset[] = [];
    if (tab === 'all' || tab === 'character') list = list.concat(dramaAssets.characters);
    if (tab === 'all' || tab === 'scene') list = list.concat(dramaAssets.scenes);
    if (tab === 'all') list = list.concat(dramaAssets.props);
    else if (tab === 'prop' || tab === 'weapon') list = list.concat(dramaAssets.props.filter((asset) => matchesDramaAssetCategory(asset, tab)));

    if (onlyImported) {
      const keys = new Set(lastImported.map(dramaAssetIdentityKey));
      list = list.filter((asset) => keys.has(dramaAssetIdentityKey(asset)));
    }
    return list;
  }, [dramaAssets, tab, onlyImported, lastImported]);
  const list = useDramaAssetList(sourceItems, search, `${projectId}:${tab}:${onlyImported}`);
  const selecting = !compact && list.selecting;
  const draftAsset = compact ? null : creatingAsset;
  const { items } = list;

  const lastExtractLabel = useMemo(() => {
    const le = dramaAssets.lastExtract;
    if (!le) return null;
    const kinds = le.kinds.map((k) => t(DRAMA_ASSET_CATEGORY_LABEL[k])).join('、');
    const extractedAt = new Date(le.at);
    const time = `${extractedAt.getMonth() + 1}/${extractedAt.getDate()} ${String(extractedAt.getHours()).padStart(2, '0')}:${String(extractedAt.getMinutes()).padStart(2, '0')}`;
    return t('最近提取：{kinds} · {time}', { kinds, time });
  }, [dramaAssets.lastExtract, t]);

  const handleClearTab = useCallback(() => {
    if (tab === 'all') return;
    const library = useAppStore.getState().dramaAssets;
    setClearAssets([...library.characters, ...library.scenes, ...library.props].filter((asset) => matchesDramaAssetCategory(asset, tab)));
  }, [tab]);

  const beginCreate = () => {
    const category = tab === 'all' ? uploadKind : tab;
    if (category === 'character') { setCharacterLibraryOpen(true, { scope: 'project', origin: 'assets' }); return; }
    const kind = category === 'weapon' ? 'prop' : category;
    const now = Date.now();
    const base = { id: `${kind}-${generateId()}`, name: '', key: '', summary: '', visualNotes: '',
      importance: 'supporting' as const, confirmed: true, source: 'manual' as const, createdAt: now, updatedAt: now };
    setCreatingAsset(kind === 'scene' ? { ...base, kind } : { ...base, kind, propType: category === 'weapon' ? 'weapon' : undefined });
  };

  const copyBrief = useCallback(
    async (asset: DramaAsset) => {
      const text = formatDramaAssetTextBrief(asset);
      try {
        await navigator.clipboard.writeText(text);
        showToast('简介已复制');
      } catch {
        showToast('复制失败', 'error');
      }
    },
    [showToast],
  );

  return (
    <div className={`flex min-h-0 flex-1 flex-col${compact ? ' drama-assets--compact' : ''}`}>
      <div className="drama-assets-toolbar flex flex-wrap items-center gap-2 px-3 pt-3 pb-2 shrink-0">
        <label className="drama-assets-search ui-input-group w-48 max-w-full shrink-0">
          <span className="sr-only">{t('搜索创作资产')}</span>
          <Icon
            icon="mdi:magnify"
            width="14"
            height="14"
            aria-hidden="true"
            className="pointer-events-none ml-2 shrink-0 self-center text-canvas-text-muted"
          />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('搜索名称、简介、别名…')}
            className="ui-input ui-input--sm select-text"
          />
        </label>
              {KIND_TABS.map(({ key, label }) => {
                const count = key === 'all' ? totals.all : totals[key];
                return (
                  <button
                    key={key}
                    type="button"
                    className={`ui-btn ui-btn--ghost ui-btn--sm shrink-0${tab === key ? ' is-active' : ''}`}
                    aria-pressed={tab === key}
                    disabled={busy || draftAsset !== null}
                    onClick={() => setTab(key)}
                  >
                    {t(label)}
                    {count > 0 ? ` ${count}` : ''}
                  </button>
                );
              })}
              {lastExtractLabel ? (
                <span className="ml-1 hidden min-w-0 truncate text-[10px] text-canvas-text-muted/70 md:block">
                  {lastExtractLabel}
                </span>
              ) : null}
              {!compact && (tab === 'all' || tab === 'character') ? (
                <button
                  type="button"
                  className="ui-btn ui-btn--ghost ui-btn--sm ml-auto shrink-0"
                  disabled={busy}
                  onClick={() => setCharacterLibraryOpen(true, { scope: 'project', origin: 'assets' })}
                >
                  {t('打开角色库')}
                </button>
              ) : null}
        {!compact && (
          <>
            <div className={`flex items-center gap-2 shrink-0 ${tab === 'all' || tab === 'character' ? '' : 'ml-auto'}`}>
              {tab === 'all' && (
                <Select aria-label={t('上传资产类型')} className="w-auto" size="sm" value={uploadKind} disabled={busy || creatingAsset !== null} fixedMenu
                  onChange={(selectedOptionValue) => setUploadKind(selectedOptionValue as DramaAssetCategory)}>
                  {KIND_TABS.filter((item) => item.key !== 'all').map((item) => (
                    <option key={item.key} value={item.key}>{t(item.label)}</option>
                  ))}
                </Select>
              )}
              <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" disabled={busy || creatingAsset !== null}
                onClick={() => void handleUpload(tab === 'all' ? uploadKind : tab)}>
                <Icon icon="lucide:upload" width={14} aria-hidden="true" />
                {uploading ? t('上传中…') : t('上传{kind}图片', { kind: t(DRAMA_ASSET_CATEGORY_LABEL[tab === 'all' ? uploadKind : tab]) })}
              </button>
              <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" disabled={busy || creatingAsset !== null} onClick={beginCreate}>
                <Icon icon="lucide:plus" width={14} aria-hidden="true" />{t('新增{kind}', { kind: t(DRAMA_ASSET_CATEGORY_LABEL[tab === 'all' ? uploadKind : tab]) })}
              </button>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={busy || !isTauriEnv()}
                aria-label={t('导入创作资产')} title={t('导入 .aicassets 创作资产包，追加到当前项目')}
                onClick={() => void handleTransfer('import')}>
                <Icon icon="lucide:import" width={14} aria-hidden="true" />{t('导入')}
              </button>
              <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={busy || !totals.all || !isTauriEnv()}
                aria-label={t('导出创作资产')} title={t('导出当前项目的全部创作资产及媒体，不受分类或搜索影响')}
                onClick={() => void handleTransfer('export')}>
                <Download size={14} aria-hidden="true" />{t('导出')}
              </button>
            </div>
          </>
        )}
      </div>

      <DramaAssetListControls sortBy={list.sortBy} sortOrder={list.sortOrder} onSort={list.changeSort}
        selecting={selecting} onSelecting={compact ? undefined : list.toggleSelecting} selectedCount={list.selected.length} visibleCount={items.length}
        onSelectAll={list.selectAll} onExport={() => void handleTransfer('export', undefined, list.selected)}
        onCopy={() => void copyToGlobal(list.selected)} copyLabel={t('复制到全局')} busy={busy} canExport={isTauriEnv()} />
      {lastImported.length > 0 && <div className="flex flex-wrap items-center gap-2 px-3 pb-2 text-xs text-canvas-text-secondary">
        <span>{t('本次导入 {count} 项资产', { count: lastImported.length })}</span>
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={busy} onClick={() => {
          setSearch(''); setTab('all'); setOnlyImported((value) => !value); list.clearSelection();
        }}>{t(onlyImported ? '显示全部资产' : '查看本次导入')}</button>
      </div>}

      {busy && <div role="status" aria-live="polite" className="flex items-center gap-2 px-3 pb-2 text-xs text-canvas-text-secondary">
        <Icon icon="lucide:loader-circle" width={14} className="shrink-0 animate-spin" aria-hidden="true" />
        <span className="min-w-0 flex-1">{operationProgress}</span>
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" aria-label={t('取消资产操作')}
          disabled={cancelRequested || savingAssets}
          title={t('取消会阻止后续操作，当前文件操作结束后退出')}
          onClick={() => {
            const operation = operationRef.current;
            if (!operation || operation.saving) return;
            operation.controller.abort();
            setCancelRequested(true);
            setOperationProgress(t('已请求取消，等待当前文件操作结束…'));
          }}>{t(cancelRequested ? '取消中…' : '取消')}</button>
      </div>}

      {!compact && tab !== 'all' && totals[tab] > 0 ? (
        <div className="flex justify-end px-3 pb-1 shrink-0">
                <button
                  type="button"
                  className="text-[11px] text-canvas-text-muted hover:text-red-400 transition-colors"
                  disabled={operationKind === 'import'}
                  onClick={handleClearTab}
                >
                  {t('清空本类')}
                </button>
        </div>
      ) : null}

      <div className={`flex-1 overflow-y-auto px-3 pb-4${items.length > 0 || draftAsset ? ' drama-assets-grid' : ''}`}
        inert={operationKind === 'import' || undefined} aria-busy={operationKind === 'import' || undefined}>
              {draftAsset && <DramaAssetCard key={draftAsset.id} asset={draftAsset} creating editing imageNodes={[]}
                uploading={busy} onToggleEdit={() => { if (!busy) setCreatingAsset(null); }} onDelete={() => setCreatingAsset(null)}
                onBindImage={() => {}} onCopyBrief={() => {}} onUploadImage={() => {}}
                onSaveFields={(patch) => { void runOperation('save', async (_projectId, _ownerId, options) => {
                  if (draftAsset.kind === 'character') return;
                  options.onProgress(t('正在保存资产'));
                  const saved = await useAppStore.getState().saveDramaVisualAsset('project', {
                    ...draftAsset, ...patch, storyRole: patch.storyRole || undefined, key: normalizeAssetKey(patch.name), updatedAt: Date.now(),
                  }, options);
                  options.assertCurrent?.();
                  if (!saved) throw new Error(t('保存失败，修改仍保留，请重试'));
                  setCreatingAsset(null); showToast(t('已保存'));
                }); }} />}
              {items.length === 0 && !draftAsset ? (
                <div className="flex flex-col items-center justify-center py-10 text-canvas-text-muted">
                  <svg
                    width="40"
                    height="40"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    className="mb-3 opacity-40"
                  >
                    <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
                    <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
                  </svg>
                  <p className="text-[13px] mb-1">
                    {t(search ? '无匹配资产' : '暂无短剧资产')}
                  </p>
                  {!compact && <div className="text-[11px] text-center max-w-[340px] leading-relaxed opacity-90 space-y-1.5">
                    <p className="font-medium text-canvas-text-secondary">{t('可本地上传图片，也可管理简介与绑图')}</p>
                    <p>{t('1. 文本节点')} <code className="px-1 rounded bg-canvas-hover">/</code> {t('→ 提取人物/场景/道具')}</p>
                    <p>{t('2. 图像节点提示词中')} <code className="px-1 rounded bg-canvas-hover">@</code> {t('选资产（无图=简介）')}</p>
                    <p>{t('3. 再')} <code className="px-1 rounded bg-canvas-hover">/</code> {t('使用人设参考等生成资产图')}</p>
                    <p>{t('4. 生成后可在此「绑图」，之后 @ 即为参考图')}</p>
                  </div>}
                </div>
              ) : (
                items.map((asset) => (
                  <DramaAssetCard
                    key={`${asset.kind}:${asset.id}`}
                    asset={asset}
                    thumb={resolveThumb(asset, nodes as Array<{ id: string; data: Record<string, unknown> }>)}
                    imageNodes={imageNodes}
                    browseOnly={compact}
                    projectReferenceNodes={compact ? nodes : undefined}
                    editing={!compact && editingId === dramaAssetIdentityKey(asset)}
                    selecting={selecting} selected={selecting && list.selectedKeys.has(dramaAssetIdentityKey(asset))}
                    onToggleSelect={() => list.toggle(asset)}
                    onOpen={selecting ? () => list.toggle(asset) : asset.kind === 'character' ? () => setCharacterLibraryOpen(true, { scope: 'project', characterId: asset.id, origin: 'assets' }) : undefined}
                    onViewUsage={() => setUsage({ asset, deleting: false })}
                    onManageImages={asset.kind !== 'character' ? () => setGalleryAsset(asset) : undefined}
                    onToggleEdit={() =>
                      setEditingId((cur) => (cur === dramaAssetIdentityKey(asset) ? null : dramaAssetIdentityKey(asset)))
                    }
                    onDelete={() => setUsage({ asset, deleting: true })}
                    onSaveFields={(patch, displayed) => {
                      const state = useAppStore.getState();
                      const live = state.currentProjectId === projectId && state.projectLoadStatus === 'ready'
                        ? findDramaAssetByKind(state.dramaAssets, asset.kind, asset.id) : undefined;
                      if (!live) { showToast(t('资产已变化，请重新选择'), 'error'); return; }
                      const current = assetEditFields(live);
                      const fields = ['name', 'summary', 'visualNotes', 'storyRole', 'propType'] as const;
                      if (fields.some((key) => patch[key] !== displayed[key]
                        && current[key] !== displayed[key] && current[key] !== patch[key])) {
                        // 同一字段并发变更时保留输入，避免整卡保存覆盖刚同步的内容。
                        showToast(t('资产已变化，请重新选择'), 'error');
                        return;
                      }
                      const choose = <K extends keyof DramaAssetEditFields,>(key: K) =>
                        patch[key] === displayed[key] ? current[key] : patch[key];
                      const saved = updateDramaAssetFields(live.kind, live.id, {
                        name: choose('name'),
                        summary: choose('summary'),
                        visualNotes: choose('visualNotes'),
                        storyRole: choose('storyRole') || undefined,
                        ...(live.kind === 'prop' ? { propType: choose('propType') } : {}),
                      });
                      if (!saved) return;
                      setEditingId(null);
                      showToast('已保存');
                    }}
                    onBindImage={(nodeId) => {
                      bindDramaAssetImage(asset.kind, asset.id, nodeId);
                      showToast(t('已绑定图像节点'));
                    }}
                    onUnbindImage={() => void handleUnbindImage(asset)}
                    onCopyBrief={() => void copyBrief(asset)}
                    onCopyToScope={() => void copyToGlobal([asset])}
                    copyToScopeLabel={t('复制到全局')}
                    uploading={busy}
                    onExport={isTauriEnv() ? () => void handleTransfer('export', asset) : undefined}
                    onUploadImage={() => void handleUpload(asset.kind, asset.id)}
                  />
                ))
              )}
      </div>
      {importDialog}
      {usage && usageTarget && projectId && <Suspense fallback={null}><AssetUsageDialog target={usageTarget}
        onClose={() => setUsage(null)} onConfirmDelete={usage.deleting ? async () => {
          if (useAppStore.getState().currentProjectId !== projectId) throw new Error(t('项目已切换'));
          if (findDramaAssetByKind(useAppStore.getState().dramaAssets, usage.asset.kind, usage.asset.id) !== usage.asset) throw new Error(t('资产已变化，请重新选择'));
          deleteDramaAsset(usage.asset.kind, usage.asset.id);
          if (!await useAppStore.getState().saveCurrentProjectSilent()) throw new Error(t('删除保存失败，请重试'));
          setUsage(null);
        } : undefined} /></Suspense>}
      {galleryAsset && galleryAsset.kind !== 'character' && <Suspense fallback={null}>
        <DramaVisualReferencesDialog key={dramaAssetIdentityKey(galleryAsset)} scope="project" asset={galleryAsset} onClose={() => setGalleryAsset(null)} />
      </Suspense>}
      {clearAssets && clearTargets && clearAssets.length > 0 && projectId && <Suspense fallback={null}>
        <AssetUsageDialog targets={clearTargets} onClose={() => setClearAssets(null)} onConfirmDelete={async () => {
          const current = useAppStore.getState();
          if (current.currentProjectId !== projectId) throw new Error(t('项目已切换'));
          const category = getDramaAssetCategory(clearAssets[0]);
          const existing = [...current.dramaAssets.characters, ...current.dramaAssets.scenes, ...current.dramaAssets.props].filter((asset) => matchesDramaAssetCategory(asset, category));
          if (existing.length !== clearAssets.length || clearAssets.some((asset) => !existing.includes(asset))) throw new Error(t('资产已变化，请重新选择'));
          clearDramaAssetsByKind(category);
          if (!await useAppStore.getState().saveCurrentProjectSilent()) throw new Error(t('删除保存失败，请重试'));
          setClearAssets(null);
        }} />
      </Suspense>}
    </div>
  );
}
