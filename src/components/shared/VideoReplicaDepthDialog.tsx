import { useEffect, useRef, useState } from 'react';
import { useModelDownload } from '../../hooks/useModelDownload';
import { t } from '../../i18n';
import { bindReplicaDepthDialog, type ReplicaDepthPrompt } from '../../services/plugins/pluginVideoReplicaDepthPrompt';
import { useAppStore } from '../../store/useAppStore';
import ModelDownloadDialog from './ModelDownloadDialog';

/** 独立插件窗口启动后原节点弹窗会卸载。下载属于主窗口，不依赖插件会话继续存活。 */
export default function VideoReplicaDepthDialog() {
  const [prompt, setPrompt] = useState<ReplicaDepthPrompt | null>(null);
  const active = useRef<ReplicaDepthPrompt | null>(null);
  const { isDownloading, progress, download, cancel } = useModelDownload();

  useEffect(() => bindReplicaDepthDialog((next) => {
    if (next && active.current) {
      next.choose('busy');
      return;
    }
    setPrompt(next);
  }), []);

  useEffect(() => {
    if (!prompt) return;
    let current = true;
    void import('@tauri-apps/api/window').then(async ({ getCurrentWindow }) => {
      if (!current) return;
      const main = getCurrentWindow();
      await main.show();
      if (current) await main.unminimize();
      if (current) await main.setFocus();
    }).catch(() => {
      if (current) useAppStore.getState().showToast(t('请在主窗口确认视频深度模型下载'), 'info');
    });
    return () => { current = false; };
  }, [prompt]);

  const confirm = async () => {
    if (!prompt?.choose('download')) return;
    active.current = prompt;
    try {
      // 原生下载在发布模型文件前校验大小和 SHA-256。成功也不恢复旧任务。
      if (await download([prompt.modelName])) {
        useAppStore.getState().showToast(t('视频深度模型已就绪，请再次点击「创建分段节点」'), 'success');
      }
    } catch {
      useAppStore.getState().showToast(t('视频深度模型下载失败，请检查网络和模型存储空间后重试'), 'error');
    } finally {
      active.current = null;
    }
  };

  if (!prompt && !isDownloading) return null;
  return (
    <ModelDownloadDialog type="replicaDepth" zIndex={320}
      showPrompt={!!prompt} showDownloading={isDownloading} progress={progress}
      onCancel={() => prompt ? prompt.choose('cancel') : cancel()}
      onUseReShot={() => prompt?.choose('reshot')}
      onConfirm={() => void confirm()}
    />
  );
}
