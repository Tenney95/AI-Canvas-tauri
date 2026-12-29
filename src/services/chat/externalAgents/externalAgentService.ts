import {
  ANTIGRAVITY_EXTERNAL_PROVIDER_ID, CODEX_EXTERNAL_PROVIDER_ID,
  isGenericExternalAgentProviderId,
  type ExternalAgentExecutionInput, type ExternalAgentResult,
} from '../../../types/externalAgent';
import { executeAntigravityAcp } from './antigravityAcpAdapter';
import { executeCodexAppServer, ExternalAgentExecutionError } from './codexAppServerAdapter';
import { executeGenericExternalAgent } from './externalAgentAdapter';

export {
  configureExternalAgentRuntime, getAllExternalAgentCatalogs, getAntigravityAgentCatalog, getAntigravityAgentStatus,
  getExternalAgentCatalog, getExternalAgentCatalogByProvider, getExternalAgentCatalogSnapshot, getExternalAgentStatus,
  getExternalAgentStatusByProvider, getGenericExternalAgentCatalog, getGenericExternalAgentStatus,
  readExternalAgentCatalog, registerExternalAgentRuntime, removeExternalAgentRuntime,
  subscribeExternalAgentCatalog, unavailableGenericExternalAgentStatus,
} from './externalAgentRegistry';
export { ExternalAgentExecutionError } from './codexAppServerAdapter';

/** 团队 Runtime 的执行入口；主窗口仍独占任务、产物和正式写回。 */
export function executeExternalAgent(input: ExternalAgentExecutionInput): Promise<ExternalAgentResult> {
  if (input.providerId === CODEX_EXTERNAL_PROVIDER_ID) return executeCodexAppServer(input);
  if (input.providerId === ANTIGRAVITY_EXTERNAL_PROVIDER_ID) return executeAntigravityAcp(input);
  if (isGenericExternalAgentProviderId(input.providerId)) return executeGenericExternalAgent(input);
  return Promise.reject(new ExternalAgentExecutionError('CODEX_PROVIDER_UNSUPPORTED', true));
}
