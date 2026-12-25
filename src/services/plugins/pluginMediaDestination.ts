import type { InstalledPlugin, PluginModelSummary, PluginNodeToolManifest } from '../../types/plugin';

export const UI_SLICE_PLUGIN_ID = 'ai-canvas.ui-slice';
export const UI_SLICE_TOOL_ID = 'slice-image';

export const PLUGIN_MEDIA_TARGET_HINT = '此插件没有绑定新项目媒体交付目标，请使用画布媒体节点';

/** 只控制目录可见性。实际执行仍校验切图会话、批次预检和普通调用的宿主租约。 */
export function pluginMediaDestination(plugin?: InstalledPlugin, tool?: PluginNodeToolManifest) {
  const manifest = plugin?.manifest;
  const slice = plugin?.id === UI_SLICE_PLUGIN_ID && tool?.id === UI_SLICE_TOOL_ID
    && manifest?.requiredCapabilities?.includes('image.uiSlice');
  const video = tool?.output.generateVideos || manifest?.apiVersion === 2 && manifest.runtime === 'python'
    && manifest.requiredCapabilities?.includes('video.replicaPipeline');
  return slice ? 'image' : video ? 'video' : undefined;
}

export function pluginModelChoices(models: PluginModelSummary[], native: boolean, target?: 'image' | 'video') {
  return models.filter((model) => model.category === 'text' || model.category === target
    || !native && model.provider !== 'comfyui');
}
