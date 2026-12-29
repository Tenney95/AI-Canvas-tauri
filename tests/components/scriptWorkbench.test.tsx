import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import ScriptWorkbenchView, * as workbenchView from '../../src/components/workbench/ScriptWorkbenchView';
import ScriptWorkbench from '../../src/components/ScriptWorkbench';
import * as appStore from '../../src/store/useAppStore';
import { emptyDramaAssetLibrary } from '../../src/types/dramaAssets';
import type { ScriptWorkbenchSnapshot } from '../../src/types/scriptWorkbench';
import { analyzeEpisodeScript } from '../../src/services/seriesCreativeService';
import { createDefaultTeamProfile } from '../../src/services/chat/teams/teamProfileService';
import { createAppearanceUiSnapshot } from '../../src/services/appearance/appearanceWindowSync';
import { getBuiltinAppearanceTheme } from '../../src/services/appearance/appearanceDefaults';

const pageDriver = vi.hoisted(() => ({ tree: null as ReactNode }));
vi.mock('react-dom', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-dom')>(),
  createPortal: (children: ReactNode) => { pageDriver.tree = children; return children; },
}));
vi.mock('../../src/components/shared/ModalOverlay', async () => {
  const { useContext } = await import('react');
  const { ModalPresentationContext } = await import('../../src/components/shared/modalPresentationContext');
  return { default: function MockModalOverlay({ isOpen, children, ariaLabel }: {
    isOpen: boolean; children: ReactNode; ariaLabel?: string;
  }) {
    const visible = useContext(ModalPresentationContext);
    return isOpen && visible ? <div role="dialog" aria-modal="true" aria-label={ariaLabel}>{children}</div> : null;
  } };
});

interface ViewElement { type: unknown; props: Record<string, unknown> & { children?: unknown } }
function pageElements(tree: unknown): ViewElement[] {
  if (Array.isArray(tree)) return tree.flatMap(pageElements);
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return [];
  const element = tree as ViewElement;
  return [element, ...pageElements(element.props.children)];
}
function elementText(tree: unknown): string {
  if (Array.isArray(tree)) return tree.map(elementText).join('');
  if (typeof tree === 'string') return tree;
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return '';
  return elementText((tree as ViewElement).props.children);
}

function snapshot(): ScriptWorkbenchSnapshot {
  return { sessionId: 'workbench-session', revision: 1, acceptedEditSequence: 0, draftVersion: 0,
    series: { id: 'series', name: '剧集', hasScript: true, hasOriginal: false },
    episodes: [{ id: 'episode-a', name: '画布当前集', scriptLength: 2, hasOutline: true },
      { id: 'episode-b', name: '工作台选中集', scriptLength: 4, hasOutline: true }],
    currentEpisode: { id: 'episode-b', parentId: 'series', name: '工作台选中集', episodeOutline: '选中集大纲', episodeScript: '选中集正文' },
    canvasProjectId: 'episode-a', activeTab: 'outline', draft: { outline: '选中集大纲', script: '选中集正文',
      creative: { task: '', coreConflict: '', openingHook: '', reversal: '', endingHook: '', beats: '', targetDurationSec: '90', sourceRange: '' } },
    analysis: analyzeEpisodeScript('选中集正文', undefined), isDirty: false, isSaving: false, isStartingTeam: false,
    contextReady: true, editorWriteLocked: false, unsettledEditor: false, pendingAction: null,
    splitOpen: false, splitSource: 'script', sourceOpen: false,
    renamingEpisodeId: null, extractingAssetKind: null, seriesAssetPreview: null, existingAssets: [],
    executionSelection: { kind: 'single' }, teamMode: 'collaborative', teamProfile: createDefaultTeamProfile(),
    modelGroups: [], episodeTeamTasks: [], appearance: createAppearanceUiSnapshot(getBuiltinAppearanceTheme('standard-dark')),
    detached: false, openingWindow: false,
  };
}

function shotlistButton(html: string): string | undefined {
  return html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g)?.find((button) => button.includes('生成本集分镜'));
}

