import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useT, type t as translate } from '../../../i18n';
import { CODEX_EXTERNAL_PROVIDER_ID, type ExternalAgentDescriptor } from '../../../types/externalAgent';
import {
  codexTextGroup, codexTextOption, isCodexTextRef, makeCodexTextRef, parseCodexTextRef,
} from '../../../services/ai/codexTextModel';
import {
  getExternalAgentCatalog, getExternalAgentCatalogSnapshot, subscribeExternalAgentCatalog,
} from '../../../services/chat/externalAgents/externalAgentRegistry';
import { isTauriEnv } from '../../../services/fs/core';

export function codexEffortLabel(effort: string, t: typeof translate): string {
  switch (effort) {
    case 'low': return t('低（Low）');
    case 'medium': return t('中（Medium）');
    case 'high': return t('高（High）');
    case 'xhigh': return t('超高（Extra high）');
    case 'max': return 'Max';
    case 'ultra': return 'Ultra';
    case 'persistent': return 'Persistent';
    default: return effort;
  }
}

interface TextCatalogOptions {
  enabled?: boolean;
  active: boolean;
  value?: string;
  catalog?: ExternalAgentDescriptor[];
  onRefresh?: (force: boolean) => void | Promise<void>;
}

const noSubscription = () => () => {};
const noSnapshot = () => undefined;

/** 业务文本模型共享公开目录。独立窗只能消费主窗快照，不探测本机执行器。 */
export function useCodexTextModels({ enabled = true, active, value, catalog, onRefresh }: TextCatalogOptions) {
  const t = useT();
  const remote = catalog !== undefined;
  const visible = enabled && (remote || (typeof window !== 'undefined' && isTauriEnv()
    && !new URLSearchParams(window.location?.search).get('view')));
  const bound = enabled && isCodexTextRef(value);
  const subscribe = visible && !remote && (active || bound);
  const local = useSyncExternalStore(
    subscribe ? subscribeExternalAgentCatalog : noSubscription,
    subscribe ? getExternalAgentCatalogSnapshot : noSnapshot,
    noSnapshot,
  );
  const provider = visible ? (catalog ?? local)?.find((item) => item.id === CODEX_EXTERNAL_PROVIDER_ID) : undefined;
  const group = useMemo(() => codexTextGroup(provider, value), [provider, value]);
  const ready = group.models.length > 0;
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const refreshHost = useRef(onRefresh);
  useLayoutEffect(() => { refreshHost.current = onRefresh; }, [onRefresh]);
  const refresh = useCallback(async (force: boolean) => {
    setLoading(true);
    setFailed(false);
    try {
      if (remote) await refreshHost.current?.(force);
      else await getExternalAgentCatalog(force);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [remote]);
  const needsCatalog = visible && !ready && provider?.available !== false && (active || (bound && !provider));
  useEffect(() => {
    if (!needsCatalog) return;
    let cancelled = false;
    queueMicrotask(() => { if (!cancelled) void refresh(false); });
    return () => { cancelled = true; };
  }, [needsCatalog, refresh]);

  const selection = bound && value ? codexTextOption(provider, value) : undefined;
  const parsed = selection && parseCodexTextRef(selection.value);
  const model = parsed && provider?.models.find((item) => item.id === parsed.modelId);
  const effort = parsed && (parsed.effort ?? model?.defaultReasoningEffort);
  const efforts = parsed && model?.reasoningEfforts ? model.reasoningEfforts.map((level) => ({
    value: makeCodexTextRef(parsed.modelId, parsed.executionFingerprint, level),
    label: codexEffortLabel(level, t) + (level === model.defaultReasoningEffort ? ' · ' + t('默认') : ''),
  })) : [];
  const error = failed || Boolean(provider?.modelCatalogError);
  const description = loading ? t('正在刷新 Codex 模型…')
    : error ? ready ? t('刷新失败，正在使用上次的模型列表。') : t('模型列表加载失败，请重新打开菜单重试。')
      : !provider?.available ? t('请在设置里的「外部 Agent」连接 Codex')
        : !ready ? t('没有可用的 Codex 模型，请刷新。') : t('Codex 仅支持文字输入');
  const options = ready ? group.models.map(({ value, label }) => ({ value, label }))
    : [{ value: '__codex_status', label: description, disabled: true }];
  const placeholder = loading ? description : t('请刷新 Codex 连接并重新选择模型');
  return {
    visible, bound, group, selection, options, description, placeholder, ready, loading, error, efforts,
    effortLabel: effort ? codexEffortLabel(effort, t) : t('默认'),
    refresh: () => refresh(true),
    resolve: (ref: string) => codexTextOption(provider, ref),
  };
}
