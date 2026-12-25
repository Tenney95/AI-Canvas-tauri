import { useState, useSyncExternalStore } from 'react';
import { useT } from '../../../i18n';
import { useAppStore } from '../../../store/useAppStore';
import { discardMediaTask, getMediaTaskSnapshot, subscribeMediaTasks } from '../../../services/pollManager';

interface PluginRecoveryProps {
  projectId: string | null;
  nodeId: string;
  pluginId: string;
  toolId: string;
  busy: boolean;
}

/** 插件只在原工具内继续取回，普通节点的恢复控件没有插件调用授权。 */
export default function PluginMediaRecovery({ projectId, nodeId, pluginId, toolId, busy }: PluginRecoveryProps) {
  const t = useT();
  const showToast = useAppStore((state) => state.showToast);
  const [confirmed, setConfirmed] = useState<string>();
  const getTarget = () => getMediaTaskSnapshot().find((item) => {
    const target = item.mediaContext?.pluginDelivery;
    return item.projectId === projectId && target?.anchorNodeId === nodeId
      && target.pluginId === pluginId && target.toolId === toolId && !item.terminalFailure;
  });
  const task = useSyncExternalStore(subscribeMediaTasks, getTarget, getTarget);
  if (!task || busy || !task.mediaRecoveryState) return null;
  const unknown = !task.submitted || !task.taskId || task.mediaSubmissionUncertain || task.mediaRecoveryState === 'submit_unknown';
  const identity = JSON.stringify([task.projectId, task.nodeId, task.attemptId, task.taskId, task.mediaRecoveryState]);
  const review = () => {
    if (confirmed !== identity || getTarget() !== task || projectId !== useAppStore.getState().currentProjectId) return;
    try {
      if (!discardMediaTask(task)) showToast(t('原媒体任务未能解除占用，请重新核对。'), 'error');
    } catch {
      showToast(t('原媒体任务未能解除占用，请重新核对。'), 'error');
    } finally {
      setConfirmed(undefined);
    }
  };
  return <div className="ui-card nodrag nopan p-2 text-xs text-canvas-text-secondary"
    onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
    <p role="status">{unknown ? t('提交状态未知，请到对应平台核对；应用不会自动重新生成。')
      : t('请用原插件和相同设置继续取回结果。')}</p>
    <details className="mt-1">
      <summary className="cursor-pointer">{t('在平台确认任务结束后解除限制')}</summary>
      <p className="my-2">{t('清除后将无法继续取回。再次生成可能产生新费用。')}</p>
      <label className="flex items-start gap-2">
        <input type="checkbox" checked={confirmed === identity}
          onChange={(event) => setConfirmed(event.target.checked ? identity : undefined)} />
        {t('我已在平台确认任务未提交或已经结束')}
      </label>
      <button type="button" className="ui-btn ui-btn--sm mt-2" onClick={review} disabled={confirmed !== identity}>
        {t('清除本地恢复记录')}
      </button>
    </details>
  </div>;
}
