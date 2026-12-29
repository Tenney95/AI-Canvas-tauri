/**
 * chatMessages — 回归测试：ChatMessages。
 */
import {
  Children,
  isValidElement,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../src/types/chat';
import type { AppState } from '../../src/store/useAppStore';

const hooks = vi.hoisted(() => ({
  values: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  stateCursor: 0,
  refCursor: 0,
  layoutEffects: [] as Array<() => void | (() => void)>,
  effectsEnabled: false,
  effects: [] as Array<{ deps?: readonly unknown[]; cleanup?: () => void }>,
  pendingEffects: [] as Array<() => void>,
  effectCursor: 0,
  memos: [] as Array<{ deps: readonly unknown[]; value: unknown }>,
  memoCursor: 0,
  dirty: false,
  container: null as HTMLDivElement | null,
  panelState: {} as AppState,
  executeManaged: vi.fn(),
  assistantGroups: [] as NonNullable<ChatStateSnapshot['assistantModelGroups']>,
  estimateUsage: vi.fn((_messages: unknown, _summary: unknown, _model: unknown) => null),
  submit: vi.fn((_options: { content: string; conversationId: string; onProgress?: () => void }) => ({
    status: 'started', userMessageId: 'sent-user', assistantMessageId: 'sent-assistant',
  })),
}));

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const memo = <T,>(factory: () => T, deps: readonly unknown[]) => {
    const index = hooks.memoCursor++;
    const previous = hooks.memos[index];
    if (!previous || deps.length !== previous.deps.length || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))) {
      hooks.memos[index] = { deps, value: factory() };
    }
    return hooks.memos[index].value as T;
  };
  return {
    ...actual,
    useCallback: <T,>(callback: T, deps: readonly unknown[]) => memo(() => callback, deps),
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const index = hooks.effectCursor++;
      if (!hooks.effectsEnabled) return;
      const previous = hooks.effects[index];
      if (previous && deps?.length === previous.deps?.length && deps?.every((dep, i) => Object.is(dep, previous.deps?.[i]))) return;
      hooks.pendingEffects.push(() => {
        previous?.cleanup?.();
        hooks.effects[index] = { deps, cleanup: effect() ?? undefined };
      });
    },
    useLayoutEffect: (effect: () => void | (() => void)) => {
      hooks.layoutEffects.push(effect);
    },
    useMemo: memo,
    useRef: <T,>(initialValue: T) => {
      const index = hooks.refCursor;
      hooks.refCursor += 1;
      if (!hooks.refs[index]) hooks.refs[index] = { current: initialValue };
      return hooks.refs[index] as { current: T };
    },
    useImperativeHandle: () => undefined,
    useState: <T,>(initialValue: T | (() => T)) => {
      const index = hooks.stateCursor;
      hooks.stateCursor += 1;
      if (!(index in hooks.values)) {
        hooks.values[index] = typeof initialValue === 'function'
          ? (initialValue as () => T)()
          : initialValue;
      }
      const setValue = (next: T | ((current: T) => T)) => {
        const current = hooks.values[index] as T;
        const value = typeof next === 'function' ? (next as (value: T) => T)(current) : next;
        hooks.dirty ||= !Object.is(value, current);
        hooks.values[index] = value;
      };
      return [hooks.values[index] as T, setValue] as const;
    },
    useSyncExternalStore: <T,>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
  };
});

vi.mock('framer-motion', () => ({
  useReducedMotion: () => false,
  motion: { aside: 'aside', div: 'div' },
  AnimatePresence: 'animate-presence',
}));

vi.mock('../../src/components/chat/MessageBubble', () => ({
  default: vi.fn(() => null),
}));

vi.mock('zustand/react/shallow', () => ({ useShallow: <T,>(selector: T) => selector }));
vi.mock('../../src/store/useAppStore', () => ({ useAppStore: Object.assign(
  (selector: (state: AppState) => unknown) => selector(hooks.panelState),
  { getState: () => hooks.panelState, subscribe: () => () => {} },
) }));
vi.mock('../../src/services/chat/conversationExecutionController', () => ({
  submitConversationMessage: hooks.submit, resumeAgentTaskExecution: vi.fn(() => ({ ok: true })),
  getAgentModeToast: vi.fn(), resolveConversationAgentApproval: vi.fn(),
}));
vi.mock('../../src/services/chat/agentRuntime', () => ({
  pauseAgentTask: vi.fn(), stopAgentTask: vi.fn(), skipAgentStep: vi.fn(), requestAgentReplan: vi.fn(),
}));
vi.mock('../../src/services/ai/generationRuntime', () => ({
  completeMediaMessageDelivery: vi.fn(), findMediaMessage: vi.fn(), getRecoverableMessageTask: vi.fn(),
  retryMediaArtifactPersist: vi.fn(), retryMediaMessageTask: vi.fn(),
}));
vi.mock('../../src/services/chat/contextManager', () => ({ estimateConversationUsage: hooks.estimateUsage }));
vi.mock('../../src/services/chat/detachedChatSyncController', () => ({
  executeManagedChatOperation: hooks.executeManaged,
  buildChatModelCatalog: () => ({ assistantModelGroups: hooks.assistantGroups, mediaModelOptions: [], mediaModelAvailability: {} }),
  createDetachedChatSyncController: () => ({ start: async () => {}, dispose: () => {} }),
}));
vi.mock('../../src/components/chat/ChatInput', () => ({ default: 'chat-input' }));
vi.mock('../../src/components/chat/ChatHeader', () => ({ default: 'chat-header' }));
vi.mock('../../src/components/chat/ConversationList', () => ({ default: 'conversation-list' }));
vi.mock('../../src/components/chat/ProjectMemoryPanel', () => ({ default: 'project-memory' }));
vi.mock('../../src/components/chat/SubAgentPanel', () => ({ default: 'sub-agents' }));
vi.mock('../../src/components/chat/AgentCenterPanel', () => ({ default: 'agent-center' }));
vi.mock('../../src/components/chat/AgentTaskCenter', () => ({ default: 'agent-tasks' }));

