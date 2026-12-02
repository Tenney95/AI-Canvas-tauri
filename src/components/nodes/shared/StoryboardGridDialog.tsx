import { useMemo, useRef, useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../../i18n';
import { getMediaModelOptions } from '../../../services/ai/modelCatalog';
import { executeGenerationWithImagePromptChoice } from '../../../services/imagePromptOverflowService';
import { getPreferredNodeModel } from '../../../services/modelPreferenceService';
import { workflowExecution } from '../../../services/workflowExecutionService';
import { derivedNodePlacement, generateId } from '../../../store/store.utils';
import { useAppStore } from '../../../store/useAppStore';
import { getGenerationNodeType } from '../../../utils/nodeGeneration';
import ModalOverlay from '../../shared/ModalOverlay';
import MentionEditor, { type MentionEditorHandle } from './MentionEditor';
import ModelSelector from './ModelSelector';
import { fillTemplate, type STORYBOARD_GRIDS } from './slashCommands';
import { applyGridStyle, editGridPrompt, STORYBOARD_GRID_STYLES, type GridPromptDraft } from './storyboardGridStyles';
import { resolveEffectiveModel } from './toolbar/presetAction';

export type StoryboardGrid = (typeof STORYBOARD_GRIDS)[number];

interface Props {
  nodeId: string;
  grid: StoryboardGrid;
  projectId: string | null;
  onClose: () => void;
}

export default function StoryboardGridDialog({ nodeId, grid, projectId, onClose }: Props) {
  const t = useT();
  const config = useAppStore((state) => state.config);
  const workflows = useAppStore((state) => state.workflows);
  const [draft, setDraft] = useState<GridPromptDraft>({ value: '', presetRanges: [] });
  const styleSnapshots = useRef(new Map<string, GridPromptDraft>());
  const editor = useRef<MentionEditorHandle>(null);
  const [modelRef, setModelRef] = useState(() => {
    const preferred = getPreferredNodeModel('ai-image', useAppStore.getState());
    if (preferred?.provider === 'comfyui' && preferred.workflowId) return `comfyui/${preferred.workflowId}`;
    return preferred?.model ?? resolveEffectiveModel('ai-image')?.model;
  });
  const imageModels = useMemo(() => getMediaModelOptions(config.generalModels, config, workflows)
    .filter((model) => model.mediaKind === 'image'), [config, workflows]);
  const selected = imageModels.find((model) => model.value === modelRef);
  const submitted = useRef(false);
  const title = `${t(grid.storyMode)} · ${t(grid.title)}`;

  const chooseStyle = (label: string, prompt: string) => {
    const next = applyGridStyle(draft, label, t(prompt));
    // 编辑器撤销/重做会还原正文，同时恢复该风格中哪些片段是用户写的。
    if (draft.style) styleSnapshots.current.set(draft.style, draft);
    styleSnapshots.current.set(label, next);
    setDraft(next);
  };

  const editInstructions = (value: string) => {
    const restored = Array.from(styleSnapshots.current.values()).find((snapshot) => snapshot.value === value);
    setDraft((current) => restored ?? editGridPrompt(current, value));
  };

  const generate = () => {
    if (!selected || submitted.current) return;
    const state = useAppStore.getState();
    const source = state.nodes.find((node) => node.id === nodeId);
    if (state.currentProjectId !== projectId || !source || getGenerationNodeType(source.data.type) !== 'ai-text') {
      onClose();
      return;
    }
    const sourceLabel = (source.data.label || source.id).replace(/[{}\r\n]/g, ' ');
    const story = source.data.output?.trim() ? `@{${source.id}:${sourceLabel}}` : source.data.prompt?.trim();
    if (!story) {
      onClose();
      return;
    }

    const workflow = selected.workflowId && state.workflows.find((item) => item.id === selected.workflowId);
    if (selected.workflowId && !workflow) return;
    const binding = workflow ? workflowExecution(workflow) : { model: selected.value, provider: selected.provider };
    const prompt = fillTemplate(`分镜类型：${grid.storyMode}。\n${grid.promptTemplate}`, story);
    const extra = draft.value.trim();
    const id = `node-${generateId()}`;
    submitted.current = true;
    state.addNodeWithEdge({
      id,
      type: 'ai-image',
      ...derivedNodePlacement(source, 60),
      data: {
        type: 'ai-image',
        role: 'generator',
        status: 'idle',
        label: title,
        prompt: extra ? `${prompt}\n\n补充要求：\n${extra}` : prompt,
        ...binding,
      },
    }, { id: generateId(), source: nodeId, target: id, sourceHandle: 'right', targetHandle: 'left' });
    onClose();
    void executeGenerationWithImagePromptChoice(id);
  };

  return (
    <ModalOverlay isOpen onClose={() => { if (!editor.current?.dismissMenu?.()) onClose(); }}
      ariaLabel={title} className="nodrag nopan nowheel mx-3 w-full max-w-md">
      <div className="flex max-h-[85vh] flex-col gap-3 overflow-y-auto p-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-canvas-text">
          <Icon icon={grid.icon} aria-hidden="true" />{title}
        </h2>
        <div className="grid gap-1">
          <span className="text-xs text-canvas-text-secondary">{t('补充要求（可选）')}</span>
          <div className="ui-ai-input p-2">
            <MentionEditor ref={editor} nodeId={nodeId} selectedWorkflowId={selected?.workflowId}
              value={draft.value} onChange={editInstructions}
              ariaLabel={t('补充要求（可选）')} placeholder={t('输入补充要求，或按 @ 引用节点和素材')}
              canSubmit={false} submitShortcut="ctrl-enter"
              className="[&_.mention-dropdown]:static [&_.mention-dropdown]:mt-2 [&_.mention-dropdown]:w-full [&_.mention-dropdown]:max-w-full" />
          </div>
        </div>
        <div role="group" aria-label={t('分镜风格')} className="flex flex-wrap gap-1.5">
          {STORYBOARD_GRID_STYLES.map(({ label, prompt }) => (
            <button key={label} type="button" aria-pressed={draft.style === label}
              className={`ui-chip${draft.style === label ? ' is-active' : ''}`}
              onClick={() => chooseStyle(label, prompt)}>
              {t(label)}
            </button>
          ))}
        </div>
        <footer className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2">
          <div role="group" aria-label={t('图片模型')} className="min-w-0">
            <ModelSelector nodeType="ai-image" persistPreference={false} selectedModel={selected?.value}
              selectedProvider={selected?.provider} selectedWorkflowId={selected?.workflowId} workflows={workflows}
              onSelect={(model) => setModelRef(model.value)}
              onWorkflowSelect={(id) => {
                if (id) setModelRef(imageModels.find((model) => model.workflowId === id)?.value);
              }} />
          </div>
          <button type="button" className="ui-btn ui-btn--sm" onClick={onClose}>{t('取消')}</button>
          <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" disabled={!selected} onClick={generate}>
            {t('生成')}
          </button>
        </footer>
      </div>
    </ModalOverlay>
  );
}
