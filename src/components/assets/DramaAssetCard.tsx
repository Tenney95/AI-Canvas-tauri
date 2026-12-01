import { useCallback, useId, useRef, useState } from 'react';
import { Icon } from '@iconify/react';
import { Download } from 'lucide-react';
import { useT } from '../../i18n';
import type { AppState } from '../../store/useAppStore';
import { DRAMA_ASSET_CATEGORY_LABEL, type DramaAsset } from '../../types/dramaAssets';
import { endDramaAssetImageDrag, getDramaAssetReferenceSrc, startDramaAssetImageDrag } from '../../services/dramaAssetImageDrag';
import { getDramaAssetCategory } from '../../services/dramaAssetSearch';
import { CHARACTER_REFERENCE_KIND_LABELS, cropImageStyle } from '../character/characterReferencePresentation';
import ViewportImage from '../shared/ViewportImage';
import Select from '../shared/Select';
import { assetEditFields, type DramaAssetEditFields } from './dramaAssetEditFields';

const IMPORTANCE_LABEL: Record<string, string> = {
  main: '主要',
  supporting: '次要',
  minor: '零星',
};

function assetExtraLine(asset: DramaAsset): string {
  if (asset.kind === 'character') {
    return [asset.identity, asset.personality].filter(Boolean).join(' · ');
  }
  if (asset.kind === 'scene') {
    return [asset.placeType, asset.timeOfDay, asset.atmosphere].filter(Boolean).join(' · ');
  }
  return [asset.ownerName, asset.category, asset.significance].filter(Boolean).join(' · ');
}

