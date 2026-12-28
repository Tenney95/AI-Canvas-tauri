/**
 * 全屏承载小逻全景查看器，并把截图结果和关闭操作回传给全景节点。
 */
import { memo, useSyncExternalStore } from 'react';
import { PanoramaViewer } from './internal/PanoramaViewer';
import type { AppearanceMode } from '../../../types';
import type { PanoramaCaptureResult } from '../../../types/panorama';
import { useT } from '../../../i18n';
import { installSystemAppearanceListener, resolveAppearanceMode } from '../../../services/appearance/appearanceRuntime';

const getSystemMode = () => resolveAppearanceMode('system');
const getServerMode = () => 'dark' as const;

interface XiaoLuoPanoramaFullscreenProps {
  imageUrl: string;
  theme: AppearanceMode;
  onClose: () => void;
  onCapture: (capture: PanoramaCaptureResult) => void | Promise<void>;
}

function XiaoLuoPanoramaFullscreen({
  imageUrl,
  theme,
  onClose,
  onCapture,
}: XiaoLuoPanoramaFullscreenProps) {
  const t = useT();
  const systemMode = useSyncExternalStore(installSystemAppearanceListener, getSystemMode, getServerMode);
  return (
    <PanoramaViewer
      key={imageUrl}
      imageUrl={imageUrl}
      captureMode="ratio"
      theme={theme === 'system' ? systemMode : theme}
      cornerRadius="6px"
      closeText={t('退出')}
      onClose={onClose}
      onCapture={onCapture}
      className="xiaoluo-panorama-compact nodrag nowheel"
    />
  );
}

export default memo(XiaoLuoPanoramaFullscreen);
