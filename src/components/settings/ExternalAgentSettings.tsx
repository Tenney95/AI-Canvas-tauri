import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import {
  ANTIGRAVITY_EXTERNAL_PROVIDER_ID,
  CODEX_EXTERNAL_PROVIDER_ID,
  EXTERNAL_AGENT_METADATA,
  GENERIC_EXTERNAL_AGENT_PROVIDER_IDS,
  type ExternalAgentMetadata,
  type ExternalAgentProviderId,
  type ExternalAgentStatus,
} from '../../types/externalAgent';
import {
  configureAntigravityRuntime,
  configureCodexRuntime,
  configureExternalAgentRuntime,
  getAntigravityAgentStatus,
  getExternalAgentStatus,
  getGenericExternalAgentStatus,
} from '../../services/chat/externalAgents/externalAgentRegistry';
import ExternalAgentConfigDialog from './ExternalAgentConfigDialog';
import { codexExplanation, genericExternalExplanation } from './externalAgentExplanations';

type ExternalAgentFilter = 'all' | 'registered' | 'enabled';

function statusBadge(
  meta: ExternalAgentMetadata,
  status: ExternalAgentStatus | undefined,
  t: (key: string, params?: Record<string, string | number>) => string,
): { label: string; tone: 'success' | 'neutral' } {
  if (!status) return { label: t('检测中'), tone: 'neutral' };
  if (status.available) {
    if (meta.id === CODEX_EXTERNAL_PROVIDER_ID && status.authMode === 'chatgpt' && status.chatgptConnected) {
      return { label: t('已连接 ChatGPT'), tone: 'success' };
    }
    if (meta.id === ANTIGRAVITY_EXTERNAL_PROVIDER_ID && status.authMode !== 'apiKey' && status.accountConnected) {
      return { label: t('已连接 Google'), tone: 'success' };
    }
    return { label: t('可用'), tone: 'success' };
  }
  if (status.registered && !status.enabled) return { label: t('已停用'), tone: 'neutral' };
  return { label: t('未就绪'), tone: 'neutral' };
}

function cardSummary(
  meta: ExternalAgentMetadata,
  status: ExternalAgentStatus | undefined,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (!status) return t('正在读取本机状态…');
  if (meta.id === CODEX_EXTERNAL_PROVIDER_ID) {
    if (status.chatgptConnected && status.accountLabel) return `ChatGPT · ${status.accountLabel}`;
    if (status.configured) return `${status.authMode === 'chatgpt' ? 'ChatGPT' : 'API Key'}${status.version ? ` · v${status.version}` : ''}`;
    return status.registered ? t('已登记 · 待连接账号或 API Key') : t('命令：{command} · 未登记', { command: meta.command });
  }
  if (meta.id === ANTIGRAVITY_EXTERNAL_PROVIDER_ID) {
    if (status.accountConnected && status.accountLabel) return `Google · ${status.accountLabel}`;
    if (status.configured) return `${status.authMode === 'apiKey' ? 'API Key' : 'Google'}${status.version ? ` · v${status.version}` : ''}`;
    return status.registered ? t('已登记 · 待连接账号或 API Key') : t('命令：{command} · 未登记', { command: meta.command });
  }
  if (status.errorCode === 'EXTERNAL_AGENT_RUNTIME_PENDING') {
    return t('命令：{command} · 待启用原生运行时', { command: meta.command });
  }
  if (status.available && status.models.length) {
    return t('{count} 个可用模型 · 复用本机登录', { count: status.models.length });
  }
  if (status.registered) {
    return status.enabled ? t('已登记 · 等待本机 CLI 就绪') : t('已登记 · 当前已停用');
  }
  return t('命令：{command} · 复用本机 CLI 登录', { command: meta.command });
}

