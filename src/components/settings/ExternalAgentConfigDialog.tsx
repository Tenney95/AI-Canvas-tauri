import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import {
  ANTIGRAVITY_EXTERNAL_PROVIDER_ID,
  CODEX_EXTERNAL_PROVIDER_ID,
  CODEX_EXTERNAL_SECRET_KEY,
  getExternalAgentMetadata,
  type ExternalAgentMetadata,
  type ExternalAgentProviderId,
  type ExternalAgentStatus,
  type GenericExternalAgentProviderId,
} from '../../types/externalAgent';
import { copyText } from '../../services/clipboardService';
import { deleteAppSecret, writeAppSecret } from '../../services/providerSecretService';
import {
  configureCodexRuntime,
  configureExternalAgentRuntime,
  getExternalAgentStatus,
  getGenericExternalAgentStatus,
  registerCodexRuntime,
  registerExternalAgentRuntime,
  removeCodexRuntime,
  removeExternalAgentRuntime,
  updateCodexAccount,
} from '../../services/chat/externalAgents/externalAgentRegistry';
import ModalOverlay from '../shared/ModalOverlay';
import PopupCloseButton from '../shared/PopupCloseButton';
import { openExternal } from './providerConnection/providerConnectionShared';
import AntigravityAgentCard from './AntigravityAgentCard';
import { codexExplanation, genericExternalExplanation } from './externalAgentExplanations';

interface CodexConfigBodyProps {
  initialStatus?: ExternalAgentStatus | null;
  onStatusChange?: (status: ExternalAgentStatus) => void;
}