export function DramaAssetCard({
  asset,
  thumb,
  imageNodes,
  editing,
  onToggleEdit,
  onDelete,
  onSaveFields,
  onBindImage,
  onUnbindImage,
  onCopyBrief,
  onUploadImage,
  uploading,
  onOpen,
  onManageVoice,
  onManageActions,
  onCopyToScope,
  copyToScopeLabel,
  onExport,
  selecting = false,
  selected = false,
  onToggleSelect,
  onViewUsage,
  onManageImages,
  manageUploadedImage = false,
  creating = false,
  browseOnly = false,
  projectReferenceNodes,
}: {
  asset: DramaAsset;
  thumb?: string;
  imageNodes: Array<{ id: string; label: string }>;
  editing: boolean;
  onToggleEdit: () => void;
  onDelete: () => void;
  onSaveFields: (patch: DramaAssetEditFields, displayed: DramaAssetEditFields) => void;
  onBindImage: (nodeId: string) => void;
  onUnbindImage?: () => void;
  onCopyBrief: () => void;
  onUploadImage: () => void;
  uploading: boolean;
  onOpen?: () => void;
  onManageVoice?: () => void;
  onManageActions?: () => void;
  onCopyToScope?: () => void;
  copyToScopeLabel?: string;
  onExport?: () => void;
  selecting?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
  onViewUsage?: () => void;
  onManageImages?: () => void;
  manageUploadedImage?: boolean;
  creating?: boolean;
  browseOnly?: boolean;
  projectReferenceNodes?: AppState['nodes'];
}) {
  const t = useT();
  const selectionId = useId();
  const [name, setName] = useState(asset.name);
  const [summary, setSummary] = useState(asset.summary);
  const [visualNotes, setVisualNotes] = useState(asset.visualNotes);
  const [storyRole, setStoryRole] = useState(asset.storyRole ?? '');
  const [propCategory, setPropCategory] = useState<'prop' | 'weapon'>(getDramaAssetCategory(asset) === 'weapon' ? 'weapon' : 'prop');
  const editingBaseline = useRef(asset);
  const [bindOpen, setBindOpen] = useState(false);
  const avatarReference = asset.kind === 'character'
    ? asset.referenceImages?.find((reference) => reference.id === asset.avatarReferenceImageId)
      ?? asset.referenceImages?.find((reference) => reference.id === asset.primaryReferenceImageId)
      ?? asset.referenceImages?.[0]
    : undefined;
  const displayThumb = avatarReference?.imageUrl || thumb;
  const hasUploadedImage = Boolean(asset.imageUrl && !asset.imageNodeId);
  const avatarCrop = asset.kind === 'character' && avatarReference?.imageUrl
    && avatarReference.id === asset.avatarReferenceImageId
    ? asset.avatarCrop
    : undefined;
  const referencePreviews = browseOnly
    ? (asset.referenceImages?.length ? asset.referenceImages : [undefined]).flatMap((reference) => {
        const src = getDramaAssetReferenceSrc(asset, projectReferenceNodes ?? [], reference?.id);
        if (!reference && !src) return [];
        const label = reference && 'kind' in reference
          ? t('{kind}参考图', { kind: t(CHARACTER_REFERENCE_KIND_LABELS[reference.kind]) })
          : reference?.label?.trim() || t('参考图');
        return [{ id: reference?.id, label, src }];
      })
    : [];
  const showReferencePreviews = referencePreviews.length > 0;
  const hasImage = showReferencePreviews ? referencePreviews.some((reference) => Boolean(reference.src)) : Boolean(displayThumb);

  const handleToggleEdit = useCallback(() => {
    if (!editing) {
      editingBaseline.current = asset;
      setName(asset.name);
      setSummary(asset.summary);
      setVisualNotes(asset.visualNotes);
      setStoryRole(asset.storyRole ?? '');
      setPropCategory(getDramaAssetCategory(asset) === 'weapon' ? 'weapon' : 'prop');
    }
    onToggleEdit();
  }, [asset, editing, onToggleEdit]);

  return (
    <div
      className={`drama-asset-card ui-card relative isolate min-w-0 p-3 hover:border-indigo-500/30 transition-colors${selected ? ' ring-2 ring-brand' : ''}`}
      data-asset-kind={asset.kind}
      data-asset-id={asset.id}
    >
      {onOpen && !editing ? (
        <button
          type="button"
          className="absolute inset-0 z-10 cursor-pointer rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand"
          aria-label={t('打开{kind}：{name}', { kind: t(DRAMA_ASSET_CATEGORY_LABEL[getDramaAssetCategory(asset)]), name: asset.name })}
          onClick={onOpen}
        />
      ) : null}
      {selecting && onToggleSelect && <div className="relative z-20 mb-2 flex items-center gap-2">
        <input id={selectionId} type="checkbox" className="ui-checkbox" checked={selected}
          disabled={uploading} onChange={onToggleSelect} />
        <label htmlFor={selectionId}>{t('选择资产「{name}」', { name: asset.name })}</label>
      </div>}
      <div className={showReferencePreviews ? 'flex min-w-0 flex-col gap-2' : 'drama-asset-card-layout'}>
        {showReferencePreviews ? (
          <ul aria-label={t(asset.kind === 'character' ? '角色参考图' : '参考图')} className="relative z-20 grid grid-cols-2 gap-2">
            {referencePreviews.map(({ id, label, src }) => {
              const image = src ? (
                <ViewportImage
                  src={src}
                  alt={label}
                  className="h-full w-full cursor-[var(--cursor-grab,grab)] object-contain"
                  draggable
                  onDragStart={(event) => {
                    const started = startDramaAssetImageDrag(event.dataTransfer, {
                      scope: projectReferenceNodes ? 'project' : 'global', kind: asset.kind, assetId: asset.id, referenceId: id,
                    }, src, `${asset.name} · ${label}`);
                    if (!started) event.preventDefault();
                  }}
                  onDragEnd={endDramaAssetImageDrag}
                />
              ) : (
                <span role="img" aria-label={t('参考图不可用')} className="text-canvas-text-muted">
                  <Icon icon="lucide:image-off" width={18} aria-hidden="true" />
                </span>
              );
              return (
                <li key={id ?? 'main'} className={`flex min-w-0 items-center justify-center overflow-hidden rounded-lg border border-canvas-border bg-canvas-hover${referencePreviews.length === 1 ? ' col-span-2 aspect-[4/3] max-h-64' : ' aspect-square max-h-56'}`}>
                  {onOpen && src ? (
                    <button type="button" tabIndex={-1} onClick={onOpen} className="block h-full w-full">{image}</button>
                  ) : image}
                </li>
              );
            })}
          </ul>
        ) : <div className={`drama-asset-thumbnail w-20 rounded-lg overflow-hidden shrink-0 bg-canvas-hover border border-canvas-border flex items-center justify-center${asset.kind === 'character' ? ' character-avatar drama-asset-thumbnail--character' : ' h-20'}`}>
          {displayThumb ? (
            <ViewportImage
              src={displayThumb}
              alt=""
              className={asset.kind === 'character'
                ? `drama-asset-thumbnail-image${avatarCrop ? ' is-cropped' : ''}`
                : 'drama-asset-thumbnail-image w-full h-full object-cover'}
              style={cropImageStyle(avatarCrop)}
              draggable={false}
            />
          ) : (
            <span className="drama-asset-thumbnail-placeholder text-[12px] text-canvas-text-muted">
              {t(DRAMA_ASSET_CATEGORY_LABEL[getDramaAssetCategory(asset)])[0]}
            </span>
          )}
        </div>}

        <div className="drama-asset-card-body flex-1 min-w-0">
          <div className="drama-asset-meta flex items-center gap-1.5 flex-wrap">
            <span className="w-full text-[13px] font-semibold text-canvas-text truncate">{asset.name}</span>
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-canvas-hover text-canvas-text-muted shrink-0">
              {t(DRAMA_ASSET_CATEGORY_LABEL[getDramaAssetCategory(asset)])}
            </span>
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-canvas-hover text-canvas-text-muted shrink-0">
              {IMPORTANCE_LABEL[asset.importance] ? t(IMPORTANCE_LABEL[asset.importance]) : asset.importance}
            </span>
            {hasImage ? (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-400 shrink-0">
                {t('已绑图')}
              </span>
            ) : null}
          </div>

          {!editing && (
            <>
              {asset.summary ? (
                <p className="drama-asset-summary mt-1 text-[12px] text-canvas-text-secondary leading-relaxed line-clamp-2">
                  {asset.summary}
                </p>
              ) : null}
              {asset.visualNotes ? (
                <p className="drama-asset-visual-notes mt-0.5 text-[11px] text-canvas-text-muted leading-relaxed line-clamp-2">
                  {t('外形：{notes}', { notes: asset.visualNotes })}
                </p>
              ) : null}
              {assetExtraLine(asset) ? (
                <p className="drama-asset-extra mt-0.5 text-[11px] text-canvas-text-muted/80 line-clamp-1">
                  {assetExtraLine(asset)}
                </p>
              ) : null}
            </>
          )}

          {editing && (
            <div className="drama-asset-editor mt-2 space-y-1.5">
              <input
                value={name}
                disabled={uploading}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('名称')}
                className="w-full px-2 py-1 rounded-lg bg-canvas-bg border border-canvas-border text-[12px] text-canvas-text focus:outline-none focus:border-indigo-500/50"
              />
              <textarea
                value={summary}
                disabled={uploading}
                onChange={(e) => setSummary(e.target.value)}
                placeholder={t('简介')}
                rows={2}
                className="w-full px-2 py-1 rounded-lg bg-canvas-bg border border-canvas-border text-[12px] text-canvas-text focus:outline-none focus:border-indigo-500/50 resize-none"
              />
              <textarea
                value={visualNotes}
                disabled={uploading}
                onChange={(e) => setVisualNotes(e.target.value)}
                placeholder={t('外形/视觉要点')}
                rows={2}
                className="w-full px-2 py-1 rounded-lg bg-canvas-bg border border-canvas-border text-[12px] text-canvas-text focus:outline-none focus:border-indigo-500/50 resize-none"
              />
              <input
                value={storyRole}
                disabled={uploading}
                onChange={(e) => setStoryRole(e.target.value)}
                placeholder={t('剧情功能（可选）')}
                className="w-full px-2 py-1 rounded-lg bg-canvas-bg border border-canvas-border text-[12px] text-canvas-text focus:outline-none focus:border-indigo-500/50"
              />
              {asset.kind === 'prop' && <label className="ui-field">
                <span className="ui-label">{t('资产分类')}</span>
                <Select value={propCategory} size="sm" fixedMenu disabled={uploading}
                  onChange={(value) => setPropCategory(value === 'weapon' ? 'weapon' : 'prop')}
                  options={[{ value: 'prop', label: t('道具') }, { value: 'weapon', label: t('武器') }]} />
              </label>}
              <div className="flex gap-1.5">
                <button
                  type="button"
                  className="px-2.5 py-1 rounded-lg text-[11px] font-medium bg-indigo-500/20 text-indigo-300 hover:bg-indigo-500/30"
                  disabled={uploading || !name.trim()}
                  onClick={() =>
                    onSaveFields({
                      name: name.trim() || asset.name,
                      summary: summary.trim(),
                      visualNotes: visualNotes.trim(),
                      storyRole: storyRole.trim(),
                      ...(asset.kind === 'prop' ? { propType: propCategory === 'weapon' ? 'weapon' as const : undefined } : {}),
                    }, assetEditFields(editingBaseline.current))
                  }
                >
                  {t('保存')}
                </button>
                <button
                  type="button"
                  className="px-2.5 py-1 rounded-lg text-[11px] text-canvas-text-muted hover:bg-canvas-hover"
                  disabled={uploading}
                  onClick={onToggleEdit}
                >
                  {t('取消')}
                </button>
              </div>
            </div>
          )}

          {/* Bind image picker */}
          {!browseOnly && bindOpen && (
            <div className={`drama-asset-bind-picker mt-2 p-2 rounded-lg border border-canvas-border bg-canvas-surface/80 max-h-32 overflow-y-auto space-y-1${onOpen && !editing ? ' relative z-20' : ''}`}>
              {imageNodes.length === 0 ? (
                <p className="text-[11px] text-canvas-text-muted px-1">{t('画布上暂无图像节点')}</p>
              ) : (
                imageNodes.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    className="w-full text-left px-2 py-1 rounded text-[11px] text-canvas-text hover:bg-canvas-hover truncate"
                    onClick={() => {
                      onBindImage(n.id);
                      setBindOpen(false);
                    }}
                  >
                    {n.label}
                  </button>
                ))
              )}
              <button
                type="button"
                className="text-[11px] text-canvas-text-muted hover:text-canvas-text px-1"
                onClick={() => setBindOpen(false)}
              >
                {t('关闭')}
              </button>
            </div>
          )}
        </div>

        {!creating && !browseOnly && <div className={`drama-asset-actions flex flex-wrap items-center gap-1${onOpen && !editing ? ' relative z-20' : ''}`}>
          <button
            type="button"
            className="drama-asset-action-copy ui-btn ui-btn--ghost ui-btn--sm"
            onClick={onCopyBrief}
            title={t('复制本条简介（可粘到图像节点 prompt）')}
          >
            {t('复制简介')}
          </button>
          <button
            type="button"
            className="drama-asset-action-edit ui-btn ui-btn--ghost ui-btn--sm"
            onClick={handleToggleEdit}
          >
            {t(editing ? '收起' : '编辑')}
          </button>
          {(!hasUploadedImage || manageUploadedImage) && (
            <>
              <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={uploading} onClick={onUploadImage}>
                {t('上传图片')}
              </button>
              {asset.imageNodeId || asset.imageUrl ? (
                onUnbindImage && <button
                  type="button"
                  className="drama-asset-action-unbind ui-btn ui-btn--ghost ui-btn--sm"
                  onClick={onUnbindImage}
                >
                  {t('解绑图')}
                </button>
              ) : (
                <button
                  type="button"
                  className="drama-asset-action-bind ui-btn ui-btn--ghost ui-btn--sm"
                  onClick={() => setBindOpen((v) => !v)}
                >
                  {t('绑图')}
                </button>
              )}
            </>
          )}
          {onManageVoice && <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={onManageVoice}>
            {t('声音')}{asset.kind === 'character' && asset.voiceClips?.length ? ` ${asset.voiceClips.length}` : ''}
          </button>}
          {onManageActions && <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={onManageActions}>
            {t('动作')}{asset.kind === 'character' && asset.actions?.length ? ` ${asset.actions.length}` : ''}
          </button>}
          {onManageImages && <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={uploading} onClick={onManageImages}>
            {t('参考图')}{asset.referenceImages?.length ? ` ${asset.referenceImages.length}` : ''}
          </button>}
          {onViewUsage && <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={uploading} onClick={onViewUsage}>{t('使用位置')}</button>}
          {onCopyToScope && <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={onCopyToScope}>
            {copyToScopeLabel}
          </button>}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {onExport && <button
              type="button"
              className="drama-asset-action-export ui-btn ui-btn--ghost ui-btn--sm"
              disabled={uploading}
              onClick={onExport}
              aria-label={t('导出资产「{name}」', { name: asset.name })}
              title={t('导出当前资产及其绑定媒体')}
            >
              <Download size={16} aria-hidden="true" />
            </button>}
            <button
              type="button"
              className="drama-asset-action-delete ui-btn ui-btn--ghost ui-btn--sm text-red-400/80 hover:bg-red-500/10"
              onClick={onDelete}
              aria-label={t('删除{name}', { name: asset.name })}
              title={t('删除{name}', { name: asset.name })}
            >
              <Icon icon="lucide:trash-2" width="16" height="16" aria-hidden="true" />
            </button>
          </div>
        </div>}
      </div>
    </div>
  );
}