async function fetchAllExternalStatuses(): Promise<{
  next: Partial<Record<ExternalAgentProviderId, ExternalAgentStatus>>;
  failedAll: boolean;
}> {
  const queries: Array<Promise<[ExternalAgentProviderId, ExternalAgentStatus | null]>> = [
    getExternalAgentStatus()
      .then((value): [ExternalAgentProviderId, ExternalAgentStatus] => [CODEX_EXTERNAL_PROVIDER_ID, value])
      .catch((): [ExternalAgentProviderId, null] => [CODEX_EXTERNAL_PROVIDER_ID, null]),
    getAntigravityAgentStatus()
      .then((value): [ExternalAgentProviderId, ExternalAgentStatus] => [ANTIGRAVITY_EXTERNAL_PROVIDER_ID, value])
      .catch((): [ExternalAgentProviderId, null] => [ANTIGRAVITY_EXTERNAL_PROVIDER_ID, null]),
    ...GENERIC_EXTERNAL_AGENT_PROVIDER_IDS.map((providerId) =>
      getGenericExternalAgentStatus(providerId)
        .then((value): [ExternalAgentProviderId, ExternalAgentStatus] => [providerId, value])
        .catch((): [ExternalAgentProviderId, null] => [providerId, null]),
    ),
  ];
  const settled = await Promise.all(queries);
  const next: Partial<Record<ExternalAgentProviderId, ExternalAgentStatus>> = {};
  let failedAll = true;
  for (const [providerId, value] of settled) {
    if (value) {
      next[providerId] = value;
      failedAll = false;
    }
  }
  return { next, failedAll };
}

