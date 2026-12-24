import { act, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import EpisodeWorkbench from '../../src/components/canvas/EpisodeWorkbench';
import { setLocale } from '../../src/i18n';
import * as pollManager from '../../src/services/pollManager';
import * as autoResume from '../../src/services/ai/polling/videoAutoResume';
import { useAppStore } from '../../src/store/useAppStore';
import { createHostRenderer, node, nodes, text } from './reactHostRenderer';

vi.mock('../../src/components/shared/ModalOverlay', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children: ReactNode }) => isOpen ? children : null,
}));
vi.mock('../../src/components/shared/Select', () => ({ default: () => null }));

it.each(['legacy', 'native', 'different', 'waiting'])('分集工作台按原视频任务解释查询状态 %s', async (scenario) => {
  setLocale('zh-CN');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const renderer = createHostRenderer();
  const container = node('root');
  const root = renderer.createRoot(container);
  const initial = useAppStore.getInitialState();
  const receipt = { projectId: 'series', nodeId: 'shot', taskId: 'original', attemptId: 'first' };
  const native = scenario === 'native';
  const diagnostic = { kind: 'http', httpStatus: 403 } as const;
  const resume = vi.fn();
  vi.spyOn(pollManager, 'getNativeMediaNodeRecovery').mockReturnValue(native ? 'operation' : undefined);
  vi.spyOn(pollManager, 'getNativeVideoRecoveryDiagnostic').mockReturnValue(native ? diagnostic : undefined);
  const task: pollManager.MediaTaskSnapshot = {
    ...receipt, submitted: true, historyDownloadPending: false, taskType: 'custom-protocol',
    attemptId: scenario === 'different' ? 'second' : receipt.attemptId, mediaFailureDiagnostic: diagnostic,
  };
  vi.spyOn(pollManager, 'getMediaTaskSnapshot').mockReturnValue(native ? [] : [task]);
  vi.spyOn(autoResume, 'isVideoAutoResuming').mockReturnValue(scenario === 'waiting');
  useAppStore.setState({
    ...initial, currentProjectId: receipt.projectId, loadVideoBatches: vi.fn().mockResolvedValue(undefined),
    recoverVideoBatchItem: resume,
    nodes: [{ id: 'shot', type: 'ai-video', position: { x: 0, y: 0 },
      data: { type: 'ai-video', label: '镜头', provider: 'general', mediaTaskState: 'paused' } }],
    videoBatches: { series: [{ projectId: 'series', id: 'batch', createdAt: 1, items: [
      { nodeId: 'shot', label: '镜头', fingerprint: 'input', status: 'paused', message: 'private-url',
        recovery: { state: 'paused', ...(native ? { nativeOperationId: 'operation' } : { receipt }) } },
    ] }] },
  }, true);
  try {
    await act(async () => { renderer.updateContainer(<EpisodeWorkbench />, root, null); });
    const queue = nodes(container).find((item) => item.props['aria-label'] === '查看队列')!;
    await act(async () => { (queue.props.onClick as () => void)(); });
    const result = text(container);
    expect(result).not.toContain('private-url');
    if (scenario === 'waiting') {
      expect(result).toContain('正在自动查询原任务');
      expect(result).not.toMatch(/403|继续查询 \/ 保存|查询已暂停/);
    } else if (scenario === 'different') {
      expect(result).not.toContain('403');
      expect(result).toContain('查询结果与原任务不匹配');
    } else {
      expect(result).toContain('HTTP 403');
      expect(result).toContain('检查账号和任务访问权限');
      expect(result).toContain('继续查询 / 保存');
    }
    expect(resume).not.toHaveBeenCalled();
  } finally {
    await act(async () => { renderer.updateContainer(null, root, null); });
    useAppStore.setState(initial, true);
    vi.restoreAllMocks();
  }
});
