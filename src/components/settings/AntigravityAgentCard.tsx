import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useT } from '../../i18n';
import { ANTIGRAVITY_EXTERNAL_SECRET_KEY, type ExternalAgentStatus } from '../../types/externalAgent';
import { deleteAppSecret, writeAppSecret } from '../../services/providerSecretService';
import {
  configureAntigravityRuntime, getAntigravityAgentStatus, registerAntigravityRuntime,
  removeAntigravityRuntime, updateAntigravityAccount,
} from '../../services/chat/externalAgents/externalAgentRegistry';
import { openExternal } from './providerConnection/providerConnectionShared';

function explanation(code?: string): string {
  switch (code) {
    case 'ANTIGRAVITY_DESKTOP_REQUIRED': return '外部执行器仅在桌面端可用';
    case 'ANTIGRAVITY_NOT_REGISTERED': return '请先登记你信任的 Antigravity CLI（agy）程序';
    case 'ANTIGRAVITY_KEY_NOT_CONFIGURED': return '请保存用于本次外部执行器的 Gemini API 凭据';
    case 'ANTIGRAVITY_DISABLED': return '执行器已停用';
    case 'ANTIGRAVITY_IDENTITY_CHANGED': return '程序或凭据身份已变化，请重新登记并确认团队配置';
    case 'ANTIGRAVITY_VERSION_UNSUPPORTED': return '无法识别 agy 返回的版本信息，请检查所选程序。';
    case 'ANTIGRAVITY_PROTOCOL_INCOMPATIBLE': return '此 agy 程序的 ACP 协议与画布不兼容，请更新或选择其他 agy 程序。';
    case 'ANTIGRAVITY_NOT_DETECTED': return '未检测到本机 agy，请先安装 Antigravity CLI 或在高级设置中手动选择程序。';
    case 'ANTIGRAVITY_REGISTRATION_CANCELLED': return '已取消登记';
    case 'ANTIGRAVITY_EXECUTABLE_REJECTED': return '请选择原生 agy 可执行文件，不能使用命令脚本或链接';
    case 'ANTIGRAVITY_CANCELLED': return '已取消登录';
    case 'ANTIGRAVITY_SECRET_UNAVAILABLE': return '无法访问本机凭据存储，请检查系统设置。';
    case 'ANTIGRAVITY_TIMEOUT': return '登录超时，请重新登录。';
    case 'ANTIGRAVITY_OAUTH_DENIED': return 'Google 授权被拒绝。';
    case 'ANTIGRAVITY_OAUTH_CLIENT': return '此 agy 版本不支持所需的 Google 账号登录方式。';
    case 'ANTIGRAVITY_OAUTH_BUSY': return '已有登录请求，请等待或取消登录。';
    case 'ANTIGRAVITY_ACCOUNT_REQUIRED': return '请连接 Google 账号。';
    case 'ANTIGRAVITY_AUTH_FAILED': return 'API 凭据验证失败，请检查 Gemini API Key。';
    default: return '外部执行器操作失败，请检查程序登记与凭据状态。';
  }
}

export interface AntigravityAgentCardProps {
  embedded?: boolean;
  initialStatus?: ExternalAgentStatus | null;
  onStatusChange?: (status: ExternalAgentStatus) => void;
}