export default function ExternalAgentSettings() {
  const t = useT();
  const [statuses, setStatuses] = useState<Partial<Record<ExternalAgentProviderId, ExternalAgentStatus>>>({});
  const [filter, setFilter] = useState<ExternalAgentFilter>('all');
  const [refreshing, setRefreshing] = useState(true);
  const [togglingId, setTogglingId] = useState<ExternalAgentProviderId | null>(null);
  const [activeConfigId, setActiveConfigId] = useState<ExternalAgentProviderId | null>(null);
  const [error, setError] = useState('');
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const loadAllStatuses = useCallback(async () => {
    setRefreshing(true);
    setError('');
    try {
      const { next, failedAll } = await fetchAllExternalStatuses();
      if (!mountedRef.current) return;
      if (failedAll) setError(t('读取外部执行器状态失败'));
      else setStatuses((prev) => ({ ...prev, ...next }));
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }, [t]);

  useEffect(() => {
    let cancelled = false;
    void fetchAllExternalStatuses()
      .then(({ next, failedAll }) => {
        if (cancelled) return;
        if (failedAll) setError(t('读取外部执行器状态失败'));
        else setStatuses((prev) => ({ ...prev, ...next }));
      })
      .finally(() => {
        if (!cancelled) setRefreshing(false);
      });
    return () => { cancelled = true; };
  }, [t]);

  const handleStatusChange = useCallback((providerId: ExternalAgentProviderId, next: ExternalAgentStatus) => {
    setStatuses((prev) => ({ ...prev, [providerId]: next }));
  }, []);

  const toggleEnabled = async (meta: ExternalAgentMetadata) => {
    const current = statuses[meta.id];
    if (!current || togglingId) return;
    setTogglingId(meta.id);
    setError('');
    try {
      const next = meta.id === CODEX_EXTERNAL_PROVIDER_ID
        ? await configureCodexRuntime(!current.enabled)
        : meta.id === ANTIGRAVITY_EXTERNAL_PROVIDER_ID
          ? await configureAntigravityRuntime(!current.enabled)
          : await configureExternalAgentRuntime(meta.id, !current.enabled);
      handleStatusChange(meta.id, next);
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : undefined;
      setError(t(meta.id === CODEX_EXTERNAL_PROVIDER_ID ? codexExplanation(code) : genericExternalExplanation(code)));
    } finally {
      setTogglingId(null);
    }
  };

  const readyCount = useMemo(
    () => EXTERNAL_AGENT_METADATA.filter((item) => statuses[item.id]?.available).length,
    [statuses],
  );
  const visibleItems = useMemo(() => EXTERNAL_AGENT_METADATA.filter((item) => {
    const status = statuses[item.id];
    if (filter === 'registered') return !!status?.registered;
    if (filter === 'enabled') return !!status?.enabled;
    return true;
  }), [filter, statuses]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-canvas-text">{t('外部 Agent')}</h3>
            <span className="ui-badge">{t('{ready}/{total} 已就绪', { ready: readyCount, total: EXTERNAL_AGENT_METADATA.length })}</span>
          </div>
          <p className="ui-hint mt-0.5">{t('在助手底部模型菜单或团队角色中选择已启用的外部 CLI，仅以只读纯文本模式运行。')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="ui-segmented ui-segmented--sm" role="group" aria-label={t('筛选外部 Agent')}>
            {([
              ['all', '全部'],
              ['registered', '已登记'],
              ['enabled', '已启用'],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={`ui-segmented__item${filter === value ? ' is-active' : ''}`}
                aria-pressed={filter === value}
                onClick={() => setFilter(value)}
              >
                {t(label)}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="ui-btn ui-btn--sm"
            disabled={refreshing}
            onClick={() => void loadAllStatuses()}
          >
            <Icon icon={refreshing ? 'mdi:loading' : 'mdi:refresh'} width="14" className={refreshing ? 'animate-spin motion-reduce:animate-none' : undefined} />
            <span>{t('刷新状态')}</span>
          </button>
        </div>
      </div>

      {error && <p role="alert" className="ui-alert ui-alert--danger text-xs">{error}</p>}

      {visibleItems.length === 0 ? (
        <div className="ui-card items-center justify-center gap-2 p-4 text-center">
          <p className="ui-hint">{t('当前筛选条件下没有外部 Agent')}</p>
          <button type="button" className="ui-btn ui-btn--sm" onClick={() => setFilter('all')}>
            {t('查看全部')}
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {visibleItems.map((meta) => {
            const status = statuses[meta.id];
            const badge = statusBadge(meta, status, t);
            const summary = cardSummary(meta, status, t);
            const isToggling = togglingId === meta.id;
            const canToggle = !!status && status.registered
              && (status.enabled || (status.compatible && status.configured))
              && status.errorCode !== 'EXTERNAL_AGENT_RUNTIME_PENDING'
              && status.errorCode !== 'CODEX_DESKTOP_REQUIRED'
              && status.errorCode !== 'ANTIGRAVITY_DESKTOP_REQUIRED'
              && status.errorCode !== 'EXTERNAL_AGENT_DESKTOP_REQUIRED';
            return (
              <article
                key={meta.id}
                aria-label={meta.name}
                className="ui-card gap-2 p-2.5 transition-colors hover:border-brand/45"
              >
                <div className="flex items-start gap-2">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-canvas-border bg-canvas-bg text-[11px] font-semibold text-canvas-text">
                    {meta.badgeText}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <h4 className="truncate text-[13px] font-semibold leading-tight text-canvas-text">{meta.name}</h4>
                      <span className="shrink-0 rounded border border-canvas-border px-1 py-0.5 text-[10px] leading-none text-canvas-text-muted">
                        {meta.protocolLabel}
                      </span>
                    </div>
                    <p className="mt-1 truncate text-xs text-canvas-text-secondary" title={summary}>
                      {summary}
                    </p>
                  </div>
                  <span
                    role="status"
                    className={`shrink-0 ${badge.tone === 'success' ? 'ui-badge ui-badge--success' : 'ui-badge'}`}
                  >
                    {badge.label}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-canvas-border/60 pt-2">
                  <span className="truncate text-[11px] text-canvas-text-muted">
                    {status?.version ? `v${status.version}` : meta.command}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {status?.registered && (
                      <button
                        type="button"
                        className="ui-btn ui-btn--sm ui-btn--ghost"
                        aria-pressed={status.enabled}
                        disabled={isToggling || !canToggle}
                        onClick={() => void toggleEnabled(meta)}
                      >
                        {status.enabled ? t('停用') : t('启用')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="ui-btn ui-btn--sm"
                      onClick={() => setActiveConfigId(meta.id)}
                    >
                      {t('配置')}
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <ExternalAgentConfigDialog
        providerId={activeConfigId}
        status={activeConfigId ? statuses[activeConfigId] ?? null : null}
        onClose={() => setActiveConfigId(null)}
        onStatusChange={handleStatusChange}
      />
    </div>
  );
}
