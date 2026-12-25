/** MCP发现与派发共用的上下文要求；权限仍由工具authorize决定。 */
import type { ProjectExpectedContext } from '../../types/project';
import type { McpToolCatalogEntry } from '../../types/mcp';
import type { AgentToolDefinition } from '../chat/toolRegistry';
import { isMcpGlobalTool } from './mcpSettingsScope';

export type McpProjectContextRequirement = 'global' | 'project' | 'episode' | 'canvas';

export function isMcpEpisodeContentWrite(name: string): boolean {
  return name === 'episode_update_script' || name === 'episode_update_outline' || name === 'episode_update_creative_field';
}

export function getMcpProjectContextRequirement(tool: Pick<AgentToolDefinition, 'id' | 'effect'>): McpProjectContextRequirement {
  if (isMcpGlobalTool(tool.id)) return 'global';
  if (tool.id === 'media_pending_tasks') return 'project';
  if (tool.id === 'episode_create_shotlist') return 'canvas';
  if (tool.id.startsWith('episode_') && tool.effect !== 'read') return 'episode';
  if (tool.id.startsWith('series_') || tool.id.startsWith('project_')) return 'project';
  if (tool.effect === 'media_generation' || /^(canvas_|shotlist_|director_|video_editor_|history_|comfyui_)/.test(tool.id)
    || tool.id.startsWith('media_') || tool.id.startsWith('plugin_window_') || tool.id.startsWith('plugin_node_')
    || ['file_import_media_to_canvas', 'file_media_download', 'file_media_upload', 'preset_apply', 'preset_run'].includes(tool.id)
    || tool.effect === 'canvas_write') return 'canvas';
  return 'project';
}

function acceptedKinds(tool: Pick<AgentToolDefinition, 'id' | 'effect'>): McpProjectContextRequirement[] {
  if (tool.id === 'tools_search' || tool.id === 'tools_describe') return ['global', 'project', 'episode', 'canvas'];
  const requirement = getMcpProjectContextRequirement(tool);
  return requirement === 'project' ? ['project', 'episode', 'canvas'] : [requirement];
}

const readTools = { global: 'project_list', project: 'app_get_state', episode: 'episode_read', canvas: 'canvas_query' } as const;

export function describeMcpProjectContext(tool: Pick<AgentToolDefinition, 'id' | 'effect'>): McpToolCatalogEntry['context'] {
  const requirement = getMcpProjectContextRequirement(tool);
  const write = tool.effect !== 'read';
  return {
    accepts: acceptedKinds(tool),
    requiredForV2: write,
    ...(write ? { readFirst: readTools[requirement] } : {}),
    ...(isMcpEpisodeContentWrite(tool.id) ? { requiresEpisodeContentRevision: true } : {}),
    supportsOperationKey: requirement !== 'global' && (tool.effect === 'canvas_write' || tool.effect === 'media_generation'),
  };
}

export function isMcpProjectContextCompatible(tool: Pick<AgentToolDefinition, 'id' | 'effect'>,
  context: ProjectExpectedContext, input?: Record<string, unknown>): boolean {
  return acceptedKinds(tool).includes(context.kind)
    && (getMcpProjectContextRequirement(tool) !== 'episode'
      || context.kind === 'episode' && (input?.episodeId === undefined || input.episodeId === context.episodeId));
}