import ChatMessages from '../../src/components/chat/ChatMessages';
import ChatPanel from '../../src/components/chat/ChatPanel';
import ChatComposerEditor from '../../src/components/chat/ChatComposerEditor';
import * as chatImages from '../../src/services/chat/chatImageReferenceService';
import MessageBubble from '../../src/components/chat/MessageBubble';
import CreationProfilePicker from '../../src/components/shared/creationProfiles/CreationProfilePicker';
import type { ChatStateSnapshot } from '../../src/services/chat/chatWindowService';
import * as chatWindowService from '../../src/services/chat/chatWindowService';
import { CODEX_EXTERNAL_CAPABILITIES } from '../../src/services/chat/externalAgents/externalAgentRegistry';
import { setLocale } from '../../src/i18n';

function createMessage(
  id: string,
  role: ChatMessage['role'],
  content: string,
  conversationId = 'conversation-1',
): ChatMessage {
  return {
    id,
    conversationId,
    role,
    content,
    timestamp: Number(id.replace(/\D/g, '')) || 1,
    status: 'done',
  };
}

function collectElements(node: ReactNode, elements: ReactElement[] = []): ReactElement[] {
  Children.forEach(node, (child) => {
    if (!isValidElement(child)) return;
    elements.push(child);
    collectElements((child.props as { children?: ReactNode }).children, elements);
  });
  return elements;
}

function renderChat(messages: ChatMessage[], props: Partial<ComponentProps<typeof ChatMessages>> = {}): ReactElement {
  let tree!: ReactElement;
  for (let pass = 0; pass < 5; pass += 1) {
    hooks.stateCursor = 0;
    hooks.refCursor = 0;
    hooks.memoCursor = 0;
    hooks.effectCursor = 0;
    hooks.layoutEffects = [];
    hooks.pendingEffects = [];
    hooks.dirty = false;
    tree = ChatMessages({ messages, showEmptyState: false, detachedInitialized: true,
      onNewConversation: vi.fn(), onShowList: vi.fn(), ...props });
    const container = findMessagesContainer(tree);
    (container.props as { ref: { current: HTMLDivElement | null } }).ref.current = hooks.container;
    hooks.layoutEffects.forEach((effect) => effect());
    hooks.pendingEffects.forEach((effect) => effect());
    if (!hooks.dirty) return tree;
  }
  throw new Error('ChatMessages did not settle');
}

function collectMessageBubbles(tree: ReactNode): ReactElement[] {
  return collectElements(tree).filter((element) => element.type === MessageBubble);
}

function findLoadOlderButton(tree: ReactNode): ReactElement {
  const button = collectElements(tree).find((element) => (
    element.type === 'button'
    && String((element.props as { className?: string }).className).includes('mx-auto min-h-8')
  ));
  if (!button) throw new Error('load older button not found');
  return button;
}

function findMessagesContainer(tree: ReactNode): ReactElement {
  const container = collectElements(tree).find((element) => (
    element.type === 'div'
    && String((element.props as { className?: string }).className).includes('chat-panel-messages h-full')
  ));
  if (!container) throw new Error('messages container not found');
  return container;
}

const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;
function flushFrames() {
  const callbacks = [...frames.values()];
  frames.clear();
  callbacks.forEach((callback) => callback(0));
}
function scrollContainer(): HTMLDivElement {
  const container = { scrollHeight: 2_000, scrollTop: 1_600, clientHeight: 400,
    style: { scrollBehavior: 'smooth' }, scrollTo: vi.fn() };
  container.scrollTo.mockImplementation(({ top }: ScrollToOptions) => { container.scrollTop = top ?? 0; });
  return container as unknown as HTMLDivElement;
}

function renderPanel(props: ComponentProps<typeof ChatPanel> = {}): ReactElement {
  hooks.stateCursor = hooks.refCursor = hooks.memoCursor = hooks.effectCursor = 0;
  hooks.layoutEffects = [];
  hooks.pendingEffects = [];
  const tree = ChatPanel(props);
  hooks.layoutEffects.forEach((effect) => effect());
  hooks.pendingEffects.forEach((effect) => effect());
  return tree;
}
function panelChild<T>(tree: ReactElement, type: unknown): T {
  const element = collectElements(tree).find((candidate) => candidate.type === type);
  if (!element) throw new Error(`panel child missing: ${String(type)}`);
  return element.props as T;
}
function preparePanel(messages: ChatMessage[]) {
  hooks.effectsEnabled = true;
  hooks.panelState = { chatOpen: true, chatPanelDetached: false, chatPanelView: 'chat',
    chatComposerDrafts: {}, chatComposerLiveDraft: '', chatImageDrafts: {},
    activeConversationId: 'conversation-1', currentProjectId: 'project', configHydrated: true,
    conversations: [{ id: 'conversation-1', projectId: 'project', title: 'Chat', agentMode: 'collaborative' }],
    messages, agentTasks: [], projects: [{ id: 'project', name: 'Project' }], projectMemories: [], workflows: [],
    config: { providers: {}, generalModels: [] }, setChatComposerLiveDraft: vi.fn(),
  } as unknown as AppState;
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('document', {
    body: { classList: { remove: vi.fn() } },
    documentElement: { dataset: { theme: 'dark' } },
  });
  vi.spyOn(chatImages, 'prepareChatImagePreviews').mockResolvedValue(undefined);
  return vi.spyOn(chatImages, 'parseChatImageReferences');
}