export default function AntigravityAgentCard({
  embedded = false,
  initialStatus,
  onStatusChange,
}: AntigravityAgentCardProps = {}) {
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
    void getAntigravityAgentStatus().then((value) => { if (active) applyStatus(value); })
      .catch(() => { if (active) setError(t('读取外部执行器状态失败')); });
    return () => { active = false; };
  }, [applyStatus, hasInitialStatus, t]);
  useEffect(() => () => login?.abort(), [login]);

  const disabled = busy || !status || status.errorCode === 'ANTIGRAVITY_DESKTOP_REQUIRED';
  const usesGoogle = status?.authMode !== 'apiKey';
  const hasKey = status?.apiKeyConfigured ?? (!usesGoogle && status?.configured);
  const connected = status?.accountConnected;
  const needsRegistration = !status?.registered || !status.compatible;

  const perform = async (action: () => Promise<ExternalAgentStatus>) => {
    if (busy) return;
    setBusy(true); setError('');
    try { applyStatus(await action()); }
    catch (reason) {
      const code = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : undefined;
      setError(t(explanation(code)));
      applyStatus(await getAntigravityAgentStatus().catch(() => null));
    }
    finally { setBusy(false); }
  };

  const ensureRegistration = async () => {
    if (!needsRegistration) return;
    const registration = await registerAntigravityRuntime(true);
    if (!registration.registered || !registration.compatible) {
      throw new Error(registration.errorCode ?? 'ANTIGRAVITY_NOT_DETECTED');
    }
    applyStatus(registration);
  };

  const switchMode = (mode: 'useApiKey' | 'useGoogle') => perform(async () => {
    await ensureRegistration();
    return updateAntigravityAccount(mode);
  });

  const connect = () => perform(async () => {
    const request = new AbortController();
    setLogin(request);
    const cancel = () => { void updateAntigravityAccount('cancel').catch(() => setError(t('未能取消登录，请关闭浏览器中的授权页面。'))); };
    try {
      await ensureRegistration();
      if (request.signal.aborted) throw new Error('ANTIGRAVITY_CANCELLED');
      request.signal.addEventListener('abort', cancel, { once: true });
      return await updateAntigravityAccount('login');
    } finally {
      request.signal.removeEventListener('abort', cancel);
      setLogin(null);
    }
  });

  const changeKey = (clear: boolean) => perform(async () => {
    if (status?.enabled && !usesGoogle) await configureAntigravityRuntime(false);
    const saved = clear
      ? await deleteAppSecret(ANTIGRAVITY_EXTERNAL_SECRET_KEY)
      : key.trim() && await writeAppSecret(ANTIGRAVITY_EXTERNAL_SECRET_KEY, key.trim());
    if (!saved) throw new Error('secret-update');
    setKey('');
    return getAntigravityAgentStatus();
  });

  return <section
    className={embedded ? 'space-y-3' : 'ui-card p-3 space-y-3'}
    aria-label={t('Antigravity 外部执行器')}
  >
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="ui-card__title">Antigravity ACP</h3>
      <span role="status" className={status?.available ? 'ui-badge ui-badge--success' : 'ui-badge'}>
        {status?.available ? (usesGoogle && connected ? t('已连接 Google') : t('可用')) : t('未就绪')}
      </span>
    </div>
    <p className="ui-hint">{t('打开助手底部的模型菜单，在 Antigravity 下选择模型即可续聊。团队任务仍为单次执行，不接管已有的 Antigravity 桌面对话。')}</p>
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-canvas-text break-all">Google{connected && status.accountLabel ? ` · ${status.accountLabel}` : ''}</span>
        <button type="button" className="ui-btn ui-btn--link" onClick={() => void openExternal('https://antigravity.google/docs/plans')}>{t('查看套餐与额度')}</button>
      </div>
      {!connected && <p className="ui-hint">{t('首次连接会查找本机 Antigravity CLI（agy）。确认登记后，请在浏览器中授权。授权成功后会切换至 Google 并启用执行器。')}</p>}
      <p className="ui-hint">{t('任务内容会发送至 Google。Google 账号用量受套餐限制，且与本机 agy CLI 共用系统凭据库；额度不足或授权失效时不会自动切换至 API Key。')}</p>
      <div className="flex flex-wrap items-center gap-2">
        {login ? <>
          <span role="status" className="ui-hint">{needsRegistration ? t('正在检测本机 Antigravity CLI…') : t('请在浏览器中授权…')}</span>
          <button type="button" className="ui-btn ui-btn--sm" onClick={() => login.abort()}>{t('取消登录')}</button>
        </> : <>
          {connected && !usesGoogle && <button type="button" className="ui-btn ui-btn--sm ui-btn--primary" disabled={disabled}
            onClick={() => void switchMode('useGoogle')}>{t('切换至 Google')}</button>}
          <button type="button" className={connected ? 'ui-btn ui-btn--sm' : 'ui-btn ui-btn--sm ui-btn--primary'} disabled={disabled}
            onClick={() => void connect()}>{connected ? t('重新授权') : 'Continue with Google'}</button>
          {connected && <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" disabled={disabled}
            onClick={() => void perform(() => updateAntigravityAccount('disconnect'))}>{t('断开连接')}</button>}
        </>}
      </div>
      {status?.revocationUnconfirmed && <p role="alert" className="ui-alert ui-alert--warning text-xs">{t('本机已断开，未能确认凭据库已完全撤销。请在终端运行 agy logout 或检查 Google 账号授权。')}</p>}
    </div>
    <div className="flex flex-wrap gap-2 items-center justify-between border-t border-canvas-border pt-3">
      <div className="text-xs text-canvas-text-secondary">{t('当前登录方式')} · {status?.configured ? (usesGoogle ? 'Google' : 'API Key') : '—'}</div>
      <button type="button" className="ui-btn ui-btn--sm" aria-pressed={status?.enabled ?? false}
        disabled={disabled || !status?.registered || (!status.enabled && (!status.compatible || !status.configured))}
        onClick={() => void perform(() => configureAntigravityRuntime(!status?.enabled))}>{status?.enabled ? t('停用执行器') : t('启用执行器')}</button>
    </div>
    {status?.errorCode && !error && !busy && !['ANTIGRAVITY_NOT_REGISTERED', 'ANTIGRAVITY_KEY_NOT_CONFIGURED'].includes(status.errorCode)
      && <p className="ui-hint" role="status">{t(explanation(status.errorCode))}</p>}
    {error && <p role="alert" className="ui-alert ui-alert--danger text-xs">{error}</p>}
    <details className="space-y-3">
      <summary className="cursor-pointer text-xs font-medium text-canvas-text-secondary">{t('高级设置 · 本机程序与 API Key')}</summary>
      <p className="ui-hint">
        {t('需安装 Antigravity CLI（agy）而非仅桌面端。可在终端按官方文档安装后点击自动检测。')}{' '}
        <button type="button" className="ui-btn ui-btn--link" onClick={() => void openExternal('https://antigravity.google/docs/getting-started')}>{t('查看安装文档')}</button>
      </p>
      <dl className="grid grid-cols-2 gap-2 text-xs text-canvas-text-secondary">
        <dt>{t('程序登记')}</dt><dd>{status?.registered ? t('已登记') : t('未登记')}</dd>
        <dt>{t('程序版本')}</dt><dd>{status?.version ?? '—'}</dd>
        <dt>{t('API 凭据')}</dt><dd>{hasKey ? t('已配置') : t('未配置')}</dd>
      </dl>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="ui-btn ui-btn--sm" disabled={disabled} onClick={() => void perform(() => registerAntigravityRuntime(true))}>{t('自动检测 agy')}</button>
        <button type="button" className="ui-btn ui-btn--sm" disabled={disabled} onClick={() => void perform(() => registerAntigravityRuntime())}>{t('选择并登记 agy')}</button>
        <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" disabled={disabled || !status?.registered} onClick={() => void perform(removeAntigravityRuntime)}>{t('移除登记')}</button>
      </div>
      <div className="ui-field">
        <label className="ui-label" htmlFor={keyId}>{t('Gemini API Key')}</label>
        <p className="ui-hint">{t('API Key 模式使用 Google AI Studio Gemini API，可能单独计费，不复用 Google 账号订阅额度。')}</p>
        <input id={keyId} className="ui-input" type="password" autoComplete="new-password" maxLength={8192} value={key} disabled={disabled} onChange={(event) => setKey(event.target.value)} />
        <p className="ui-hint">{t('凭据仅保存到本机原生凭据存储，保存后输入框清空。')}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="ui-btn ui-btn--sm ui-btn--primary" disabled={disabled || !key.trim()} onClick={() => void changeKey(false)}>{t('保存凭据')}</button>
        <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" disabled={disabled || !hasKey} onClick={() => void changeKey(true)}>{t('清除凭据')}</button>
        {usesGoogle && hasKey && <button type="button" className="ui-btn ui-btn--sm" disabled={disabled}
          onClick={() => void switchMode('useApiKey')}>{t('切换至 API Key')}</button>}
      </div>
    </details>
  </section>;
}
