import type { AppState } from '../../store/useAppStore';
import { findMediaModelOption } from '../ai/modelCatalog';

/** 审批前和选模后使用同一规则，自定义 API 与云工作流保留各自的缺省值。 */
export function usesProjectVideoDefaults(
  modelRef: string | undefined,
  { config, workflows }: Pick<AppState, 'config' | 'workflows'>,
): boolean {
  if (!modelRef) return true;
  const model = findMediaModelOption(modelRef, config.generalModels, config, workflows);
  if (!model) return true;
  if (model.provider === 'general') return !!model.workflowId;
  return !['runninghubwf', 'runninghub', 'workflow-api'].includes(model.provider);
}