describe('工作台助手快照', () => {
  function checkPublishedSelection(projectModel: string, applicationModel: string, hideNodeOptions = false) {
    const initial = appStore.useAppStore.getInitialState();
    const provider = { name: '连接', apiKey: 'private-fixture', baseUrl: 'https://fallback.example/v1',
      ...(hideNodeOptions ? { visibleModelCategories: [] } : {}) };
    const model = { name: '同名', category: 'text' as const, modelId: 'm' };
    const selected = { defaultModels: { text: projectModel } };
    const state: appStore.AppState = {
      ...initial, currentProjectId: 'a', activeConversationId: 'conversation', projectLoadStatus: 'ready',
      projects: [
        { id: 'series', name: '剧集', createdAt: 1, updatedAt: 1 },
        { id: 'a', parentId: 'series', name: '画布', createdAt: 1, updatedAt: 1, settings: { defaultModels: { text: 'general/canvas' } } },
        { id: 'b', parentId: 'series', name: '目标', createdAt: 1, updatedAt: 1, settings: selected },
      ],
      conversations: [{ id: 'conversation', projectId: 'series', title: '对话', createdAt: 1, updatedAt: 1,
        messageCount: 0, titleSource: 'auto', pinned: false, archived: false, agentMode: 'collaborative',
        workbenchTarget: { seriesId: 'series', episodeId: 'b' } }],
      config: { ...initial.config, providers: { app: provider }, assistantModelId: applicationModel,
        generalModels: ['app', 'canvas', 'target'].map((id) => ({ ...model, id, providerConfigId: id === 'target' ? 'target' : 'app' })) },
    };
    const source = vi.spyOn(appStore, 'useAppStore').mockImplementation(() => state);
    const view = vi.spyOn(workbenchView, 'default').mockReturnValue(<></>);
    try {
      for (const available of [false, true, false]) {
        state.config = { ...state.config, providers: { app: provider, ...(available ? { target: provider } : {}) } };
        renderToStaticMarkup(<ScriptWorkbench isOpen onClose={vi.fn()} />);
        const published = view.mock.calls.at(-1)?.[0].snapshot;
        expect(published?.assistantModelId).toBe(available ? 'general/target' : 'general/app');
        expect(published?.assistantModelDisabled).toBe(true);
        expect(published?.canvasProjectId).toBe('a');
        expect(published?.modelGroups.flatMap((group) => group.models.map((item) => item.value))).toContain(published?.assistantModelId);
        expect(selected.defaultModels.text).toBe(projectModel);
        expect(state.config.assistantModelId).toBe(applicationModel);
        expect(JSON.stringify(published)).not.toContain('private-fixture');
      }
    } finally { source.mockRestore(); view.mockRestore(); }
  }

  it('只隐藏文本节点分类时，工作台菜单仍显示绑定分集和应用回退的通用模型', () => {
    checkPublishedSelection('target', 'app', true);
  });

  it('按绑定分集解析可用模型，回退与恢复均不改画布或已保存设置', () => {
    checkPublishedSelection('general/target', 'general/app');
  });

  it.each([['target', 'general/app'], ['general/target', 'app'], ['target', 'app']])(
    '工作台菜单识别项目 %s 和应用 %s 的通用模型短标识', checkPublishedSelection,
  );
});