function CodexConfigBody({ initialStatus, onStatusChange }: CodexConfigBodyProps) {
  const t = useT();
  const keyId = useId();
  const [status, setStatus] = useState<ExternalAgentStatus | null>(initialStatus ?? null);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [login, setLogin] = useState<AbortController | null>(null);
  const onStatusChangeRef = useRef(onStatusChange);
  useEffect(() => { onStatusChangeRef.current = onStatusChange; }, [onStatusChange]);

  const applyStatus = useCallback((next: ExternalAgentStatus | null) => {
    setStatus(next);
    if (next) onStatusChangeRef.current?.(next);
  }, []);

  const hasInitialStatus = initialStatus != null;
  useEffect(() => {
    if (hasInitialStatus) return;
    let active = true;
    void getExternalAgentStatus().then((value) => { if (active) applyStatus(value); })
      .catch(() => { if (active) setError(t('读取外部执行器状态失败')); });
    return () => { active = false; };
  }, [applyStatus, hasInitialStatus, t]);
  useEffect(() => () => login?.abort(), [login]);

  const disabled = busy || !status || status.errorCode === 'CODEX_DESKTOP_REQUIRED';
  const usesChatgpt = status?.authMode === 'chatgpt';
  const hasKey = status?.apiKeyConfigured ?? (!usesChatgpt && status?.configured);
  const connected = status?.chatgptConnected;
  const needsRegistration = !status?.registered || !status.compatible;

  const perform = async (action: () => Promise<ExternalAgentStatus>) => {
    if (busy) return;
    setBusy(true); setError('');
    try { applyStatus(await action()); }
    catch (reason) {
      const code = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : undefined;
      setError(t(codexExplanation(code)));
      // 登记成功后拒绝授权、停用后保存失败等情况都需要重新读取实际状态。
      applyStatus(await getExternalAgentStatus().catch(() => null));
    }
    finally { setBusy(false); }
  };

  const ensureRegistration = async () => {
    if (!needsRegistration) return;
    const registration = await registerCodexRuntime(true);
    if (!registration.registered || !registration.compatible) {
      throw new Error(registration.errorCode ?? 'CODEX_NOT_DETECTED');
    }
    applyStatus(registration);
  };

  const switchMode = (mode: 'useApiKey' | 'useChatgpt') => perform(async () => {
    await ensureRegistration();
    return updateCodexAccount(mode);
  });

  const connect = () => perform(async () => {
    const request = new AbortController();
    setLogin(request);
    const cancel = () => {
      void updateCodexAccount('cancel').catch(() => setError(t('未能取消登录，请关闭浏览器中的授权页面。')));
    };
    try {
      await ensureRegistration();
      if (request.signal.aborted) throw new Error('CODEX_CANCELLED');
      request.signal.addEventListener('abort', cancel, { once: true });
      return await updateCodexAccount('login');
    } finally {
      request.signal.removeEventListener('abort', cancel);
      setLogin(null);
    }
  });

  const changeKey = (clear: boolean) => perform(async () => {
    if (status?.enabled && !usesChatgpt) await configureCodexRuntime(false);
    const saved = clear
      ? await deleteAppSecret(CODEX_EXTERNAL_SECRET_KEY)
      : key.trim() && await writeAppSecret(CODEX_EXTERNAL_SECRET_KEY, key.trim());
    if (!saved) throw new Error('secret-update');
    setKey('');
    return getExternalAgentStatus();
  });

  return <section className="space-y-3" aria-label={t('外部执行器')}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="ui-card__title">Codex App Server</h3>
      <span role="status" className={status?.available ? 'ui-badge ui-badge--success' : 'ui-badge'}>
        {status?.available ? (usesChatgpt && connected ? t('已连接 ChatGPT') : t('可用')) : t('未就绪')}
      </span>
    </div>
    <p className="ui-hint">{t('打开助手底部的模型菜单，在 Codex 下选择模型即可续聊。团队任务仍为单次执行，不接管已有的 Codex 桌面对话。')}</p>
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-canvas-text break-all">ChatGPT{connected && status.accountLabel ? ` · ${status.accountLabel}` : ''}</span>
        <button type="button" className="ui-btn ui-btn--link" onClick={() => void openExternal('https://chatgpt.com/settings/usage')}>{t('查看用量')}</button>
      </div>
      {!connected && <p className="ui-hint">{t('首次连接会查找本机 Codex。确认登记后，请在浏览器中授权。授权成功后会切换至 ChatGPT 并启用执行器。')}</p>}
      <p className="ui-hint">{t('任务内容会发送至 OpenAI。ChatGPT 用量受账号套餐限制，额度不足或授权失效时不会自动切换至 API Key。')}</p>
      <div className="flex flex-wrap items-center gap-2">
        {login ? <>
          <span role="status" className="ui-hint">{needsRegistration ? t('正在检测本机 Codex…') : t('请在浏览器中授权…')}</span>
          <button type="button" className="ui-btn ui-btn--sm" onClick={() => login.abort()}>{t('取消登录')}</button>
        </> : <>
          {connected && !usesChatgpt && <button type="button" className="ui-btn ui-btn--sm ui-btn--primary" disabled={disabled}
            onClick={() => void switchMode('useChatgpt')}>{t('切换至 ChatGPT')}</button>}
          <button type="button" className={connected ? 'ui-btn ui-btn--sm' : 'ui-btn ui-btn--sm ui-btn--primary'} disabled={disabled}
            onClick={() => void connect()}>{connected ? t('重新授权') : 'Continue with ChatGPT'}</button>
          {connected && <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" disabled={disabled}
            onClick={() => void perform(() => updateCodexAccount('disconnect'))}>{t('断开连接')}</button>}
        </>}
      </div>
      {status?.revocationUnconfirmed && <p role="alert" className="ui-alert ui-alert--warning text-xs">{t('本机已断开，未能确认远端撤销。请在 ChatGPT 设置中检查授权。')}</p>}
    </div>
    <div className="flex flex-wrap gap-2 items-center justify-between border-t border-canvas-border pt-3">
      <div className="text-xs text-canvas-text-secondary">{t('当前登录方式')} · {status?.configured ? (usesChatgpt ? 'ChatGPT' : 'API Key') : '—'}</div>
      <button type="button" className="ui-btn ui-btn--sm" aria-pressed={status?.enabled ?? false}
        disabled={disabled || !status?.registered || (!status.enabled && (!status.compatible || !status.configured))}
        onClick={() => void perform(() => configureCodexRuntime(!status?.enabled))}>{status?.enabled ? t('停用执行器') : t('启用执行器')}</button>
    </div>
    {status?.errorCode && !error && !busy && !['CODEX_NOT_REGISTERED', 'CODEX_KEY_NOT_CONFIGURED'].includes(status.errorCode)
      && <p className="ui-hint" role="status">{t(codexExplanation(status.errorCode))}</p>}
    {error && <p role="alert" className="ui-alert ui-alert--danger text-xs">{error}</p>}
    <details className="space-y-3">
      <summary className="cursor-pointer text-xs font-medium text-canvas-text-secondary">{t('高级设置 · 本机程序与 API Key')}</summary>
      <dl className="grid grid-cols-2 gap-2 text-xs text-canvas-text-secondary">
        <dt>{t('程序登记')}</dt><dd>{status?.registered ? t('已登记') : t('未登记')}</dd>
        <dt>{t('程序版本')}</dt><dd>{status?.version ?? '—'}</dd>
        <dt>{t('API 凭据')}</dt><dd>{hasKey ? t('已配置') : t('未配置')}</dd>
      </dl>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="ui-btn ui-btn--sm" disabled={disabled} onClick={() => void perform(() => registerCodexRuntime(true))}>{t('自动检测 Codex')}</button>
        <button type="button" className="ui-btn ui-btn--sm" disabled={disabled} onClick={() => void perform(() => registerCodexRuntime())}>{t('选择并登记 Codex')}</button>
        <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" disabled={disabled || !status?.registered} onClick={() => void perform(removeCodexRuntime)}>{t('移除登记')}</button>
      </div>
      <div className="ui-field">
        <label className="ui-label" htmlFor={keyId}>{t('OpenAI API Key')}</label>
        <p className="ui-hint">{t('API Key 模式使用 OpenAI API，可能单独计费，不复用 ChatGPT 订阅额度。')}</p>
        <input id={keyId} className="ui-input" type="password" autoComplete="new-password" maxLength={8192} value={key} disabled={disabled} onChange={(event) => setKey(event.target.value)} />
        <p className="ui-hint">{t('凭据仅保存到本机原生凭据存储，保存后输入框清空。')}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="ui-btn ui-btn--sm ui-btn--primary" disabled={disabled || !key.trim()} onClick={() => void changeKey(false)}>{t('保存凭据')}</button>
        <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" disabled={disabled || !hasKey} onClick={() => void changeKey(true)}>{t('清除凭据')}</button>
        {usesChatgpt && hasKey && <button type="button" className="ui-btn ui-btn--sm" disabled={disabled}
          onClick={() => void switchMode('useApiKey')}>{t('切换至 API Key')}</button>}
      </div>
    </details>
  </section>;
}

