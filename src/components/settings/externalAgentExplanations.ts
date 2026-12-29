export function codexExplanation(code?: string): string {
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

export function genericExternalExplanation(code?: string): string {
  switch (code) {
    case 'EXTERNAL_AGENT_DESKTOP_REQUIRED': return '外部执行器仅在桌面端可用';
    case 'EXTERNAL_AGENT_RUNTIME_PENDING': return '该执行器的原生运行时尚未启用，请完成原生运行时接入后再登记。';
    case 'EXTERNAL_AGENT_NOT_REGISTERED': return '请先登记本机已安装并登录的 CLI 程序';
    case 'EXTERNAL_AGENT_NOT_DETECTED': return '未在本机 PATH 中检测到该 CLI，请先安装或手动选择可执行文件。';
    case 'EXTERNAL_AGENT_REGISTRATION_CANCELLED': return '已取消登记';
    case 'EXTERNAL_AGENT_EXECUTABLE_REJECTED': return '所选文件不是受支持的原生程序或 npm CLI 入口，请重新选择。';
    case 'EXTERNAL_AGENT_DISABLED': return '执行器已停用';
    case 'EXTERNAL_AGENT_IDENTITY_CHANGED': return '程序文件或入口脚本校验摘要已变化，请重新登记。';
    case 'EXTERNAL_AGENT_VERSION_UNSUPPORTED': return '无法识别该 CLI 返回的版本信息，请检查所选程序。';
    case 'EXTERNAL_AGENT_PROTOCOL_INCOMPATIBLE': return '此 CLI 版本的协议与画布安全策略不兼容，请升级后重试。';
    case 'EXTERNAL_AGENT_AUTH_REQUIRED':
    case 'EXTERNAL_AGENT_AUTH_FAILED': return '本机 CLI 尚未完成登录或凭据已失效，请先在终端登录后重试。';
    case 'EXTERNAL_AGENT_TOOL_EVENT_REJECTED': return '该 CLI 尝试调用未授权的本地工具，已按安全策略中止。';
    case 'EXTERNAL_AGENT_TIMEOUT': return 'CLI 响应超时，请检查本机网络和登录状态后重试。';
    default: return '外部执行器操作失败，请检查本机安装、登录与登记状态。';
  }
}
