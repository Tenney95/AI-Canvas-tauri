import { useEffect, useId, useState } from 'react';
import { useT } from '../../i18n';
import { CODEX_EXTERNAL_SECRET_KEY, type ExternalAgentStatus } from '../../types/externalAgent';
import { deleteAppSecret, writeAppSecret } from '../../services/providerSecretService';
import {
  configureCodexRuntime, getExternalAgentStatus, registerCodexRuntime, removeCodexRuntime, updateCodexAccount,
} from '../../services/chat/externalAgents/externalAgentRegistry';
import { openExternal } from './providerConnection/providerConnectionShared';

function explanation(code?: string): string {
  switch (code) {
    case 'CODEX_DESKTOP_REQUIRED': return '外部执行器仅在桌面端可用';
    case 'CODEX_NOT_REGISTERED': return '请先登记你信任的 Codex 程序';
    case 'CODEX_KEY_NOT_CONFIGURED': return '请保存用于本次外部执行器的 OpenAI API 凭据';
    case 'CODEX_DISABLED': return '执行器已停用';
    case 'CODEX_IDENTITY_CHANGED': return '程序或凭据身份已变化，请重新登记并确认团队配置';
    case 'CODEX_VERSION_UNSUPPORTED': return '无法识别 Codex 返回的版本信息，请检查所选程序。';
    case 'CODEX_PROTOCOL_INCOMPATIBLE': return '此 Codex 程序的协议或安全配置与画布不兼容，请选择其他 Codex 程序。';
    case 'CODEX_NOT_DETECTED': return '未检测到本机 Codex，请在高级设置中手动选择程序。';
    case 'CODEX_REGISTRATION_CANCELLED': return '已取消登记';
    case 'CODEX_EXECUTABLE_REJECTED': return '请选择原生 Codex 可执行文件，不能使用命令脚本或链接';
    case 'CODEX_CANCELLED': return '已取消登录';
    case 'CODEX_SECRET_UNAVAILABLE': return '无法访问本机凭据存储，请检查系统设置。';
    case 'CODEX_OAUTH_BROWSER': return '无法打开浏览器，请检查默认浏览器后重试。';
    case 'CODEX_OAUTH_TIMEOUT': return '登录超时，请重新登录。';
    case 'CODEX_OAUTH_DENIED': return 'ChatGPT 授权被拒绝。';
    case 'CODEX_OAUTH_INVALID': return '无法验证登录结果，请核对账号后重试。';
    case 'CODEX_OAUTH_SCOPE': return 'ChatGPT 未授予所需权限，请重新授权。';
    case 'CODEX_OAUTH_EXPIRED': return 'ChatGPT 授权已过期，请重新授权。';
    case 'CODEX_OAUTH_NETWORK': return '无法连接 ChatGPT，请检查网络后重试。';
    case 'CODEX_OAUTH_CLIENT': return 'ChatGPT 未接受此应用的登录请求。';
    case 'CODEX_OAUTH_BUSY': return '已有登录请求，请等待或取消登录。';
    case 'CODEX_ACCOUNT_REQUIRED': return '请连接 ChatGPT 账号。';
    default: return '外部执行器操作失败，请检查程序登记与凭据状态。';
  }
}

export default function ExternalAgentSettings() {
  const t = useT();
  const keyId = useId();
  const [status, setStatus] = useState<ExternalAgentStatus | null>(null);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [login, setLogin] = useState<AbortController | null>(null);
  useEffect(() => {
    let active = true;
    void getExternalAgentStatus().then((value) => { if (active) setStatus(value); })
      .catch(() => { if (active) setError(t('读取外部执行器状态失败')); });
    return () => { active = false; };
  }, [t]);
  useEffect(() => () => login?.abort(), [login]);

  const disabled = busy || !status || status.errorCode === 'CODEX_DESKTOP_REQUIRED';
  const usesChatgpt = status?.authMode === 'chatgpt';
  const hasKey = status?.apiKeyConfigured ?? (!usesChatgpt && status?.configured);
  const connected = status?.chatgptConnected;
  const needsRegistration = !status?.registered || !status.compatible;
  const perform = async (action: () => Promise<ExternalAgentStatus>) => {
    if (busy) return;
    setBusy(true); setError('');
    try { setStatus(await action()); }
    catch (reason) {
      const code = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : undefined;
      setError(t(explanation(code)));
      // 登记成功后拒绝授权、停用后保存失败等情况都需要重新读取实际状态。
      setStatus(await getExternalAgentStatus().catch(() => null));
    }
    finally { setBusy(false); }
  };
  const ensureRegistration = async () => {
    if (!needsRegistration) return;
    const registration = await registerCodexRuntime(true);
    if (!registration.registered || !registration.compatible) throw new Error(registration.errorCode ?? 'CODEX_NOT_DETECTED');
    setStatus(registration);
  };
  const switchMode = (mode: 'useApiKey' | 'useChatgpt') => perform(async () => {
    await ensureRegistration();
    return updateCodexAccount(mode);
  });
  const connect = () => perform(async () => {
    const request = new AbortController();
    setLogin(request);
    const cancel = () => { void updateCodexAccount('cancel').catch(() => setError(t('未能取消登录，请关闭浏览器中的授权页面。'))); };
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

  return <section className="ui-card p-3 space-y-3" aria-label={t('外部执行器')}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="ui-card__title">Codex App Server</h3>
      <span role="status" className={status?.available ? 'ui-badge ui-badge--success' : 'ui-badge'}>
        {status?.available ? (usesChatgpt && connected ? t('已连接 ChatGPT') : t('可用')) : t('未就绪')}
      </span>
    </div>
    <p className="ui-hint">{t('打开助手底部的模型菜单，在 Codex 下选择模型即可续聊。团队任务仍为单次执行，不接管已有的 Codex 桌面对话。')}</p>
    <div className="ui-alert ui-alert--warning text-xs" role="note">
      {t('请只登记信任的本机程序。它以当前用户权限运行，摘要登记不构成系统沙箱。')}
    </div>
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
      && <p className="ui-hint" role="status">{t(explanation(status.errorCode))}</p>}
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
