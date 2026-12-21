import { useMemo, useSyncExternalStore } from 'react';
import type { ComfyWorkflowParameter } from '../../../types/comfyWorkflow';
import { comfyWorkflowParameterKey } from '../../../services/comfyWorkflow/comfyWorkflowParameters';
import { getCloudWorkflowParameterPriority, getCloudWorkflowParameterSemantic, type CloudWorkflowParameterSemantic } from '../../../services/cloudWorkflowParameterControls';

export function getComfyVideoParameterSemantic(field: ComfyWorkflowParameter): CloudWorkflowParameterSemantic {
  if (field.type === 'boolean' || /load(video|image)|videoload|slice|trim|cut|crop/i.test(field.classType)) return 'other';
  // 这类工作流把秒数放在 Primitive 的 value 里，含义写在节点标题上。
  if (field.fieldName === 'value' && typeof field.defaultValue === 'number'
    && /^Primitive(Float|Int)$/i.test(field.classType) && /duration|时长|秒/i.test(field.label.split(' · ')[0])) return 'duration';
  return getCloudWorkflowParameterSemantic(field.fieldName, field.label);
}

// 沿用参数控件的分类，依次选取尺寸、比例、时长、种子、步数和 CFG。
const recommendedPriorities = [0, 1, 2, 7, 3, 5];
function recommendedKeys(fields: readonly ComfyWorkflowParameter[]) {
  const groups = recommendedPriorities.map(() => [] as string[]);
  for (const field of fields) {
    if (field.type === 'boolean') continue;
    const priority = getComfyVideoParameterSemantic(field) === 'duration' ? 2
      : getCloudWorkflowParameterPriority(field.fieldName, field.label);
    const index = recommendedPriorities.indexOf(priority);
    if (index >= 0) groups[index].push(comfyWorkflowParameterKey(field));
  }
  // 先为各类留一个位置，避免多个采样器的同名字段占满面板。
  const first = groups.flatMap((group) => group.slice(0, 1));
  return new Set([...first, ...groups.flatMap((group) => group.slice(1))].slice(0, 6));
}

const changes = new EventTarget();
const temporary = new Map<string, string | null>();

function subscribe(notify: () => void) {
  changes.addEventListener('change', notify);
  window.addEventListener('storage', notify);
  return () => {
    changes.removeEventListener('change', notify);
    window.removeEventListener('storage', notify);
  };
}

function readSelection(key: string) {
  if (temporary.has(key)) return temporary.get(key) ?? null;
  try { return localStorage.getItem(key); } catch { return null; }
}

function resolveSelection(raw: string | null, fields: readonly ComfyWorkflowParameter[]) {
  if (raw) {
    try {
      const saved: unknown = JSON.parse(raw);
      if (Array.isArray(saved) && saved.every((key) => typeof key === 'string')) {
        const selected = new Set(saved);
        const current = fields.map(comfyWorkflowParameterKey).filter((key) => selected.has(key));
        // 空数组是用户主动全部隐藏。旧字段已全部失效时重新推荐。
        if (!saved.length || current.length) return new Set(current);
      }
    } catch { /* 损坏的偏好不影响参数编辑。 */ }
  }
  return recommendedKeys(fields);
}

const noSubscribe = () => () => {};
const emptySnapshot = () => null;

/** 只保存工作流下的参数键，不把显示偏好写入节点或提交值。 */
export function useComfyParameterVisibility(workflowId: string, fields: readonly ComfyWorkflowParameter[]) {
  const key = `ai-canvas:comfy-parameter-visibility:${workflowId}`;
  const raw = useSyncExternalStore(fields.length ? subscribe : noSubscribe,
    () => fields.length ? readSelection(key) : null, emptySnapshot);
  const visibleKeys = useMemo(() => resolveSelection(raw, fields), [raw, fields]);
  const save = (selection: Set<string> | null) => {
    const value = selection ? JSON.stringify([...selection]) : null;
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
      if (localStorage.getItem(key) === value) temporary.delete(key);
      else temporary.set(key, value);
    } catch {
      temporary.set(key, value);
    }
    changes.dispatchEvent(new Event('change'));
  };
  const toggle = (fieldKey: string) => {
    const next = new Set(visibleKeys);
    if (next.has(fieldKey)) next.delete(fieldKey);
    else next.add(fieldKey);
    save(next);
  };
  return { visibleKeys, toggle, showAll: () => save(new Set(fields.map(comfyWorkflowParameterKey))), reset: () => save(null) };
}
