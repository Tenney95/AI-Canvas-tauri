/**
 * AudioNodeToolbar 音频节点浮动工具栏 + 编辑态支持
 */
import { useT } from '../../../i18n';
import { memo } from 'react';
import { Icon } from '@iconify/react';
import AnimatedButton from '../../shared/AnimatedButton';
import NodeToolbarLayout, { type RenderedToolbarButton } from './toolbar/NodeToolbarLayout';

interface AudioNodeToolbarProps {
  nodeId: string;
  hasAudio: boolean;
  uploadDisabled: boolean;
  isPlaying?: boolean;
  isTranscribing?: boolean;
  isAsrRunning?: boolean;
  /** 本地语音转文本进度百分比（0–100），仅在转写过程中有意义 */
  asrProgress?: number;
  onTogglePlay: (e: React.MouseEvent) => void;
  onTranscribe: () => void;
  onSpeechToText: () => void;
  onUpload: () => void;
  onCopyFile: () => void;
}

function AudioNodeToolbar({
  nodeId,
  hasAudio,
  uploadDisabled,
  isPlaying,
  isTranscribing,
  isAsrRunning,
  asrProgress = 0,
  onTogglePlay,
  onTranscribe,
  onSpeechToText,
  onUpload,
  onCopyFile,
}: AudioNodeToolbarProps) {
  const t = useT();
  const actionMap: Record<string, (e: React.MouseEvent) => void> = {
    togglePlay: (e) => { e.stopPropagation(); onTogglePlay(e); },
    transcribe: (e) => { e.stopPropagation(); onTranscribe(); },
    speechToText: (e) => { e.stopPropagation(); if (!isAsrRunning) onSpeechToText(); },
    copyFile:   (e) => { e.stopPropagation(); onCopyFile(); },
    upload:     (e) => { e.stopPropagation(); onUpload(); },
  };

  const renderTranscribeButton = (key: string) => (
    <AnimatedButton
      key={key}
      className="ftb-btn icon-only"
      data-tooltip={t(isTranscribing ? '正在转录' : '转录音频')}
      aria-label={t(isTranscribing ? '正在转录音频' : '转录音频')}
      disabled={isTranscribing}
      onClick={actionMap.transcribe}
    >
      <Icon
        icon={isTranscribing ? 'mdi:loading' : 'mdi:text-box-search-outline'}
        className={isTranscribing ? 'animate-spin' : undefined}
        width={14}
        height={14}
      />
    </AnimatedButton>
  );
  const renderActionButton = ({ key, label, icon, isPreset, onClick }: RenderedToolbarButton) => {
    if (key === 'togglePlay') {
      return (
        <AnimatedButton key={key} className="ftb-btn icon-only act-toggle-play"
          data-tooltip={t(isPlaying ? '暂停' : '播放')} aria-label={t(isPlaying ? '暂停' : '播放')}
          onClick={onClick}>
          <Icon icon={isPlaying ? 'mdi:pause' : 'mdi:play'} width={14} height={14} />
        </AnimatedButton>
      );
    }

    if (key === 'transcribe') return renderTranscribeButton(key);

    if (key === 'speechToText') {
      const tooltip = isAsrRunning
        ? t('正在识别语音{progress}', { progress: asrProgress > 0 ? ` ${asrProgress}%` : '...' })
        : label;
      return (
        <AnimatedButton key={key} className="ftb-btn icon-only"
          data-tooltip={tooltip}
          aria-label={tooltip}
          disabled={isAsrRunning}
          onClick={onClick}>
          <Icon
            icon={isAsrRunning ? 'mdi:loading' : icon}
            className={isAsrRunning ? 'animate-spin' : undefined}
            width={14}
            height={14}
          />
        </AnimatedButton>
      );
    }

    return (
      <AnimatedButton key={key} type="button" className={`ftb-btn icon-only${isPreset ? ' act-preset' : ''}`}
        data-tooltip={label} aria-label={label}
        disabled={key === 'upload' && uploadDisabled} onClick={onClick}>
        <Icon icon={icon} width={14} height={14} />
      </AnimatedButton>
    );
  };

  return <NodeToolbarLayout nodeId={nodeId} nodeType="ai-audio" uploadOnly={!hasAudio}
    actions={actionMap} renderButton={renderActionButton} />;
}

export default memo(AudioNodeToolbar);