interface GenericCliConfigBodyProps {
  meta: ExternalAgentMetadata;
  providerId: GenericExternalAgentProviderId;
  initialStatus?: ExternalAgentStatus | null;
  onStatusChange?: (status: ExternalAgentStatus) => void;
}

function CommandCopyRow({ label, command }: { label: string; command: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);

  const handleCopy = async () => {
    if (await copyText(command)) setCopied(true);
  };

  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-canvas-border bg-canvas-surface px-2.5 py-1.5">
      <div className="min-w-0 flex-1">
        <div className="text-[11px] text-canvas-text-muted">{label}</div>
        <code className="block truncate font-mono text-xs text-canvas-text">{command}</code>
      </div>
      <button
        type="button"
        className="ui-btn ui-btn--sm ui-btn--ghost shrink-0"
        onClick={() => void handleCopy()}
        aria-label={t('复制命令：{command}', { command })}
      >
        <Icon icon={copied ? 'mdi:check' : 'mdi:content-copy'} width="14" />
        <span>{copied ? t('已复制') : t('复制')}</span>
      </button>
    </div>
  );
}

function GenericCliConfigBody({
  meta,
  providerId,
  initialStatus,
  onStatusChange,
}: GenericCliConfigBodyProps) {
  const t = useT();
  const [status, setStatus] = useState<ExternalAgentStatus | null>(initialStatus ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const onStatusChangeRef = useRef(onStatusChange);
  useEffect(() => { onStatusChangeRef.current = onStatusChange; }, [onStatusChange]);

  const applyStatus = useCallback((next: ExternalAgentStatus | null) => {
    setStatus(next);
    if (next) onStatusChangeRef.current?.(next);
  }, []);

  const hasInitialStatus = initialStatus != null;
  useEffect(() => {
    if (hasInitialStatus) return;
    let active = true;
    void getGenericExternalAgentStatus(providerId).then((value) => { if (active) applyStatus(value); })
      .catch(() => { if (active) setError(t('读取外部执行器状态失败')); });
    return () => { active = false; };
  }, [applyStatus, hasInitialStatus, providerId, t]);

  const unavailableDesktop = status?.errorCode === 'EXTERNAL_AGENT_DESKTOP_REQUIRED';
  const runtimePending = status?.errorCode === 'EXTERNAL_AGENT_RUNTIME_PENDING';
  const disabled = busy || !status || unavailableDesktop;

  const perform = async (action: () => Promise<ExternalAgentStatus>) => {
    if (busy) return;
    setBusy(true); setError('');
    try { applyStatus(await action()); }
    catch (reason) {
      const code = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : undefined;
      setError(t(genericExternalExplanation(code)));
      applyStatus(await getGenericExternalAgentStatus(providerId).catch(() => null));
    }
    finally { setBusy(false); }
  };

  return (
    <section className="space-y-3" aria-label={t('{name} 外部执行器', { name: meta.name })}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="ui-card__title">{meta.name}</h3>
          <span className="rounded border border-canvas-border px-1.5 py-0.5 text-[10px] font-medium text-canvas-text-muted">
            {meta.protocolLabel}
          </span>
        </div>
        <span role="status" className={status?.available ? 'ui-badge ui-badge--success' : 'ui-badge'}>
          {status?.available ? t('可用') : t('未就绪')}
        </span>
      </div>

      <p className="ui-hint">
        {t('打开助手底部的模型菜单，在 {name} 下选择模型即可续聊。复用本机 CLI 已登录凭据，团队任务仍为单次执行。', { name: meta.shortName })}
      </p>

      <dl className="grid grid-cols-2 gap-2 rounded-lg border border-canvas-border bg-canvas-bg/40 p-2.5 text-xs text-canvas-text-secondary">
        <dt>{t('程序登记')}</dt><dd className="text-canvas-text">{status?.registered ? t('已登记') : t('未登记')}</dd>
        <dt>{t('程序版本')}</dt><dd className="text-canvas-text">{status?.version ?? '—'}</dd>
        <dt>{t('可用模型')}</dt><dd className="text-canvas-text">{status?.models.length ? t('{count} 个', { count: status.models.length }) : '—'}</dd>
        <dt>{t('凭据方式')}</dt><dd className="text-canvas-text">{t('复用本机 CLI 登录')}</dd>
      </dl>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-canvas-border pt-3">
        <div className="flex flex-wrap gap-2">
          <button type="button" className="ui-btn ui-btn--sm ui-btn--primary" disabled={disabled || runtimePending}
            onClick={() => void perform(() => registerExternalAgentRuntime(providerId, true))}>
            {t('自动检测 {command}', { command: meta.command })}
          </button>
          <button type="button" className="ui-btn ui-btn--sm" disabled={disabled || runtimePending}
            onClick={() => void perform(() => registerExternalAgentRuntime(providerId, false))}>
            {t('选择并登记')}
          </button>
          <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" disabled={disabled || !status?.registered}
            onClick={() => void perform(() => removeExternalAgentRuntime(providerId))}>
            {t('移除登记')}
          </button>
        </div>
        <button type="button" className="ui-btn ui-btn--sm" aria-pressed={status?.enabled ?? false}
          disabled={disabled || runtimePending || !status?.registered || (!status.enabled && (!status.compatible || !status.configured))}
          onClick={() => void perform(() => configureExternalAgentRuntime(providerId, !status?.enabled))}>
          {status?.enabled ? t('停用执行器') : t('启用执行器')}
        </button>
      </div>

      {status?.errorCode && !error && !busy && status.errorCode !== 'EXTERNAL_AGENT_NOT_REGISTERED' && (
        <p className="ui-hint" role="status">{t(genericExternalExplanation(status.errorCode))}</p>
      )}
      {error && <p role="alert" className="ui-alert ui-alert--danger text-xs">{error}</p>}

      <div className="space-y-2 rounded-lg border border-canvas-border bg-canvas-bg/40 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-canvas-text">{t('终端安装与登录')}</span>
          <button type="button" className="ui-btn ui-btn--link" onClick={() => void openExternal(meta.docsUrl)}>
            {t('查看官方文档')}
          </button>
        </div>
        <p className="ui-hint">{t('请先在终端安装并登录该 CLI，再点击上方「自动检测」。')}</p>
        {meta.loginHint && <p className="ui-hint">{t(meta.loginHint)}</p>}
        {meta.installCommand && <CommandCopyRow label={t('安装命令')} command={meta.installCommand} />}
        {meta.loginCommand && <CommandCopyRow label={t('登录命令')} command={meta.loginCommand} />}
        {meta.altLoginCommand && <CommandCopyRow label={t('图片二维码登录（旧版终端乱码时使用）')} command={meta.altLoginCommand} />}
      </div>

      <p className="ui-hint">
        {t('安全边界：画布仅以只读纯文本模式调用外部 CLI，禁止其访问本地文件或执行系统命令；Windows 同时支持原生程序与 npm CLI（自动锁定 node.exe 与入口脚本双校验）。')}
      </p>
    </section>
  );
}

export interface ExternalAgentConfigDialogProps {
  providerId: ExternalAgentProviderId | null;
  status: ExternalAgentStatus | null;
  onClose: () => void;
  onStatusChange: (providerId: ExternalAgentProviderId, status: ExternalAgentStatus) => void;
}

export default function ExternalAgentConfigDialog({
  providerId,
  status,
  onClose,
  onStatusChange,
}: ExternalAgentConfigDialogProps) {
  const t = useT();
  if (!providerId) return null;
  const meta = getExternalAgentMetadata(providerId);

  return (
    <ModalOverlay
      isOpen
      onClose={onClose}
      ariaLabel={t('配置 {name}', { name: meta.name })}
      className="w-[min(560px,92vw)] max-h-[86vh] rounded-2xl settings-modal-shell ui-dialog-surface border ring-1 ring-black/5 shadow-2xl"
      zIndex={300}
    >
      <header className="ui-card__header shrink-0">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-canvas-border bg-canvas-bg text-[11px] font-semibold text-canvas-text">
          {meta.badgeText}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="ui-card__title truncate">{meta.name}</h2>
          <p className="ui-card__desc truncate">{meta.protocolLabel} · {meta.command}</p>
        </div>
        <PopupCloseButton ariaLabel={t('关闭')} onClick={onClose} />
      </header>
      <div className="ui-scroll min-h-0 flex-auto p-3">
        {providerId === CODEX_EXTERNAL_PROVIDER_ID ? (
          <CodexConfigBody
            initialStatus={status}
            onStatusChange={(next) => onStatusChange(CODEX_EXTERNAL_PROVIDER_ID, next)}
          />
        ) : providerId === ANTIGRAVITY_EXTERNAL_PROVIDER_ID ? (
          <AntigravityAgentCard
            embedded
            initialStatus={status}
            onStatusChange={(next) => onStatusChange(ANTIGRAVITY_EXTERNAL_PROVIDER_ID, next)}
          />
        ) : (
          <GenericCliConfigBody
            key={providerId}
            meta={meta}
            providerId={providerId}
            initialStatus={status}
            onStatusChange={(next) => onStatusChange(providerId, next)}
          />
        )}
      </div>
    </ModalOverlay>
  );
}