describe('剧本工作台共享视图', () => {
  it.each([
    ['linked', '已关联 NovelWriter'],
    ['syncing', '正在与 NovelWriter 同步'],
  ] as const)('从主窗口快照显示 NovelWriter 状态 %s', (novelWriterLinkState, label) => {
    const html = renderToStaticMarkup(<ScriptWorkbenchView snapshot={{ ...snapshot(), novelWriterLinkState }}
      dispatch={vi.fn(async () => undefined)} />);
    expect(html).toMatch(new RegExp(`role="status"[^>]*>${label}`));
  });

  it('未关联作品的工作台不显示 NovelWriter 标记', () => {
    const html = renderToStaticMarkup(<ScriptWorkbenchView snapshot={snapshot()} dispatch={vi.fn(async () => undefined)} />);
    expect(html).not.toContain('NovelWriter');
  });

  it('整页用返回和画布导航替代关闭入口，不直接关闭或丢弃未保存正文', () => {
    const state = { ...snapshot(), isDirty: true,
      draft: { ...snapshot().draft, outline: '尚未保存的大纲草稿' } };
    const dispatch = vi.fn(async () => undefined);
    const onSwitchToCanvas = vi.fn();
    const onBackToStartPage = vi.fn();
    vi.stubGlobal('document', { getElementById: () => ({}) });
    try {
      const html = renderToStaticMarkup(<ScriptWorkbenchView presentation="page" snapshot={state}
        dispatch={dispatch} onSwitchToCanvas={onSwitchToCanvas} onBackToStartPage={onBackToStartPage} />);
      expect(html).toMatch(/<section\b[^>]*aria-label="剧本创作工作台"/);
      expect(html).toContain('role="main"');
      expect(html).not.toContain('role="dialog"');
      expect(html).not.toContain('aria-modal="true"');
      expect(html).not.toContain('关闭剧本创作工作台');
      expect(html).not.toContain('独立窗口显示');
      expect(html).toContain('尚未保存的大纲草稿');
      const back = pageElements(pageDriver.tree).find((element) => element.type === 'button'
        && element.props['aria-label'] === '返回启动页');
      expect(back).toBeDefined();
      (back!.props.onClick as () => void)();
      expect(onBackToStartPage).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
      const toggle = pageElements(pageDriver.tree).find((element) => element.type === 'button'
        && elementText(element.props.children) === '切换到画布');
      expect(toggle).toBeDefined();
      (toggle!.props.onClick as () => void)();
      expect(onSwitchToCanvas).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
      expect(state.draft.outline).toBe('尚未保存的大纲草稿');
    } finally { vi.unstubAllGlobals(); }
  });

  it('画布入口的左上角只切回画布，右侧切换入口仍可用', () => {
    const state = { ...snapshot(), isDirty: true };
    const dispatch = vi.fn(async () => undefined);
    const onSwitchToCanvas = vi.fn();
    vi.stubGlobal('document', { getElementById: () => ({}) });
    try {
      renderToStaticMarkup(<ScriptWorkbenchView presentation="page" snapshot={state}
        dispatch={dispatch} onSwitchToCanvas={onSwitchToCanvas} />);
      const buttons = pageElements(pageDriver.tree).filter((element) => element.type === 'button');
      const back = buttons.find((element) => element.props['aria-label'] === '返回画布');
      expect(back).toBeDefined();
      expect(back!.props.title).toBe('返回画布');
      expect(elementText(back!.props.children)).toBe('返回画布');
      expect(buttons.some((button) => button.props['aria-label'] === '返回启动页')).toBe(false);
      (back!.props.onClick as () => void)();
      expect(onSwitchToCanvas).toHaveBeenCalledOnce();
      const toggle = buttons.find((button) => elementText(button.props.children) === '切换到画布');
      (toggle!.props.onClick as () => void)();
      expect(onSwitchToCanvas).toHaveBeenCalledTimes(2);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('隐藏整页仍保留正文，后代分集改名弹窗不会在画布上显示', () => {
    const state = { ...snapshot(), isDirty: true, renamingEpisodeId: 'episode-b',
      draft: { ...snapshot().draft, outline: '切换画布后仍保留的正文' } };
    const dispatch = vi.fn(async () => undefined);
    vi.stubGlobal('document', { getElementById: () => ({}) });
    try {
      const hidden = renderToStaticMarkup(<ScriptWorkbenchView presentation="page" visible={false}
        snapshot={state} dispatch={dispatch} />);
      expect(hidden).toMatch(/<section\b[^>]*aria-hidden="true"[^>]*inert=""/);
      expect(hidden).toContain('切换画布后仍保留的正文');
      expect(hidden).not.toContain('role="dialog"');
      const shown = renderToStaticMarkup(<ScriptWorkbenchView presentation="page" snapshot={state} dispatch={dispatch} />);
      expect(shown).toContain('aria-label="修改分集名称"');
      expect(shown).toContain('切换画布后仍保留的正文');
      expect(dispatch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('离开原剧集的整页通过恢复入口返回，不关闭或丢弃未保存正文', () => {
    const state = { ...snapshot(), contextReady: false, isDirty: true,
      draft: { ...snapshot().draft, outline: '原剧集尚未保存的大纲' } };
    const dispatch = vi.fn(async () => undefined);
    const onReturnToProject = vi.fn(async () => true);
    vi.stubGlobal('document', { getElementById: () => ({}) });
    try {
      const html = renderToStaticMarkup(<ScriptWorkbenchView presentation="page" snapshot={state}
        dispatch={dispatch} onReturnToProject={onReturnToProject} />);
      expect(html).toContain('原剧集尚未保存的大纲');
      expect(html).toMatch(/<textarea\b[^>]*\breadonly=/i);
      const restore = pageElements(pageDriver.tree).find((element) => element.type === 'button'
        && elementText(element.props.children) === '返回原剧集');
      expect(restore).toBeDefined();
      (restore!.props.onClick as () => void)();
      expect(onReturnToProject).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
      const busy = renderToStaticMarkup(<ScriptWorkbenchView presentation="page" returningToProject
        snapshot={state} dispatch={dispatch} onReturnToProject={onReturnToProject} />);
      expect(busy).toContain('原剧集尚未保存的大纲');
      const opening = pageElements(pageDriver.tree).find((element) => element.type === 'button'
        && elementText(element.props.children) === '正在打开…');
      expect(opening?.props.disabled).toBe(true);
      expect(opening?.props['aria-busy']).toBe(true);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('切换大纲和剧本时显示对应工具，只有剧本展示正文格式诊断', () => {
    const state = snapshot();
    const dispatch = vi.fn(async () => undefined);
    const outline = renderToStaticMarkup(<ScriptWorkbenchView snapshot={state} dispatch={dispatch} />);
    expect(outline).toContain('关闭剧本创作工作台');
    expect(outline).toContain('大纲助手');
    expect(outline).toContain('优化本集大纲');
    expect(outline).not.toContain('重写本集剧本');
    expect(outline).not.toContain('没有识别到标准场号');
    const script = renderToStaticMarkup(<ScriptWorkbenchView snapshot={{ ...state, activeTab: 'script' }} dispatch={dispatch} />);
    expect(script).toContain('剧本诊断');
    expect(script).toContain('重写本集剧本');
    expect(script).not.toContain('优化本集大纲');
    expect(script).toContain('没有识别到标准场号');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('没有原著文件也展示编辑器与起稿工具，隐藏本集执行配置与正文诊断', () => {
    const state: ScriptWorkbenchSnapshot = { ...snapshot(), activeTab: 'original',
      originalWriting: { loaded: false, loading: false, dirty: false, saving: false, generating: false,
        revision: 0, acceptedSequence: 0, characterCount: 0, chapterCount: 0, hasCandidate: false } };
    const dispatch = vi.fn(async () => undefined);
    const html = renderToStaticMarkup(<ScriptWorkbenchView snapshot={state} dispatch={dispatch} />);
    expect(html).toContain('原文写作');
    expect(html).toContain('从零起稿');
    expect(html).toContain('按要求起笔');
    expect(html).toContain('保存原文');
    expect(html).not.toContain('请在剧集栏添加原著文件');
    expect(html).not.toContain('创作执行方式');
    expect(html).not.toContain('全剧资产提取');
    expect(html).not.toContain('保存本集');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('展示本集智能调度状态、活动和查看入口，渲染不重新调用任务或切换画布', () => {
    const state: ScriptWorkbenchSnapshot = { ...snapshot(), episodeAgentTasks: [
      { id: 'agent-running', status: 'waiting_tool', title: '本集对白润色', activity: '加载 Skill：对白设计' },
      { id: 'agent-completed', status: 'completed', title: '本集结构诊断', activity: '结构诊断已完成' },
    ] };
    const dispatch = vi.fn(async () => undefined);
    const html = renderToStaticMarkup(<ScriptWorkbenchView standalone snapshot={state} dispatch={dispatch} />);
    const cards = html.match(/<section[^>]*aria-label="智能调度任务"[^>]*>[\s\S]*?<\/section>/g) ?? [];
    expect(cards).toHaveLength(2);
    expect(cards[0]).toContain('本集对白润色');
    expect(cards[0]).toContain('执行中');
    expect(cards[0]).toContain('加载 Skill：对白设计');
    expect(cards[1]).toContain('本集结构诊断');
    expect(cards[1]).toContain('已完成');
    expect(cards.every((card) => card.includes('查看调用与结果'))).toBe(true);
    expect(state.canvasProjectId).toBe('episode-a');
    expect(state.currentEpisode?.id).toBe('episode-b');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('提供独立的故事关系图入口，普通页签渲染不读取图或调用模型', () => {
    const state = snapshot();
    const dispatch = vi.fn(async () => undefined);
    const html = renderToStaticMarkup(<ScriptWorkbenchView snapshot={state} dispatch={dispatch} />);
    expect(html).toContain('故事关系图');
    expect(state.canvasProjectId).toBe('episode-a');
    expect(state.currentEpisode?.id).toBe('episode-b');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ['characters', '本集还没有角色清单'],
    ['scenes', '本集还没有场景清单'],
    ['props', '本集还没有道具清单'],
  ] as const)('%s 页签按快照显示对应的本集清单', (activeTab, emptyLabel) => {
    const state = snapshot();
    const dispatch = vi.fn(async () => undefined);
    const assetPanel = { episode: state.currentEpisode, ready: true, nodes: [],
      library: emptyDramaAssetLibrary(), globalCharacters: [], globalProps: [] };
    const html = renderToStaticMarkup(<ScriptWorkbenchView standalone
      snapshot={{ ...state, activeTab, assetPanel }} dispatch={dispatch} />);
    expect(html).toContain(emptyLabel);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('协作配置统一由顶部弹窗入口打开，初始渲染不展开组合包或改变执行方式', () => {
    const state = { ...snapshot(), creationProfiles: [{ id: 'writing', version: '1.0.0', name: '创作组合包示例' }] };
    const dispatch = vi.fn(async () => undefined);
    const html = renderToStaticMarkup(<ScriptWorkbenchView snapshot={state} dispatch={dispatch} />);
    const collaboration = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g)?.find((button) => button.includes('Agent协作'));
    expect(collaboration).toContain('aria-haspopup="dialog"');
    expect(collaboration).toContain('aria-expanded="false"');
    expect(html).not.toContain('创作执行方式');
    expect(html).not.toContain('创作组合包示例');
    expect(state.executionSelection).toEqual({ kind: 'single' });
    expect(state.canvasProjectId).toBe('episode-a');
    expect(dispatch).not.toHaveBeenCalled();
  });
  it('显示工作台选中集的数据，非当前画布集不能直接生成分镜', () => {
    const state = snapshot();
    const dispatch = vi.fn(async () => undefined);
    const html = renderToStaticMarkup(<ScriptWorkbenchView snapshot={state} dispatch={dispatch} />);
    expect(html).toContain('选中集大纲');
    expect(html).toContain('工作台选中集');
    expect(shotlistButton(html)).toMatch(/^<button\b[^>]*\bdisabled=/);
    expect(state.canvasProjectId).toBe('episode-a');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('目标画布已由剧集栏激活后，允许原位置生成分镜', () => {
    const state = { ...snapshot(), canvasProjectId: 'episode-b' };
    const html = renderToStaticMarkup(<ScriptWorkbenchView standalone snapshot={state} dispatch={vi.fn(async () => undefined)} />);
    expect(shotlistButton(html)).toBeDefined();
    expect(shotlistButton(html)).not.toMatch(/^<button\b[^>]*\bdisabled=/);
    expect(html).toContain('收回主窗口');
    expect(html).toContain('关闭剧本创作工作台');
    expect(html).not.toContain('切换到画布');
  });

  it('画布离开原剧集时保留原稿，禁止保存旧上下文', () => {
    const state = { ...snapshot(), contextReady: false, isDirty: true };
    const html = renderToStaticMarkup(<ScriptWorkbenchView snapshot={state} dispatch={vi.fn(async () => undefined)} />);
    expect(html).toContain('选中集大纲');
    expect(html).toContain('画布已离开本剧集');
    expect(html).toMatch(/<textarea\b[^>]*\breadonly=/i);
    const save = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g)?.find((button) => button.includes('保存本集'));
    expect(save).toMatch(/^<button\b[^>]*\bdisabled=/);
  });
});