describe('ChatMessages', () => {
  beforeEach(() => {
    hooks.values = [];
    hooks.refs = [];
    hooks.stateCursor = 0;
    hooks.refCursor = 0;
    hooks.layoutEffects = [];
    hooks.effectsEnabled = false;
    hooks.effects = [];
    hooks.pendingEffects = [];
    hooks.memos = [];
    hooks.memoCursor = 0;
    hooks.container = null;
    hooks.submit.mockClear();
    hooks.estimateUsage.mockClear();
    hooks.assistantGroups = [];
    frames.clear();
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const id = ++nextFrame;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
    setLocale('zh-CN');
  });

  afterEach(() => hooks.effects.forEach((effect) => effect?.cleanup?.()));

  it('交接期间输入只读且不发送，解除只读后沿用原草稿继续编辑', () => {
    preparePanel([createMessage('message-1', 'user', '历史正文')]);
    hooks.panelState.setChatComposerLiveDraft = vi.fn((draft: string) => {
      hooks.panelState.chatComposerLiveDraft = draft;
      hooks.panelState.chatComposerDrafts = { 'conversation-1': draft };
      return true;
    });
    type Input = { disabled: boolean; inputValue: string; onInputChange: (value: string) => void; onSend: () => void };
    let input = panelChild<Input>(renderPanel(), 'chat-input');
    input.onInputChange('待交接草稿');
    input = panelChild<Input>(renderPanel({ composerDisabled: true }), 'chat-input');
    expect(input.disabled).toBe(true);
    expect(input.inputValue).toBe('待交接草稿');
    input.onInputChange('关闭期间的迟到修改');
    input.onSend();
    expect(hooks.panelState.chatComposerLiveDraft).toBe('待交接草稿');
    expect(hooks.submit).not.toHaveBeenCalled();
    input = panelChild<Input>(renderPanel({ composerDisabled: false }), 'chat-input');
    expect(input.disabled).toBe(false);
    expect(input.inputValue).toBe('待交接草稿');
    input.onInputChange('失败后继续编辑');
    expect(hooks.panelState.chatComposerLiveDraft).toBe('失败后继续编辑');
  });

  it('只读编辑器的自定义粘贴不接触选区，解除只读后恢复粘贴入口', () => {
    const getSelection = vi.fn(() => ({ rangeCount: 0 }));
    vi.stubGlobal('window', { getSelection });
    const onChange = vi.fn();
    const renderEditor = (ChatComposerEditor as unknown as {
      render: (props: ComponentProps<typeof ChatComposerEditor>, ref: null) => ReactElement;
    }).render;
    const render = (disabled: boolean) => {
      hooks.stateCursor = hooks.refCursor = hooks.memoCursor = hooks.effectCursor = 0;
      return collectElements(renderEditor({ value: '保留草稿', onChange, onSubmit: vi.fn(), disabled,
        nodeDisplayIds: new Map(), onMentionQueryChange: vi.fn(), onSlashQueryChange: vi.fn(), placeholder: '' }, null))
        .find((element) => (element.props as { role?: string }).role === 'textbox')!;
    };
    const event = { preventDefault: vi.fn() };
    const readOnly = render(true).props as { contentEditable: boolean; onPaste: (event: unknown) => void };
    expect(readOnly.contentEditable).toBe(false);
    readOnly.onPaste(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(getSelection).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    const editable = render(false).props as { contentEditable: boolean; onPaste: (event: unknown) => void };
    expect(editable.contentEditable).toBe(true);
    editable.onPaste(event);
    expect(getSelection).toHaveBeenCalledOnce();
  });

  it('associates assistant messages with the latest user prompt in one message scan', () => {
    const messages = [
      createMessage('message-1', 'assistant', 'orphan answer'),
      createMessage('message-2', 'user', 'first prompt'),
      createMessage('message-3', 'system', 'system note'),
      createMessage('message-4', 'assistant', 'first answer'),
      createMessage('message-5', 'assistant', 'follow-up answer'),
      createMessage('message-6', 'user', 'second prompt'),
      createMessage('message-7', 'assistant', 'second answer'),
    ];
    const originalIterator = messages[Symbol.iterator].bind(messages);
    const iterator = vi.fn(originalIterator);
    Object.defineProperty(messages, Symbol.iterator, { value: iterator });

    const tree = renderChat(messages);
    const messageBubbles = collectMessageBubbles(tree);

    expect(messageBubbles.map((element) => ({
      id: (element.props as { message: ChatMessage }).message.id,
      regeneratePrompt: (element.props as { regeneratePrompt?: string }).regeneratePrompt,
    }))).toEqual([
      { id: 'message-1', regeneratePrompt: undefined },
      { id: 'message-2', regeneratePrompt: undefined },
      { id: 'message-3', regeneratePrompt: undefined },
      { id: 'message-4', regeneratePrompt: 'first prompt' },
      { id: 'message-5', regeneratePrompt: 'first prompt' },
      { id: 'message-6', regeneratePrompt: undefined },
      { id: 'message-7', regeneratePrompt: 'second prompt' },
    ]);
    expect(iterator).toHaveBeenCalledTimes(1);
  });

  it('only mounts the latest message batch and preserves the preceding user prompt', () => {
    const messages = [createMessage('message-1', 'user', 'earlier prompt')];
    for (let index = 2; index <= 91; index += 1) {
      messages.push(createMessage(`message-${index}`, 'assistant', `answer ${index}`));
    }

    const tree = renderChat(messages);
    const messageBubbles = collectMessageBubbles(tree);

    expect(messageBubbles).toHaveLength(80);
    expect((messageBubbles[0].props as { message: ChatMessage }).message.id).toBe('message-12');
    expect((messageBubbles[0].props as { regeneratePrompt?: string }).regeneratePrompt).toBe('earlier prompt');
  });

  it('loads older messages in batches and translates the control', () => {
    const messages = Array.from({ length: 150 }, (_, index) => createMessage(
      `message-${index + 1}`,
      index === 0 ? 'user' : 'assistant',
      `message ${index + 1}`,
    ));

    let tree = renderChat(messages);
    expect(collectMessageBubbles(tree)).toHaveLength(80);
    (findLoadOlderButton(tree).props as { onClick: () => void }).onClick();

    tree = renderChat(messages);
    const loadedBubbles = collectMessageBubbles(tree);
    expect(loadedBubbles).toHaveLength(140);
    expect((loadedBubbles[0].props as { message: ChatMessage }).message.id).toBe('message-11');

    setLocale('en-US');
    tree = renderChat(messages);
    expect(String((findLoadOlderButton(tree).props as { children?: ReactNode }).children))
      .toBe('Load earlier messages (10 remaining)');
  });

  it('loads an older database page without counting it as unread, even if a new answer arrives', () => {
    hooks.effectsEnabled = true;
    hooks.container = scrollContainer();
    const latest = Array.from({ length: 80 }, (_, i) => createMessage(`recent-${i}`, 'assistant', '近期消息'));
    const older = Array.from({ length: 20 }, (_, i) => createMessage(`older-${i}`, 'assistant', '更早的消息'));
    const onLoadEarlier = vi.fn();
    let tree = renderChat(latest, { historyRemaining: 20, onLoadEarlier });
    (findLoadOlderButton(tree).props as { onClick: () => void }).onClick();
    expect(onLoadEarlier).toHaveBeenCalledOnce();
    tree = renderChat(latest, { historyRemaining: 20, historyLoading: true, onLoadEarlier });
    expect((findLoadOlderButton(tree).props as { disabled: boolean }).disabled).toBe(true);
    tree = renderChat([...older, ...latest, createMessage('new', 'assistant', '新回复')], { onLoadEarlier });
    expect(collectMessageBubbles(tree)).toHaveLength(101);
    expect(collectElements(tree).some((node) => (node.props as { 'aria-label'?: string })['aria-label'] === '回到最新消息，1 条未读')).toBe(true);
  });

  it('shows earlier messages in the panel while estimating usage with just the live conversation', () => {
    const live = createMessage('live', 'assistant', '近期回复');
    const old = createMessage('old', 'assistant', '更早的回复');
    preparePanel([live]);
    hooks.panelState.chatHistoryPage = { conversationId: live.conversationId, oldest: { id: old.id, sequence: 0 },
      remaining: 0, messages: [old], loading: false };
    const tree = renderPanel();
    expect(panelChild<ComponentProps<typeof ChatMessages>>(tree, ChatMessages).messages).toEqual([old, live]);
    expect(hooks.estimateUsage).toHaveBeenCalledWith([live], undefined, null);
  });

  it('resets the scroll window on conversation switches, including when switching back', () => {
    const makeConversation = (conversationId: string) => Array.from(
      { length: 150 },
      (_, index) => createMessage(
        `${conversationId}-${index + 1}`,
        index === 0 ? 'user' : 'assistant',
        `message ${index + 1}`,
        conversationId,
      ),
    );
    const firstConversation = makeConversation('conversation-a');
    const secondConversation = makeConversation('conversation-b');

    let tree = renderChat(firstConversation);
    (findLoadOlderButton(tree).props as { onClick: () => void }).onClick();
    tree = renderChat(firstConversation);
    expect(collectMessageBubbles(tree)).toHaveLength(140);

    const container = findMessagesContainer(tree);
    (container.props as { onScroll: (event: unknown) => void }).onScroll({
      currentTarget: { scrollHeight: 2_000, scrollTop: 200, clientHeight: 400 },
    });
    tree = renderChat(firstConversation);
    expect(collectElements(tree).some((element) => (
      element.type === 'button'
      && String((element.props as { className?: string }).className).includes('absolute bottom-3')
    ))).toBe(true);

    tree = renderChat(secondConversation);
    expect(collectMessageBubbles(tree)).toHaveLength(80);
    expect(collectElements(tree).some((element) => (
      element.type === 'button'
      && String((element.props as { className?: string }).className).includes('absolute bottom-3')
    ))).toBe(false);

    tree = renderChat(firstConversation);
    expect(collectMessageBubbles(tree)).toHaveLength(80);
  });

  it('keeps the visible top message anchored when new messages arrive away from the bottom', () => {
    const messages = Array.from({ length: 100 }, (_, index) => createMessage(
      `message-${index + 1}`,
      index === 0 ? 'user' : 'assistant',
      `message ${index + 1}`,
    ));
    let tree = renderChat(messages);
    const firstVisibleId = (
      collectMessageBubbles(tree)[0].props as { message: ChatMessage }
    ).message.id;

    const container = findMessagesContainer(tree);
    (container.props as { onScroll: (event: unknown) => void }).onScroll({
      currentTarget: { scrollHeight: 2_000, scrollTop: 200, clientHeight: 400 },
    });
    const withNewMessage = [
      ...messages,
      createMessage('message-101', 'assistant', 'new answer'),
    ];
    tree = renderChat(withNewMessage);
    const visible = collectMessageBubbles(tree);
    expect((visible[0].props as { message: ChatMessage }).message.id).toBe(firstVisibleId);
    expect(visible).toHaveLength(81);
  });

  it.each([
    [{}, 'smooth'],
    [{ appearanceMotion: 'reduced' }, 'instant'],
    [{ performanceMode: '' }, 'instant'],
  ] as const)('reuses scroll state and respects the current motion preference %j', (dataset, behavior) => {
    vi.stubGlobal('document', { documentElement: { dataset } });
    hooks.effectsEnabled = true;
    const container = scrollContainer();
    hooks.container = container;
    const messages = [createMessage('m1', 'user', 'prompt')];
    const tree = renderChat(messages);
    flushFrames();
    const scroll = (findMessagesContainer(tree).props as { onScroll: (event: unknown) => void }).onScroll;
    container.scrollTop = 120;
    scroll({ currentTarget: container });
    expect(hooks.dirty).toBe(true);
    hooks.dirty = false;
    container.scrollTop = 150;
    scroll({ currentTarget: container });
    expect(hooks.dirty).toBe(false);
    renderChat(messages, { scrollRequest: { conversationId: 'conversation-1', sequence: 1 } });
    expect(container.scrollTo).toHaveBeenCalledWith({ top: container.scrollHeight, behavior });
  });

  it('keeps historical reading during streaming and follows only an explicit latest request', () => {
    hooks.effectsEnabled = true;
    const container = scrollContainer();
    hooks.container = container;
    const messages = [createMessage('m1', 'user', 'prompt'), createMessage('m2', 'assistant', 'part')];
    let tree = renderChat(messages);
    flushFrames();
    container.scrollTop = 200;
    (findMessagesContainer(tree).props as { onScroll: (event: unknown) => void }).onScroll({ currentTarget: container });
    renderChat(messages);
    const streamed = [messages[0], { ...messages[1], content: 'part two' }];
    tree = renderChat(streamed);
    flushFrames();
    expect(container.scrollTop).toBe(200);
    expect(container.scrollTo).not.toHaveBeenCalled();
    expect(collectElements(tree).some((element) => String((element.props as { 'aria-label'?: string })['aria-label']).includes('1 条未读'))).toBe(true);
    tree = renderChat(streamed, { scrollRequest: { conversationId: 'conversation-1', sequence: 1 } });
    flushFrames();
    expect(container.scrollTo).toHaveBeenCalledOnce();
    expect(container.scrollTop).toBe(container.scrollHeight);
    expect(collectElements(tree).some((element) => String((element.props as { className?: string }).className).includes('absolute bottom-3'))).toBe(false);
  });

  it('cancels old scroll frames across conversation changes and drops requests for another conversation', () => {
    hooks.effectsEnabled = true;
    hooks.container = scrollContainer();
    const first = [createMessage('a', 'assistant', 'first', 'a')];
    renderChat(first, { conversationId: 'a' });
    const oldFrame = [...frames.values()][0];
    const secondContainer = scrollContainer();
    hooks.container = secondContainer;
    renderChat([], { conversationId: 'b', scrollRequest: { conversationId: 'a', sequence: 1 } });
    secondContainer.scrollTop = 123;
    oldFrame(0);
    expect(secondContainer.scrollTop).toBe(123);
    expect(secondContainer.scrollTo).not.toHaveBeenCalled();
    renderChat(first, { conversationId: 'a', scrollRequest: { conversationId: 'a', sequence: 1 } });
    expect(secondContainer.scrollTo).not.toHaveBeenCalled();
  });

  it('binds requests to an empty conversation and cancels pending work on unmount', () => {
    hooks.effectsEnabled = true;
    const container = scrollContainer();
    hooks.container = container;
    renderChat([], { conversationId: 'empty', scrollRequest: { conversationId: 'empty', sequence: 1 } });
    expect(container.scrollTo).toHaveBeenCalledOnce();
    expect(frames.size).toBe(1);
    hooks.effects.forEach((effect) => effect?.cleanup?.());
    expect(frames.size).toBe(0);
  });

  it('typing leaves historical message identity and image parsing/preview preparation unchanged', () => {
    const history = [createMessage('m1', 'user', 'history'), createMessage('m2', 'assistant', 'answer')];
    const parse = preparePanel(history);
    let tree = renderPanel();
    const previousMessages = panelChild<ComponentProps<typeof ChatMessages>>(tree, ChatMessages).messages;
    parse.mockClear();
    vi.mocked(chatImages.prepareChatImagePreviews).mockClear();
    panelChild<{ onInputChange: (value: string) => void }>(tree, 'chat-input').onInputChange('中文草稿');
    tree = renderPanel();
    expect(panelChild<ComponentProps<typeof ChatMessages>>(tree, ChatMessages).messages).toBe(previousMessages);
    expect(parse.mock.calls.map(([content]) => content)).toEqual(['中文草稿']);
    expect(chatImages.prepareChatImagePreviews).not.toHaveBeenCalled();

    parse.mockClear();
    hooks.panelState = { ...hooks.panelState, messages: [history[0], { ...history[1], content: 'answer continued' }] };
    renderPanel();
    expect(parse.mock.calls.map(([content]) => content)).toEqual(['answer continued']);
    expect(chatImages.prepareChatImagePreviews).not.toHaveBeenCalled();
    hooks.panelState = { ...hooks.panelState, chatImageDrafts: { 'conversation-1': [
      { fileName: 'chat-ref-00000000-0000-0000-0000-000000000000.png', label: 'Image', size: 1 },
    ] } };
    renderPanel();
    expect(chatImages.prepareChatImagePreviews).toHaveBeenLastCalledWith('project', [
      'chat-ref-00000000-0000-0000-0000-000000000000.png',
    ]);
    hooks.panelState = { ...hooks.panelState, chatImageDrafts: {} };
    renderPanel();
    expect(chatImages.prepareChatImagePreviews).toHaveBeenLastCalledWith('project', []);
  });

  it('独立助手跟随项目与主页的模型，未绑定会话的草稿按页面隔离并可恢复', async () => {
    preparePanel([]);
    vi.spyOn(chatWindowService, 'emitAction').mockResolvedValue(undefined);
    vi.spyOn(chatWindowService, 'requestChatMessage').mockResolvedValue(true);
    const consumed = vi.fn();
    const snapshot = (projectId: string | null): ChatStateSnapshot => ({
      conversations: [], activeConversationId: null, messages: [], agentTasks: [], projectId,
      generalModels: [], assistantModelGroups: [], mediaModelOptions: [], nodes: [],
      dramaAssets: { version: 2, characters: [], scenes: [], props: [] }, skillOptions: [],
      composerDraft: '', composerDrafts: {}, panelView: 'chat',
      assistantModelId: `general/${projectId ?? 'home'}`,
      windowFrame: { schemaVersion: 2, sessionId: 'same-window-session', revision: 1, conversationId: null,
        context: { schemaVersion: 2, canvas: null, target: projectId
          ? { schemaVersion: 2, kind: 'project', projectId, projectEpoch: 0, modelGeneration: 1, runtimeEpoch: 'same-runtime' }
          : { schemaVersion: 2, kind: 'global', modelGeneration: 1, catalogRevision: 1, runtimeEpoch: 'same-runtime' } } },
    });
    type Input = { inputValue: string; assistantModelId: string; onInputChange: (value: string) => void; onSend: () => void };
    const render = (detachedSnapshot: ChatStateSnapshot) => {
      renderPanel({ detached: true, detachedSnapshot, onComposerDraftConsumed: consumed });
      flushFrames();
      return panelChild<Input>(renderPanel({ detached: true, detachedSnapshot, onComposerDraftConsumed: consumed }), 'chat-input');
    };
    const first = snapshot('project-a'), second = snapshot('project-b'), home = snapshot(null);
    let input = render(first);
    input.onInputChange('A 页还未确认的草稿');
    expect(render(first).inputValue).toBe('A 页还未确认的草稿');
    input = render(second);
    expect(input.assistantModelId).toBe('general/project-b');
    expect(input.inputValue).toBe('');
    input.onInputChange('B 页自己的草稿');
    expect(render(second).inputValue).toBe('B 页自己的草稿');
    input = render(home);
    expect(input.assistantModelId).toBe('general/home');
    expect(input.inputValue).toBe('');
    input.onInputChange('主页自己的草稿');
    expect(render(first).inputValue).toBe('A 页还未确认的草稿');
    expect(render(second).inputValue).toBe('B 页自己的草稿');
    expect(render(home).inputValue).toBe('主页自己的草稿');
    render(home).onSend();
    await Promise.resolve();
    expect(consumed).toHaveBeenCalledWith({
      draft: '主页自己的草稿', conversationId: null, windowFrame: home.windowFrame,
    });

    // 欢迎建议创建会话的回执也可能晚于主窗口切页，不能把 A 的建议灌给 B。
    const firstTree = renderPanel({ detached: true, detachedSnapshot: first, onComposerDraftConsumed: consumed });
    panelChild<ComponentProps<typeof ChatMessages>>(firstTree, ChatMessages).onExampleClick?.('只属于 A 页的欢迎建议');
    expect(consumed).toHaveBeenCalledWith({
      draft: 'A 页还未确认的草稿', conversationId: null, windowFrame: first.windowFrame,
    });
    const bindConversation = (value: ChatStateSnapshot, id: string): ChatStateSnapshot => ({
      ...value, activeConversationId: id,
      conversations: [{ ...hooks.panelState.conversations[0], id, projectId: value.projectId! }],
      windowFrame: { ...value.windowFrame!, conversationId: id },
    });
    expect(render(bindConversation(second, 'conversation-b')).inputValue).toBe('');
    expect(render(bindConversation(first, 'conversation-a')).inputValue).toBe('只属于 A 页的欢迎建议');
  });

  it('主窗合并重复的 Codex 冷加载，切换会话后旧请求不再锁定菜单或回填失败状态', async () => {
    preparePanel([]);
    let rejectOld!: (reason: Error) => void;
    const pending = new Promise<never>((_, reject) => { rejectOld = reject; });
    hooks.executeManaged.mockResolvedValue([]).mockReturnValueOnce(pending);
    const input = () => panelChild<{
      onRefreshCodex: (force: boolean) => Promise<void>;
      codexRefreshing: boolean;
      codexRefreshFailed: boolean;
    }>(renderPanel(), 'chat-input');
    const first = input().onRefreshCodex(false);
    const second = input().onRefreshCodex(false);
    await Promise.resolve();
    expect(hooks.executeManaged).toHaveBeenCalledTimes(1);
    expect(hooks.executeManaged.mock.calls[0].slice(0, 3)).toEqual([
      { kind: 'refresh_external_agents', preferCache: true }, 'project', 'conversation-1',
    ]);
    expect(input().codexRefreshing).toBe(true);

    const next = { ...hooks.panelState.conversations[0], id: 'conversation-2' };
    hooks.panelState = { ...hooks.panelState, activeConversationId: next.id,
      conversations: [...hooks.panelState.conversations, next] };
    renderPanel();
    await Promise.resolve();
    expect(input().codexRefreshing).toBe(false);
    rejectOld(new Error('旧会话加载失败'));
    await Promise.all([first, second]);
    expect(input().codexRefreshFailed).toBe(false);
    await input().onRefreshCodex(false);
    expect(hooks.executeManaged).toHaveBeenCalledTimes(2);
    expect(hooks.executeManaged.mock.calls[1][2]).toBe(next.id);
  });

  it('独立助手选中快照中的 Codex 模型不重复读取，手动刷新才强制探测', async () => {
    preparePanel([]);
    const selection = { kind: 'codex' as const, modelId: 'astra', effort: 'low', executionFingerprint: 'a'.repeat(64) };
    const snapshot: ChatStateSnapshot = {
      conversations: hooks.panelState.conversations, activeConversationId: 'conversation-1',
      messages: [], agentTasks: [], projectId: 'project', generalModels: [], assistantModelGroups: [],
      mediaModelOptions: [], nodes: [], dramaAssets: { version: 2, characters: [], scenes: [], props: [] },
      skillOptions: [], composerDraft: '', composerDrafts: {}, panelView: 'chat',
      externalAgents: [{ id: 'codex-app-server', name: 'Codex', available: true, authMode: 'chatgpt',
        executionFingerprint: selection.executionFingerprint, capabilities: CODEX_EXTERNAL_CAPABILITIES,
        models: [{ id: 'astra', name: 'Astra', reasoningEfforts: ['low'], defaultReasoningEffort: 'low' }] }],
    };
    const emit = vi.spyOn(chatWindowService, 'emitAction').mockResolvedValue(undefined);
    const request = vi.spyOn(chatWindowService, 'requestManagedChatOperation').mockResolvedValue(snapshot.externalAgents);
    const input = () => panelChild<{
      onCodexChange: (value: typeof selection) => void;
      onRefreshCodex: (force: boolean) => Promise<void>;
      executionSelection: typeof selection;
      codexRefreshing: boolean;
      codexRefreshFailed: boolean;
    }>(renderPanel({ detached: true, detachedSnapshot: snapshot }), 'chat-input');
    input().onCodexChange(selection);
    expect(emit.mock.calls[0][0]).toMatchObject({ type: 'set_execution_selection', selection });
    snapshot.conversations = [{ ...snapshot.conversations[0], executionSelection: selection }];
    expect(input().executionSelection).toEqual(selection);
    await Promise.resolve();
    expect(input().codexRefreshing).toBe(false);
    expect(request).not.toHaveBeenCalled();
    await input().onRefreshCodex(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0].slice(0, 3)).toEqual(['project', 'conversation-1', { kind: 'refresh_external_agents' }]);
    expect(hooks.executeManaged).not.toHaveBeenCalled();

    // 同一身份的设置查询先推送了可用目录，仍未返回的空目录读取不能继续锁住菜单。
    const ready = snapshot.externalAgents!;
    let fail!: () => void;
    request.mockReturnValueOnce(new Promise((_, reject) => { fail = () => reject(new Error('过期查询')); }));
    snapshot.externalAgents = [{ ...ready[0], models: [] }];
    input();
    await Promise.resolve();
    expect(input().codexRefreshing).toBe(true);
    snapshot.externalAgents = ready;
    expect(input().codexRefreshing).toBe(false);
    fail();
    await Promise.resolve();
    expect(input().codexRefreshFailed).toBe(false);
  });

  it('switches between Codex and the project model in the same conversation', () => {
    preparePanel([createMessage('m1', 'user', '继续')]);
    hooks.effectsEnabled = false;
    const updateConversation = vi.fn();
    const updateProjectSettings = vi.fn();
    hooks.panelState = { ...hooks.panelState, updateConversation, updateProjectSettings };
    const selection = { kind: 'codex' as const, modelId: 'astra', effort: 'low', executionFingerprint: 'a'.repeat(64) };
    const input = () => panelChild<{
      onCodexChange: (value: typeof selection) => void;
      onAssistantModelChange: (modelId: string) => void;
    }>(renderPanel(), 'chat-input');
    input().onCodexChange(selection);
    expect(updateConversation).toHaveBeenCalledWith('conversation-1', { executionSelection: selection });
    expect(updateProjectSettings).not.toHaveBeenCalled();
    hooks.panelState.conversations = [{ ...hooks.panelState.conversations[0], executionSelection: selection }];
    input().onAssistantModelChange('ordinary');
    expect(updateConversation).toHaveBeenLastCalledWith('conversation-1', { executionSelection: { kind: 'single' } });
    expect(updateProjectSettings).toHaveBeenCalledWith({ defaultModels: { text: 'ordinary' } });
  });

  it('只隐藏文本节点分类时，内嵌对话输入框显示当前型号和手填窗口', async () => {
    preparePanel([createMessage('m1', 'user', '核对选中项')]);
    hooks.effectsEnabled = false;
    const { buildChatModelCatalog } = await vi.importActual<typeof import('../../src/services/chat/detachedChatSyncController')>(
      '../../src/services/chat/detachedChatSyncController',
    );
    const id = 'apimart/gpt-5.4';
    const config: AppState['config'] = { ...hooks.panelState.config, assistantModelId: id, providers: {
      apimart: { name: '内置', apiKey: 'fixture', visibleModelCategories: [], selectedModels: [
        { provider: 'apimart', id, name: '项目文本', category: 'text', contextWindow: 42_113 },
      ] },
    } };
    hooks.panelState = { ...hooks.panelState, config };
    hooks.assistantGroups = buildChatModelCatalog({ config, workflows: [] }).assistantModelGroups!;
    const input = panelChild<{ assistantModelId: string; assistantModelGroups: typeof hooks.assistantGroups }>(
      renderPanel(), 'chat-input',
    );
    expect(input.assistantModelId).toBe(id);
    expect(input.assistantModelGroups.flatMap((group) => group.models)).toContainEqual(
      expect.objectContaining({ value: id, contextWindow: 42_113 }),
    );
    expect(hooks.estimateUsage).toHaveBeenLastCalledWith(expect.any(Array), undefined,
      expect.objectContaining({ modelId: id, contextWindow: 42_113 }));
  });

  it('内嵌模型和占用跟随可用的回退连接，恢复原连接后仍使用项目选择', () => {
    preparePanel([createMessage('m1', 'user', '检查回退')]);
    hooks.effectsEnabled = false;
    const app = { id: 'app', name: '同名', category: 'text' as const, modelId: 'm', providerConfigId: 'app', contextWindow: 2_048 };
    const preferred = { ...app, id: 'preferred', providerConfigId: 'original', contextWindow: 42_113 };
    const provider = { name: '应用', baseUrl: 'https://app.example/v1', apiKey: 'fixture' };
    const settings = { defaultModels: { text: 'general/preferred' } };
    for (const available of [false, true, false]) {
      hooks.panelState = { ...hooks.panelState, projects: [{ ...hooks.panelState.projects[0], settings }],
        config: { ...hooks.panelState.config, assistantModelId: 'app', generalModels: [preferred, app],
          providers: { app: provider, ...(available ? { original: provider } : {}) } } };
      const input = panelChild<{ assistantModelId: string }>(renderPanel(), 'chat-input');
      expect(input.assistantModelId).toBe(available ? 'general/preferred' : 'app');
      expect(hooks.estimateUsage).toHaveBeenLastCalledWith(expect.any(Array), undefined, available ? preferred : app);
      expect(settings.defaultModels.text).toBe('general/preferred');
    }
  });

  it.each([false, true])('内置模型的占用估算跟随当前窗口的目录，修改和清空后立即重算 (detached: %s)', (detached) => {
    preparePanel([createMessage('m1', 'user', '检查占用')]);
    hooks.effectsEnabled = false;
    const id = 'apimart/gpt-5.4';
    const groups = (contextWindow?: number): NonNullable<ChatStateSnapshot['assistantModelGroups']> => [{
      id: 'apimart', name: 'APIMart', description: '', models: [
        { value: 'apimart/other', provider: 'apimart', label: '同名', nodeTypes: ['ai-text'], contextWindow: 9999 },
        { value: id, provider: 'apimart', label: '同名', nodeTypes: ['ai-text'], contextWindow },
      ],
    }];
    const snapshot: ChatStateSnapshot = {
      conversations: hooks.panelState.conversations, activeConversationId: 'conversation-1',
      messages: hooks.panelState.messages, agentTasks: [], projectId: 'project', generalModels: [],
      assistantModelId: id, assistantModelGroups: [], mediaModelOptions: [], nodes: [], skillOptions: [],
      dramaAssets: { version: 2, characters: [], scenes: [], props: [] }, composerDraft: '', composerDrafts: {}, panelView: 'chat',
    };
    for (const contextWindow of [17000, 42000, undefined]) {
      hooks.assistantGroups = groups(detached ? 8000 : contextWindow);
      hooks.panelState = { ...hooks.panelState, config: { ...hooks.panelState.config, assistantModelId: id } };
      renderPanel(detached ? { detached, detachedSnapshot: { ...snapshot, assistantModelGroups: groups(contextWindow) } } : {});
      expect(hooks.estimateUsage).toHaveBeenLastCalledWith(expect.any(Array), undefined,
        { modelId: id, name: '同名', contextWindow });
    }
  });

  it.each([false, true])('uses the bound episode model and locks model and bundle controls (detached: %s)', (detached) => {
    preparePanel([createMessage('m1', 'user', '检查目标分集')]);
    hooks.effectsEnabled = false;
    const modelA = { id: 'model-a', name: 'Model A', modelId: 'a', category: 'text' as const,
      providerConfigId: 'test-provider', contextWindow: 8192 };
    const modelB = { id: 'model-b', name: 'Model B', modelId: 'b', category: 'text' as const,
      providerConfigId: 'test-provider', contextWindow: 32768 };
    const updateSettings = vi.fn();
    const updateConfig = vi.fn();
    hooks.panelState = { ...hooks.panelState, currentProjectId: 'episode-a',
      projects: [hooks.panelState.projects[0],
        { id: 'episode-a', parentId: 'project', name: '画布A', createdAt: 1, updatedAt: 1,
          settings: { defaultModels: { text: 'general/model-a' } } },
        { id: 'episode-b', parentId: 'project', name: '目标B', createdAt: 1, updatedAt: 1,
          settings: { defaultModels: { text: 'general/model-b' } } }],
      conversations: [{ ...hooks.panelState.conversations[0], workbenchTarget: { seriesId: 'project', episodeId: 'episode-b' } }],
      config: { ...hooks.panelState.config, generalModels: [modelA, modelB] },
      updateProjectSettings: updateSettings, updateConfig,
    };
    const detachedSnapshot: ChatStateSnapshot = { conversations: hooks.panelState.conversations,
      activeConversationId: 'conversation-1', messages: hooks.panelState.messages, agentTasks: [], projectId: 'episode-a',
      generalModels: [modelA, modelB], assistantModelGroups: [], mediaModelOptions: [], assistantModelId: 'general/model-b',
      nodes: [], dramaAssets: { version: 2, characters: [], scenes: [], props: [] }, skillOptions: [],
      composerDraft: '', composerDrafts: {}, panelView: 'chat' };
    const tree = renderPanel(detached ? { detached, detachedSnapshot } : {});
    const input = panelChild<{ assistantModelId: string; assistantModelDisabled: boolean; assistantModelHint: string;
      onAssistantModelChange: (modelId: string) => void; teamConfiguration: ReactNode }>(tree, 'chat-input');
    expect(input.assistantModelId).toBe('general/model-b');
    expect(input.assistantModelDisabled).toBe(true);
    expect(input.assistantModelHint).toContain('目标分集设置');
    expect(collectElements(input.teamConfiguration).some((element) => element.type === CreationProfilePicker)).toBe(false);
    expect(hooks.estimateUsage).toHaveBeenCalledWith(expect.any(Array), undefined, modelB);
    input.onAssistantModelChange('general/other');
    expect(updateSettings).not.toHaveBeenCalled();
    expect(updateConfig).not.toHaveBeenCalled();
    expect(hooks.panelState.currentProjectId).toBe('episode-a');
  });

  it('sending requests latest only for the submitted conversation and does not pass a streaming scroll callback', () => {
    preparePanel([createMessage('m1', 'user', 'history')]);
    let tree = renderPanel();
    panelChild<{ onInputChange: (value: string) => void }>(tree, 'chat-input').onInputChange('send');
    tree = renderPanel();
    panelChild<{ onSend: () => void }>(tree, 'chat-input').onSend();
    tree = renderPanel();
    expect(hooks.submit).toHaveBeenCalledWith(expect.objectContaining({ content: 'send', conversationId: 'conversation-1' }));
    expect(hooks.submit.mock.calls[0][0]).not.toHaveProperty('onProgress');
    expect(panelChild<ComponentProps<typeof ChatMessages>>(tree, ChatMessages).scrollRequest)
      .toMatchObject({ conversationId: 'conversation-1', sequence: 1 });
  });
});
