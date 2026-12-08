import { forwardRef, memo, useCallback, useMemo, type KeyboardEvent } from 'react';
import ReferencePreviewBody from '../../shared/ReferencePreviewBody';
import { renderMarkdown } from '../../../utils/renderMarkdown';
import MentionEditor, { type MentionEditorHandle } from './MentionEditor';
import { findPromptChipRanges } from './PromptChipViewer';

interface NodeBodyMentionEditorProps {
  nodeId: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  disabled?: boolean;
  ariaLabel?: string;
  placeholder?: string;
  className?: string;
  onDocumentKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
}

const NodeBodyMentionEditor = forwardRef<MentionEditorHandle, NodeBodyMentionEditorProps>(
  function NodeBodyMentionEditor({ className = '', placeholder = '', onChange, ...props }, ref) {
    const change = useCallback((value: string, previousValue?: string) => {
      if (value !== previousValue) onChange(value);
    }, [onChange]);
    return (
      <MentionEditor
        {...props}
        ref={ref}
        onChange={change}
        placeholder={placeholder}
        documentBody
        portalDropdown
        canSubmit={false}
        submitShortcut="ctrl-enter"
        className={`nodrag nowheel overflow-y-auto [&_.prompt-editor]:min-h-0 [&_.prompt-editor]:max-h-none [&_.prompt-editor]:[font-size:inherit] [&_.prompt-editor]:leading-[inherit] ${className}`}
      />
    );
  },
);

export default NodeBodyMentionEditor;

export function hasNodeBodyMentions(value: string): boolean {
  return value.includes('@') && findPromptChipRanges(value).length > 0;
}

export const NodeBodyPreview = memo(function NodeBodyPreview({ value, markdown = false, className = '' }: {
  value: string;
  markdown?: boolean;
  className?: string;
}) {
  const hasMentions = useMemo(() => hasNodeBodyMentions(value), [value]);
  const html = useMemo(() => markdown && !hasMentions ? renderMarkdown(value) : '', [value, markdown, hasMentions]);
  if (hasMentions) return <ReferencePreviewBody value={value} markdown={markdown} className={className} />;
  if (markdown) return <div className={`markdown-rendered ${className}`} dangerouslySetInnerHTML={{ __html: html }} />;
  return <>{value}</>;
});
