/**
 * 节点、助手与工具共用的模型目录，按连接和能力提供可选模型。
 */
import type {
  AppConfig,
  GeneralModelCategory,
  GeneralModelConfig,
  ModelGroup,
  ModelOption,
  NodeType,
  ProviderModelSelection,
  WorkflowCategory,
  WorkflowDefinition,
} from '../../types';
import { CATEGORY_TO_NODE_TYPES, GENERAL_MODEL_CATEGORY_LABELS } from '../../types';
import { RUNNINGHUB_MODEL_MANIFEST, isLegacyRunningHubModel, getRunningHubModel, normalizeRunningHubModelId } from './providers/runninghubModelManifest';
import { isRunningHubWorkflow, workflowExecution } from '../workflowExecutionService';
import { DREAMINA_IMAGE_MODELS, DREAMINA_VIDEO_MODELS } from './dreaminaModels';
import { MUSE_MODEL_MANIFEST } from './museModels';
import { APIMART_OMNI_12_MODELS, APIMART_OMNI_MODELS, APIMART_UPDATED_VIDEO_MODELS, APIMART_VIDEO_CATALOG_ADDITIONS, isLegacyApimartOmni, replaceLegacyApimartOmni } from './apimartVideoModels';
import { GRSAI_ADDED_MODELS } from './grsaiModels';
import { resolveAudioParameterCapability } from './mediaModelCapabilities';
import { getProviderDefinition, isRetiredProviderConnection, VOLCENGINE_ADDED_MODELS } from './providerCatalogService';
import { resolveRelayonGroup } from './relayonProviderGroups';

export type MediaModelKind = 'image' | 'video' | 'audio';

type ProviderModelVisibilityConfig = Pick<AppConfig, 'providers' | 'dreaminaAuth'>;

export interface MediaModelOption extends ModelOption {
  providerConfigId?: string;
  mediaKind: MediaModelKind;
  groupId: string;
  groupName: string;
  /** ComfyUI 工作流才有；生成入口据此走本地工作流而不是接口模型 */
  workflowId?: string;
}

function badgeModelOptions(
  provider: string,
  nodeType: NodeType,
  defaultBadge: string,
  rows: Array<[id: string, label: string, description: string, badge?: string]>,
): ModelOption[] {
  return rows.map(([id, label, description, badgeText = defaultBadge]) => ({
    value: `${provider}/${id}`, provider, label, description,
    iconType: 'badge', badgeText, nodeTypes: [nodeType],
  }));
}

const runningHubModelOptions: ModelOption[] = RUNNINGHUB_MODEL_MANIFEST.map((model) => ({
  value: `runninghub/${model.id}`, provider: 'runninghub', label: model.label,
  description: `${model.id} · ${model.parameters.filter((field) => field.binding && field.binding !== 'prompt').map((field) => field.name).join(' / ') || '文本输入'}`,
  iconType: 'badge', badgeText: 'RH', nodeTypes: [`ai-${model.kind}`], audioPurpose: model.audioPurpose,
}));

const WORKFLOW_MEDIA_KIND: Partial<Record<WorkflowCategory, MediaModelKind>> = {
  'ai-image': 'image',
  'ai-video': 'video',
  'ai-audio': 'audio',
};

const APIMART_TEXT_UPDATES = [
  ['gpt-6.3-astra', 'GPT-6.3 Astra'],
  ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
  ['claude-haiku-5-5', 'Claude Haiku 5.5'],
  ['claude-fable-5.1', 'Claude Fable 5.1'],
  ['claude-fable-5.2', 'Claude Fable 5.2'],
  ['gemini-helium', 'Gemini Helium'],
  ['gemini-3.7-flash', 'Gemini 3.7 Flash'],
  ['MiniMax-M4', 'MiniMax M4'],
  ['qwen4-max', 'Qwen 4 Max'],
  ['kimi-k3', 'Kimi K3'],
  ['step-3.7-flash', 'Step 3.7 Flash'],
  ['gpt-6.2-astra', 'GPT-6.2 Astra'],
  ['gpt-6.2-sol', 'GPT-6.2 Sol'],
  ['gpt-6.1-terra', 'GPT-6.1 Terra'],
  ['gpt-6-astra', 'GPT-6 Astra'],
  ['gpt-6-sol', 'GPT-6 Sol'],
  ['gpt-6-luna', 'GPT-6 Luna'],
  ['gemini-4-neon', 'Gemini 4 Neon'],
  ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
  ['gemini-4-carbon', 'Gemini 4 Carbon'],
  ['gemini-3.6-flash', 'Gemini 3.6 Flash'],
  ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite'],
  ['minimax-m3', 'MiniMax M3'],
  ['qwen3.8-max', 'Qwen 3.8 Max'],
];

const APIMART_IMAGE_UPDATES = [
  ['flux-3.1-image', 'FLUX 3.1 Image', '1–16 MP，支持最多 10 张参考图'],
  ['kling-v4-image', 'Kling Image 4.0', '2K/4K/8K，支持参考图'],
  ['kling-v4-long-image', 'Kling Image 4.0 网页长图', '1K/2K，当前支持文生网页长图'],
  ['gemini-nano-banana-3', 'Nano Banana 3', '1K/2K/4K/8K，支持参考图'],
  ['gemini-nano-banana-3-ext', 'Nano Banana 3 Ext', '1K/2K/4K/8K，支持参考图'],
  ['gpt-image-2.6-ext', 'GPT Image 2.6 Ext (Flare)', '1K/2K/4K，支持质量与最多 16 张参考图'],
  ['gemini-nano-banana-2.1', 'Nano Banana 2.1', '1K/2K/4K，支持参考图与单次最多 4 张'],
  ['gemini-nano-banana-2.1-ext', 'Nano Banana 2.1 Ext', '1K/2K/4K，极端比例仅 1K，单次 1 张'],
  ['minimax-h3-image', 'MiniMax H3 Image', '1K/2K/4K，最多 16 张参考图和 10 张输出'],
  ['minimax-h3-image-highspeed', 'MiniMax H3 Image Highspeed', '1K/2K/4K，最多 16 张参考图和 10 张输出'],
  ['mai-image-2.7', 'MAI Image 2.7', '1K/2K，最多 5 张参考图，单次 1 张'],
  ['mai-image-2.7-flash', 'MAI Image 2.7 Flash', '1K/2K，最多 5 张参考图，单次 1 张'],
  ['seedream-5-5', 'Seedream 5.5', '1K/1.5K/2K，最多 10 张参考图，支持透明背景'],
];

// 没有勾选记录的旧连接沿用原有默认模型。新增候选需要明确勾选。
const OPT_IN_MODEL_REFS = new Set([
  'grsai/gpt-6.3-astra', 'grsai/happywan',
  ...APIMART_TEXT_UPDATES.map(([id]) => `apimart/${id}`),
  ...APIMART_IMAGE_UPDATES.map(([id]) => `apimart/${id}`),
  ...APIMART_OMNI_12_MODELS.map(({ id }) => `apimart/${id}`),
  ...APIMART_VIDEO_CATALOG_ADDITIONS.map(({ id }) => `apimart/${id}`),
]);

export const defaultModelGroups: ModelGroup[] = [
  // ========================================
  // 文本生成模型
  // ========================================
  {
    id: 'apimart',
    name: 'APIMart',
    description: '一个 API 搞定一切——节省 30-70%',
    iconType: 'badge',
    badgeText: 'AM',
    models: [
      // ── 文本模型 ──
      ...[
        ['gemini-3.8-flash', 'Gemini 3.8 Flash'],
        ['gemini-4-argon', 'Gemini 4 Argon'],
        ['qwen3.8-flash', 'Qwen 3.8 Flash'],
        ['deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'],
        ['gpt-6.1-sol', 'GPT-6.1 Sol'],
        ['grok-4.7', 'Grok 4.7'],
        ['qwen3.8-27b', 'Qwen 3.8 27B'],
        ['claude-opus-5-5', 'Claude Opus 5.5'],
        ['glm-5.3-flash', 'GLM 5.3 Flash'],
        ...APIMART_TEXT_UPDATES,
      ].map(([id, label]): ModelOption => ({
        value: `apimart/${id}`, provider: 'apimart', label,
        description: 'APIMart OpenAI 兼容文本模型', iconType: 'badge', badgeText: 'AM', nodeTypes: ['ai-text'],
      })),
      // ── 图片模型 ──
      ...[
        ['gemini-3.1-flash-lite-image', 'Nano Banana Lite', '仅 1K，最多 14 张参考图'],
        ['gemini-3.1-flash-lite-image-ext', 'Nano Banana Lite Ext', '仅 1K，最多 14 张参考图'],
        ['gemini-3.1-flash-image-preview-official', 'Nano Banana 2 官方渠道', '最高 4K，支持极端比例与参考图'],
        ['gemini-3-pro-image-preview-official', 'Nano Banana Pro 官方渠道', '1K/2K/4K，支持参考图'],
        ['gpt-image-2-official', 'GPT Image 2 官方渠道', '1K/2K/4K，最多 16 张参考图'],
        ['gpt-image-2.5-ext', 'GPT Image 2.5 Ext (Flare)', '1K/2K/4K，最多 16 张参考图'],
        ['gpt-image-2.6-flare', 'GPT Image 2.6 Flare', '1K/2K/4K，支持质量、透明背景与最多 16 张参考图'],
        ['gpt-image-2.6-sunburst', 'GPT Image 2.6 Sunburst', '1K/2K/4K，支持质量、透明背景与最多 16 张参考图'],
        ['seedream-5-0-pro', 'Seedream 5.0 Pro', '1K/1.5K/2K，最多 10 张参考图'],
        ['seedream-5-0-flash', 'Seedream 5.0 Flash', '1K/1.5K/2K，最多 10 张参考图'],
        ['qwen-image-3.0', 'Qwen Image 3.0', '1K/2K，最多 3 张参考图，批量最多 6 张'],
        ['qwen-image-3.0-pro', 'Qwen Image 3.0 Pro', '增强图文排版，最多 3 张参考图'],
        ['grok-imagine-1.5-apimart', 'Grok Imagine 1.5', '支持最多 5 张参考图编辑'],
        ['grok-imagine-2.0-ext', 'Grok Imagine 2.0 Ext', '仅文生图，单次最多 12 张'],
        ['grok-imagine-image-2.0', 'Grok Imagine Image 2.0 官方', '1K/2K，最多 3 张参考图'],
        ...APIMART_IMAGE_UPDATES,
      ].map(([id, label, description]): ModelOption => ({
        value: `apimart/${id}`, provider: 'apimart', label, description,
        iconType: 'badge', badgeText: 'AM', nodeTypes: ['ai-image'],
      })),
      {
        value: 'apimart/gemini-3.1-flash-image-preview',
        provider: 'apimart',
        label: 'Nano Banana 2 (Gemini 3.1 Flash Image)',
        description: 'Gemini 3.1 Flash Image，支持参考图和最高 4K',
        iconType: 'badge',
        badgeText: 'NB',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'apimart/gemini-3-pro-image-preview',
        provider: 'apimart',
        label: 'Nano Banana Pro',
        description: '专业级画质，光影渲染深度优化',
        iconType: 'badge',
        badgeText: 'NP',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'apimart/gemini-2.5-flash-image-preview',
        provider: 'apimart',
        label: 'Nano Banana',
        description: '极速版，支持独特创意风格呈现',
        iconType: 'badge',
        badgeText: 'ND',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'apimart/gpt-image-2.5-flare',
        provider: 'apimart',
        label: 'GPT Image 2.5 Flare',
        description: '快速图像生成与编辑，支持最多 16 张参考图',
        iconType: 'badge',
        badgeText: 'AM',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'apimart/gpt-image-2.5-sunburst',
        provider: 'apimart',
        label: 'GPT Image 2.5 Sunburst',
        description: '精细图像编辑，支持最多 16 张参考图',
        iconType: 'badge',
        badgeText: 'AM',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'apimart/gpt-image-2',
        provider: 'apimart',
        label: 'GPT Image 2',
        description: 'OpenAI 图像生成，支持文生图与图生图',
        iconType: 'badge',
        badgeText: 'AM',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'apimart/imagen-4.0-apimart',
        provider: 'apimart',
        label: 'Imagen 4.0',
        description: 'Google 旗舰图像生成模型',
        iconType: 'badge',
        badgeText: 'GG',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'apimart/flux-2-pro',
        provider: 'apimart',
        label: 'Flux 2 Pro',
        description: 'Black Forest Labs 专业级生图',
        iconType: 'badge',
        badgeText: 'FL',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'apimart/qwen-image-2.0-pro',
        provider: 'apimart',
        label: 'Qwen Image 2.0 Pro',
        description: '通义千问专业图像生成',
        iconType: 'badge',
        badgeText: 'QW',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'apimart/z-image-turbo',
        provider: 'apimart',
        label: 'Z-Image-Turbo',
        description: '轻量快速生图，支持智能改写',
        iconType: 'badge',
        badgeText: 'ZI',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'apimart/grok-imagine-1.0-apimart',
        provider: 'apimart',
        label: 'Grok Imagine',
        description: 'xAI 图像生成模型',
        iconType: 'badge',
        badgeText: 'GR',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'apimart/midjourney',
        provider: 'apimart',
        label: 'Midjourney',
        description: 'Midjourney 图像生成',
        iconType: 'badge',
        badgeText: 'MJ',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'apimart/wan2.7-image-pro',
        provider: 'apimart',
        label: 'Wan 2.7 Pro',
        description: '进阶文生图与图像编辑',
        iconType: 'badge',
        badgeText: 'WA',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'apimart/doubao-seedream-4.0',
        provider: 'apimart',
        label: 'Seedream 4.0',
        description: '灵活图像功能，支持高分辨率',
        iconType: 'badge',
        badgeText: 'SD',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'apimart/doubao-seedream-4.5',
        provider: 'apimart',
        label: 'Seedream 4.5',
        description: '性能均衡的多模式图像生成',
        iconType: 'badge',
        badgeText: 'SD',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'apimart/doubao-seedream-5.0-lite',
        provider: 'apimart',
        label: 'Seedream 5.0 Lite',
        description: '轻量高效生图，支持 2K/3K',
        iconType: 'badge',
        badgeText: 'SD',
        nodeTypes: ['ai-image'],
      },
      // ── 视频模型 ──
      {
        value: 'apimart/seedance-2.0-fast',
        provider: 'apimart',
        label: '豆包视频 2.0 Fast',
        description: 'Seedance 2.0 快速视频生成',
        iconType: 'badge',
        badgeText: 'DB',
        nodeTypes: ['ai-video'],
      },
      {
        value: 'apimart/seedance-2.0',
        provider: 'apimart',
        label: '豆包视频 2.0',
        description: 'Seedance 2.0 高质量视频生成',
        iconType: 'badge',
        badgeText: 'DB',
        nodeTypes: ['ai-video'],
      },
      {
        value: 'apimart/seedance-2.0-mini',
        provider: 'apimart',
        label: '豆包视频 2.0 Mini',
        description: 'Seedance 2.0 轻量视频生成',
        iconType: 'badge',
        badgeText: 'DB',
        nodeTypes: ['ai-video'],
      },
      {
        value: 'apimart/seedance-2.5',
        provider: 'apimart',
        label: '豆包视频 2.5',
        description: 'Seedance 2.5 视频生成，4-30s，多模态/编辑/延长/首尾帧，480p/720p',
        iconType: 'badge',
        badgeText: 'DB',
        nodeTypes: ['ai-video'],
      },
      {
        value: 'apimart/doubao-seedance-1-5-pro',
        provider: 'apimart',
        label: '豆包视频 1.5 Pro',
        description: '专业视频生成，支持有声输出',
        iconType: 'badge',
        badgeText: 'DB',
        nodeTypes: ['ai-video'],
      },
      {
        value: 'apimart/doubao-seedance-1-0-pro-quality',
        provider: 'apimart',
        label: '豆包视频 1.0 Pro Quality',
        description: 'Seedance 1.0 高质量视频生成',
        iconType: 'badge',
        badgeText: 'DB',
        nodeTypes: ['ai-video'],
      },
      {
        value: 'apimart/doubao-seedance-1-0-pro-fast',
        provider: 'apimart',
        label: '豆包视频 1.0 Pro Fast',
        description: 'Seedance 1.0 快速视频生成',
        iconType: 'badge',
        badgeText: 'DB',
        nodeTypes: ['ai-video'],
      },
      {
        value: 'apimart/sora-2',
        provider: 'apimart',
        label: 'Sora 2',
        description: 'OpenAI 视频生成旗舰模型',
        iconType: 'badge',
        badgeText: 'OA',
        nodeTypes: ['ai-video'],
      },
      {
        value: 'apimart/veo3.1-quality',
        provider: 'apimart',
        label: 'Veo 3.1',
        description: 'Google 高质量视频生成',
        iconType: 'badge',
        badgeText: 'GG',
        nodeTypes: ['ai-video'],
      },
      {
        value: 'apimart/kling-v3',
        provider: 'apimart',
        label: 'Kling V3',
        description: '可灵最新视频生成模型',
        iconType: 'badge',
        badgeText: 'KL',
        nodeTypes: ['ai-video'],
      },
      {
        value: 'apimart/MiniMax-Hailuo-2.3',
        provider: 'apimart',
        label: '海螺 2.3',
        description: 'MiniMax 视频生成旗舰版',
        iconType: 'badge',
        badgeText: 'HL',
        nodeTypes: ['ai-video'],
      },
      {
        value: 'apimart/MiniMax-H3',
        provider: 'apimart',
        label: 'MiniMax H3',
        description: 'MiniMax 视频生成，支持文生/图生/首尾帧/多模态参考，2K/768P，4-15s',
        iconType: 'badge',
        badgeText: 'MM',
        nodeTypes: ['ai-video'],
      },
      {
        value: 'apimart/wan2.7',
        provider: 'apimart',
        label: 'Wan 2.7',
        description: '万兴视频生成，高画质输出',
        iconType: 'badge',
        badgeText: 'WA',
        nodeTypes: ['ai-video'],
      },
      {
        value: 'apimart/skyreels-v4-std',
        provider: 'apimart',
        label: 'SkyReels V4',
        description: 'SkyReels 视频生成模型',
        iconType: 'badge',
        badgeText: 'SR',
        nodeTypes: ['ai-video'],
      },
      {
        value: 'apimart/viduq3-pro',
        provider: 'apimart',
        label: 'Vidu Q3 Pro',
        description: 'Vidu 专业级视频生成',
        iconType: 'badge',
        badgeText: 'VD',
        nodeTypes: ['ai-video'],
      },
      ...APIMART_OMNI_MODELS.map((model): ModelOption => ({
        value: `apimart/${model.id}`, provider: 'apimart', label: model.name,
        description: model.description, iconType: 'badge', badgeText: 'GO', nodeTypes: ['ai-video'],
      })),
      ...APIMART_UPDATED_VIDEO_MODELS.map((model): ModelOption => ({
        value: `apimart/${model.id}`, provider: 'apimart', label: model.name, description: model.description,
        iconType: 'badge', badgeText: 'AM', nodeTypes: ['ai-video'],
      })),
      // ── 音频模型 ──
      {
        value: 'apimart/gpt-4o-mini-tts',
        provider: 'apimart',
        label: 'GPT-4o Mini TTS',
        description: 'OpenAI 文字转语音，高性价比',
        iconType: 'badge',
        badgeText: 'OA',
        nodeTypes: ['ai-audio'],
        audioPurpose: 'speech',
      },
      {
        value: 'apimart/flowmusic',
        provider: 'apimart',
        label: 'Flow Music',
        description: '提示词或歌词生成音乐，支持 BPM 与时长控制',
        iconType: 'badge',
        badgeText: 'FM',
        nodeTypes: ['ai-audio'],
        audioPurpose: 'music',
      },
      ...[
        ['flowmusic-lyria-3.5', 'Lyria 3.5'],
        ['suno-v6', 'Suno V6'], ['suno-v6-wild', 'Suno V6 Wild'], ['suno-v6-mini', 'Suno V6 Mini'],
      ].map(([id, label]): ModelOption => ({
        value: `apimart/${id}`, provider: 'apimart', label,
        description: '风格提示或自定义歌词生成音乐', iconType: 'badge', badgeText: 'AM',
        nodeTypes: ['ai-audio'], audioPurpose: 'music',
      })),
    ],
  },
  {
    id: 'volcengine',
    name: '火山方舟',
    description: '火山方舟文本、图片、视频与音频模型',
    iconType: 'badge',
    badgeText: 'V',
    models: [
      // --- 文本模型 ---
      ...badgeModelOptions('volcengine', 'ai-text', 'V', [
        ['doubao-seed-2-0-pro-260215', 'doubao-seed-2-0-pro', '适合复杂文本生成与推理', 'DB'],
        ['doubao-seed-2-0-lite-260428', 'doubao-seed-2-0-lite', '适合高频文本任务', 'DL'],
      ]),
      // --- 新发布的媒体模型 ---
      ...VOLCENGINE_ADDED_MODELS.map((model): ModelOption => ({
        value: `volcengine/${model.id}`, provider: 'volcengine', label: model.name, description: model.description,
        iconType: 'badge', badgeText: 'V', nodeTypes: CATEGORY_TO_NODE_TYPES[model.category],
      })),
      // --- 图片模型 ---
      ...badgeModelOptions('volcengine', 'ai-image', 'V', [
        ['doubao-seedream-5-0-pro-260628', 'Seedream 5.0 Pro', '旗舰单图模型，支持文生图/多图参考，1K/1.5K/2K，最多 10 张参考图'],
        ['doubao-seedream-5-0-flash-260915', 'Seedream 5.0 Flash', '快速单图模型，支持文生图/多图参考，1K/1.5K/2K，最多 10 张参考图'],
        ['doubao-seedream-5-0-lite-260128', 'Seedream 5.0 Lite', '轻量高效生图，支持 2K/3K/4K，输入+输出 ≤15 张'],
        ['doubao-seedream-4-5-251128', 'Seedream 4.5', '性能均衡的多模式图像生成，2K/4K'],
        ['doubao-seedream-4-0-250828', 'Seedream 4.0', '经典 Seedream 生图，支持 1K/2K/4K，可选极速模式'],
      ]),
      // --- 视频模型 ---
      ...badgeModelOptions('volcengine', 'ai-video', 'V', [
        ['doubao-seedance-2-0-260128', 'Seedance 2.0', '旗舰视频生成模型，支持多模态输入，4-15s'],
        ['doubao-seedance-2-0-fast-260128', 'Seedance 2.0 Fast', '快速视频生成，性能与质量平衡，4-15s'],
        ['doubao-seedance-2-0-mini-260615', 'Seedance 2.0 Mini', '轻量视频生成模型，4-15s'],
        ['doubao-seedance-2-5-260628', 'Seedance 2.5', '新一代视频生成，4-30s，多模态/编辑/延长/首尾帧，480p/720p'],
        ['doubao-seedance-1-5-pro-251215', 'Seedance 1.5 Pro', '专业视频生成，支持样片模式/离线推理，4-12s'],
        ['doubao-seedance-1-0-pro-250528', 'Seedance 1.0 Pro', '经典种子舞蹈视频生成，2-12s'],
        ['doubao-seedance-1-0-pro-fast-251015', 'Seedance 1.0 Pro Fast', '快速经典视频生成，2-12s'],
      ]),
    ],
  },

  // ========================================
  // 其他内置供应商
  // ========================================

  // --- GRSAI ---
  {
    id: 'grsai',
    name: 'GRSAI',
    description: '图像、视频与多模态文本模型服务',
    iconType: 'badge',
    badgeText: 'GR',
    models: [
      ...GRSAI_ADDED_MODELS.map((model): ModelOption => ({
        value: `grsai/${model.id}`, provider: 'grsai', label: model.name, description: model.description,
        iconType: 'badge', badgeText: 'GR', nodeTypes: CATEGORY_TO_NODE_TYPES[model.category],
      })),
      // --- 图片模型 ---
      ...badgeModelOptions('grsai', 'ai-image', 'GR', [
        ['gpt-image-2', 'GPT Image 2', 'OpenAI 图像生成，支持文生图与图生图'],
        ['gpt-image-2-vip', 'GPT Image 2 VIP', 'GPT Image 2 高优先级图像生成'],
        ['nano-banana-pro', 'Nano Banana Pro', '专业增强图像生成，支持最高 4K'],
        ['nano-banana-2', 'Nano Banana 2', '第二代图像生成，支持最高 4K'],
        ['nano-banana-2-lite', 'Nano Banana 2 Lite', '轻量快速图像生成'],
        ['nano-banana-pro-vt', 'Nano Banana Pro VT', 'Nano Banana Pro VT 图像生成'],
        ['nano-banana-fast', 'Nano Banana Fast', '快速图像生成与编辑'],
        ['nano-banana-2-cl', 'Nano Banana 2 CL', 'Nano Banana 2 CL 图像生成'],
        ['nano-banana-pro-cl', 'Nano Banana Pro CL', 'Nano Banana Pro CL 图像生成'],
        ['nano-banana-2-2k-cl', 'Nano Banana 2 2K CL', '固定 2K 图像生成'],
        ['nano-banana-pro-4k-vip', 'Nano Banana Pro 4K VIP', '高优先级 4K 图像生成'],
        ['nano-banana-pro-vip', 'Nano Banana Pro VIP', '高优先级专业图像生成'],
        ['nano-banana-2-4k-cl', 'Nano Banana 2 4K CL', '固定 4K 图像生成'],
      ]),
      // --- 文本模型 ---
      ...badgeModelOptions('grsai', 'ai-text', 'GR', [
        ['gpt-5.5', 'GPT-5.5', 'OpenAI 高性能文本生成与推理模型'],
        ['gemini-3.1-flash-lite', 'Gemini 3.1 Flash Lite', '轻量多模态对话与推理模型'],
        ['gemini-3.1-pro', 'Gemini 3.1 Pro', '专业多模态对话与推理模型'],
        ['gemini-3.5-flash', 'Gemini 3.5 Flash', '快速多模态对话与推理模型'],
        ['gemini-3-flash', 'Gemini 3 Flash', '快速多模态对话模型'],
        ['gemini-3-pro', 'Gemini 3 Pro', '专业多模态对话与推理模型'],
        ['gemini-2.5-flash', 'Gemini 2.5 Flash', '高效多模态对话模型'],
        ['gemini-2.5-pro', 'Gemini 2.5 Pro', '旗舰多模态对话与推理模型'],
      ]),
    ],
  },

  // --- 即梦/Dreamina ---
  {
    id: 'dreamina',
    name: '即梦',
    description: '官方 OAuth 登录，自动文生图/图生图/视频',
    iconType: 'badge',
    badgeText: 'JM',
    models: [
      ...DREAMINA_IMAGE_MODELS.map((model) => ({
        value: `dreamina/${model.version}`,
        provider: 'dreamina',
        label: model.label,
        description: model.description,
        iconType: 'badge' as const,
        badgeText: 'JM',
        nodeTypes: ['ai-image' as const],
      })),
      ...DREAMINA_VIDEO_MODELS.map((model) => ({
        value: `dreamina/${model.version}`,
        provider: 'dreamina',
        label: model.label,
        description: model.description,
        iconType: 'badge' as const,
        badgeText: 'JM',
        nodeTypes: ['ai-video' as const],
      })),
    ],
  },

  {
    id: 'muse', name: 'Muse', description: '网页登录，文本与看图对话、图片和视频生成',
    iconType: 'badge', badgeText: 'MU',
    models: MUSE_MODEL_MANIFEST.map((model) => ({
      value: `muse/${model.id}`, provider: 'muse', label: model.name,
      inputModalities: model.inputModalities,
      description: model.description, iconType: 'badge' as const, badgeText: 'MU',
      nodeTypes: CATEGORY_TO_NODE_TYPES[model.category],
    })),
  },

  // --- RunningHUB 模型 ---
  {
    id: 'runninghub',
    name: 'RunningHUB模型',
    description: '模型 API：文生图/图生图/图片编辑',
    iconType: 'badge',
    badgeText: 'RH',
    models: [
      ...runningHubModelOptions,
      {
        value: 'runninghub/nanobanana',
        provider: 'runninghub',
        label: 'NanoBanana',
        description: '基础图像生成模型，版本可在模式中切换',
        iconType: 'badge',
        badgeText: 'NB',
        nodeTypes: ['ai-image'],
        nbFamily: 'nanobanana',
      },
      {
        value: 'runninghub/nanobanana-pro',
        provider: 'runninghub',
        label: 'BananaPRO',
        description: '专业级画质，版本可在模式中切换',
        iconType: 'badge',
        badgeText: 'BP',
        nodeTypes: ['ai-image'],
        nbFamily: 'nanobanana-pro',
      },
      {
        value: 'runninghub/nanobanana-2',
        provider: 'runninghub',
        label: 'Banana2',
        description: '新一代图像模型，版本可在模式中切换',
        iconType: 'badge',
        badgeText: 'B2',
        nodeTypes: ['ai-image'],
        nbFamily: 'nanobanana-2',
      },
      {
        value: 'runninghub/gpt-image-2',
        provider: 'runninghub',
        label: 'GPT image 2',
        description: 'OpenAI 图像生成模型，版本可在模式中切换',
        iconType: 'badge',
        badgeText: 'RH',
        nodeTypes: ['ai-image'],
        nbFamily: 'gpt-image-2',
      },
      {
        value: 'runninghub-model/youchuan-v81',
        provider: 'runninghub',
        label: 'Midjourney V8.1',
        description: 'RunningHub Midjourney 文生图 V8.1，支持主图和风格参考图',
        iconType: 'badge',
        badgeText: 'RH',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'runninghub-model/youchuan-v7',
        provider: 'runninghub',
        label: 'Midjourney V7',
        description: 'RunningHub Midjourney 文生图 V7，支持主图和风格参考图',
        iconType: 'badge',
        badgeText: 'RH',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'runninghub-model/youchuan-v6',
        provider: 'runninghub',
        label: 'Midjourney V6',
        description: 'RunningHub Midjourney 文生图 V6，支持主图、角色参考图和风格参考图',
        iconType: 'badge',
        badgeText: 'RH',
        nodeTypes: ['ai-image'],
      },
    ],
  },

  // --- RunningHUB 工作流 ---
  {
    id: 'runninghubwf',
    name: 'RunningHUB工作流',
    description: '工作流模板：替换/风格迁移，结果更可控',
    iconType: 'badge',
    badgeText: 'RW',
    models: [
      {
        value: 'runninghub/2041177685895946242',
        provider: 'runninghubwf',
        label: '人物替换图片编辑V3',
        description: '双图人物替换，支持目标/被替换图遮罩',
        iconType: 'badge',
        badgeText: 'RW',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'runninghub/2050313968069165058',
        provider: 'runninghubwf',
        label: '人物替换V2.1',
        description: '双图人物替换，支持目标/被替换图遮罩',
        iconType: 'badge',
        badgeText: 'RW',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'runninghub/1994718111704158209',
        provider: 'runninghubwf',
        label: '漫画转真人',
        description: '基于工作流把二次元角色转写实人像',
        iconType: 'badge',
        badgeText: 'RW',
        nodeTypes: ['ai-image'],
      },
      {
        value: 'runninghub/2050306122774532097',
        provider: 'runninghubwf',
        label: 'Qwen-图像编辑',
        description: '多图指令编辑，适合人物/产品一致性、文字修改与姿势/深度控制',
        iconType: 'badge',
        badgeText: 'RW',
        nodeTypes: ['ai-image'],
      },
    ],
  },
];

/** 仅给已有节点的按钮补名称，菜单、选择和提交仍使用各自的原始目录。 */
export function getHiddenNodeModelLabel(
  config: ProviderModelVisibilityConfig & Pick<AppConfig, 'generalModels'>,
  nodeType: NodeType,
  value: string,
): string | undefined {
  const category = modelCategoryForNodeType(nodeType);
  if (!category) return undefined;
  const [source] = value.split('/', 1);
  const general = source === 'general'
    ? config.generalModels?.find((model) => `general/${model.id}` === value)
    : undefined;
  const id = general?.providerConfigId ?? providerConfigIdForGroup(source);
  const provider = config.providers[id];
  if (!provider?.visibleModelCategories || provider.visibleModelCategories.includes(category)
    || isRetiredProviderConnection(id, provider)) return undefined;
  if (general) {
    if (general.category !== category || !provider.apiKey?.trim()) return undefined;
    const selected = provider.selectedModels;
    if (selected && !selected.some((item) => item.id === general.modelId && item.category === category)) return undefined;
    return generalModelLabel(general, config);
  }

  const group = defaultModelGroups.find((entry) => entry.id === source);
  if (!group) return undefined;
  // 只对这个连接临时忽略分类可见性，保留勾选、手动分类和专用型号过滤。
  const [visible] = getConfiguredModelGroups({
    providers: { [id]: { ...provider, visibleModelCategories: undefined } },
    dreaminaAuth: config.dreaminaAuth,
  }, nodeType, [group]);
  return visible?.models.find((model) => model.value === value)?.label;
}

function modelCategoryForNodeType(nodeType: NodeType): GeneralModelCategory | null {
  if (nodeType === 'ai-text') return 'text';
  if (nodeType === 'ai-image' || nodeType === 'ai-animation' || nodeType === 'ai-panorama') return 'image';
  if (nodeType === 'ai-video') return 'video';
  if (nodeType === 'ai-audio') return 'audio';
  return null;
}

/** 只去掉厂商前缀，保留型号内的大小写、分隔符和路径。 */
export function rawCatalogModelId(value: string, provider: string): string {
  if (provider === 'runninghub') return normalizeRunningHubModelId(value);
  const prefix = `${provider}/`;
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

function normalizedCatalogModelId(value: string, provider: string): string {
  const raw = rawCatalogModelId(value, provider).toLowerCase();
  return provider === 'runninghub' ? raw : raw.replace(/[^a-z0-9]/g, '');
}

/** 仅在同一份目录或勾选清单确实列出了不同 ID 时拆分别名。旧配置的单个别名仍能命中内置项。 */
function configuredModelKey(
  provider: string,
  catalog: readonly ProviderModelSelection[] | undefined,
  selections: readonly ProviderModelSelection[],
) {
  const ambiguous = new Set<string>();
  for (const list of [catalog, selections]) {
    if (!list) continue;
    const firstId = new Map<string, string>();
    for (const { id } of list) {
      const normalized = normalizedCatalogModelId(id, provider);
      const raw = rawCatalogModelId(id, provider);
      const prior = firstId.get(normalized);
      if (prior === undefined) firstId.set(normalized, raw);
      else if (prior !== raw) ambiguous.add(normalized);
    }
  }
  return (value: string) => {
    const normalized = normalizedCatalogModelId(value, provider);
    return !normalized || ambiguous.has(normalized) ? 'exact:' + rawCatalogModelId(value, provider) : normalized;
  };
}

/** 节点和助手拿到的是去掉厂商前缀的请求 ID。手填 ID 还可能保留前缀或使用目录别名。 */
export function findSelectedTextModel(
  models: readonly ProviderModelSelection[] | undefined,
  provider: string,
  modelId: string,
): ProviderModelSelection | undefined {
  if (!models?.length) return undefined;
  const exact = models.find((item) => item.id === modelId)
    ?? models.find((item) => item.id === `${provider}/${modelId}`);
  if (exact) return exact;
  const normalized = normalizedCatalogModelId(modelId, provider);
  if (!normalized) return undefined;
  return models.find((item) => item.category === 'text'
    && normalizedCatalogModelId(item.id, provider) === normalized);
}

export function selectedTextInputModalities(
  models: readonly ProviderModelSelection[] | undefined,
  provider: string,
  modelId: string,
): ProviderModelSelection['inputModalities'] {
  return findSelectedTextModel(models, provider, modelId)?.inputModalities;
}

function providerConfigIdForGroup(groupId: string): string {
  return groupId === 'runninghub' ? 'runninghub-model' : groupId;
}

function selectedTextContext(model: ProviderModelSelection): Pick<ModelOption, 'contextWindow'> {
  return model.category === 'text' && model.contextWindow !== undefined
    ? { contextWindow: model.contextWindow }
    : {};
}

function createConfiguredModelOption(
  group: ModelGroup,
  model: ProviderModelSelection,
): ModelOption {
  const provider = group.models[0]?.provider || group.id;
  const value = model.id.startsWith(`${provider}/`)
    ? model.id
    : `${provider}/${model.id}`;
  return {
    value,
    provider,
    label: model.name,
    description: model.description || `ID: ${model.id}`,
    inputModalities: model.inputModalities,
    ...selectedTextContext(model),
    icon: group.icon,
    iconType: group.iconType,
    badgeText: group.badgeText,
    nodeTypes: CATEGORY_TO_NODE_TYPES[model.category],
  };
}

export function isProviderCategoryVisible(
  config: ProviderModelVisibilityConfig,
  providerConfigId: string | undefined,
  category: GeneralModelCategory,
  surface: 'node' | 'assistant' = 'node',
): boolean {
  if (!providerConfigId) return true;
  const provider = config.providers[providerConfigId];
  if (!provider || isRetiredProviderConnection(providerConfigId, provider)) return false;
  // 连接的分类开关只隐藏节点选项，不停用已勾选的助手文本模型。
  return (surface === 'assistant' && category === 'text')
    || provider.visibleModelCategories === undefined
    || provider.visibleModelCategories.includes(category);
}

interface ConfiguredModelGroupOptions {
  /** Special-purpose model groups may use adapter-specific IDs that are not catalog IDs. */
  filterSelectedModels?: boolean;
  surface?: 'node' | 'assistant';
}

/**
 * Apply provider connection, selected-model and per-category visibility rules to a node model menu.
 * Missing providers are removed instead of being rendered as permanently locked groups.
 */
export function getConfiguredModelGroups(
  config: ProviderModelVisibilityConfig,
  nodeType: NodeType,
  groups: ModelGroup[] = defaultModelGroups,
  options: ConfiguredModelGroupOptions = {},
): ModelGroup[] {
  const modelNodeType = nodeType === 'ai-animation' || nodeType === 'ai-panorama'
    ? 'ai-image'
    : nodeType;
  const category = modelCategoryForNodeType(nodeType);
  if (!category) return [];
  const filterSelectedModels = options.filterSelectedModels ?? true;

  return groups.flatMap((group) => {
    if (group.id === 'runninghubwf') {
      // 旧条目仅有远端 ID、没有参数合同；保留 ID 识别，但不作为可运行选项展示。
      return [];
    }

    const providerConfigId = providerConfigIdForGroup(group.id);
    const provider = config.providers[providerConfigId];
    const dreaminaLegacyConnection = group.id === 'dreamina' && !!config.dreaminaAuth?.loggedIn;
    if (!provider && !dreaminaLegacyConnection) return [];
    if (group.id !== 'dreamina' && group.id !== 'muse' && !provider?.apiKey) return [];
    if (provider && !isProviderCategoryVisible(config, providerConfigId, category, options.surface)) return [];

    const modelProvider = group.models[0]?.provider || group.id;
    const selections = group.id === 'apimart'
      ? replaceLegacyApimartOmni(provider?.selectedModels)
      : provider?.selectedModels;
    // 用户改过分类时不能再按内置 ID 把同一模型加回旧分类。自动目录及专用选择器保留旧规则。
    const selectedModels = filterSelectedModels
      ? selections?.filter((model) => !model.categoryManual || model.category === category)
      : selections;
    const key = filterSelectedModels && selections?.length
      ? configuredModelKey(modelProvider, provider?.catalogModels, selections)
      : (value: string) => normalizedCatalogModelId(value, modelProvider);
    const selectedById = new Map<string, ProviderModelSelection>();
    for (const selected of selectedModels ?? []) {
      const id = key(selected.id);
      if (!selectedById.has(id)) selectedById.set(id, selected);
    }
    const models = group.models.filter((model) => {
      if (group.id === 'runninghub' && filterSelectedModels && selectedModels === undefined && !isLegacyRunningHubModel(model.value)) return false;
      if (!model.nodeTypes.includes(modelNodeType)) return false;
      if (!filterSelectedModels) return true;
      if (selectedModels === undefined) return !OPT_IN_MODEL_REFS.has(model.value);
      return selectedById.has(key(model.value));
    }).map((model) => {
      const selected = selectedById.get(key(model.value));
      return selected
        ? {
            ...model,
            description: selected.description || model.description,
            inputModalities: selected.inputModalities,
            ...(category === 'text' ? selectedTextContext(selected) : {}),
          }
        : model;
    });
    if (filterSelectedModels && selectedModels) {
      const configuredIds = new Set(models.map((model) => key(model.value)));
      for (const selectedModel of selectedModels) {
        const normalizedId = key(selectedModel.id);
        if (selectedModel.category !== category || configuredIds.has(normalizedId)) continue;
        if (group.id === 'runninghub' && !getRunningHubModel(selectedModel.id)) continue;
        models.push(createConfiguredModelOption(group, selectedModel));
        configuredIds.add(normalizedId);
      }
    }
    return models.length > 0 ? [{ ...group, models }] : [];
  });
}

/**
 * 自定义连接的模型都挤在同一个「通用模型」分组里，只显示模型名的话，
 * 两个中转站都接了 gpt-4o 就分不出是哪家；把连接名写进说明作为区分依据。
 */
function describeGeneralModel(
  model: GeneralModelConfig,
  config?: ProviderModelVisibilityConfig,
): string {
  const connectionName = config?.providers[model.providerConfigId]?.name?.trim();
  const detail = model.description?.trim() || `ID: ${model.modelId}`;
  return connectionName ? `${connectionName} · ${detail}` : detail;
}

interface GeneralModelGroupPresentation {
  id: string;
  name: string;
  description: string;
  badgeText: string;
}

function dedicatedGeneralModelGroup(
  model: GeneralModelConfig,
  config?: ProviderModelVisibilityConfig,
): GeneralModelGroupPresentation | null {
  const provider = config?.providers[model.providerConfigId];
  const definition = getProviderDefinition(model.providerConfigId, provider);
  const menu = definition?.policy.modelMenuGroup;
  if (!definition || !menu) return null;
  return {
    id: `general-provider-${menu.scope === 'catalog' ? definition.id : model.providerConfigId}`,
    name: definition.name,
    description: menu.description,
    badgeText: definition.badgeText,
  };
}

function generalModelLabel(model: GeneralModelConfig, config?: ProviderModelVisibilityConfig): string {
  const provider = config?.providers[model.providerConfigId];
  const catalogId = getProviderDefinition(model.providerConfigId, provider)?.id;
  const group = catalogId === 'cccapi' ? provider?.cccGroup?.trim()
    : catalogId === 'relayonapi' ? resolveRelayonGroup(provider?.relayonGroup) : undefined;
  return group ? `${model.name} · ${group}` : model.name;
}

function createGeneralModelOption(model: GeneralModelConfig, config?: ProviderModelVisibilityConfig): ModelOption {
  const audioCapability = config && model.category === 'audio'
    ? resolveAudioParameterCapability(`general/${model.id}`, 'general', { providers: config.providers, generalModels: [model] })
    : undefined;
  return {
    value: `general/${model.id}`,
    provider: 'general',
    label: generalModelLabel(model, config),
    description: describeGeneralModel(model, config),
    inputModalities: model.inputModalities,
    ...(audioCapability ? { audioPurpose: audioCapability.kind } : {}),
    iconType: 'badge',
    badgeText: GENERAL_MODEL_CATEGORY_LABELS[model.category].slice(0, 2),
    nodeTypes: CATEGORY_TO_NODE_TYPES[model.category],
  };
}

export function getGeneralModelGroups(
  generalModels: GeneralModelConfig[],
  config: ProviderModelVisibilityConfig,
  nodeType: NodeType,
  options: { genericName?: string; genericDescription?: string; surface?: 'node' | 'assistant' } = {},
): ModelGroup[] {
  const dedicatedGroups = new Map<string, ModelGroup>();
  const genericModels: ModelOption[] = [];
  for (const model of generalModels) {
    if (
      !CATEGORY_TO_NODE_TYPES[model.category].includes(nodeType)
      || !isProviderCategoryVisible(config, model.providerConfigId, model.category, options.surface)
    ) continue;
    const option = createGeneralModelOption(model, config);
    // 自定义文本节点允许非流式协议，助手须与发送前的 SSE 声明检查一致。
    if (options.surface === 'assistant' && model.category === 'text'
      && model.executionProfile?.preset === 'custom' && model.executionProfile.protocol?.streamFormat !== 'openai-sse') {
      option.assistantProtocolUnsupported = true;
    }
    const presentation = dedicatedGeneralModelGroup(model, config);
    if (!presentation) {
      genericModels.push(option);
      continue;
    }
    const group = dedicatedGroups.get(presentation.id);
    if (group) group.models.push(option);
    else dedicatedGroups.set(presentation.id, { ...presentation, iconType: 'badge', models: [option] });
  }
  const groups = [...dedicatedGroups.values()];
  if (genericModels.length > 0) {
    groups.push({
      id: 'general-models',
      name: options.genericName || '通用模型',
      description: options.genericDescription || '用户自定义的兼容接口模型',
      iconType: 'badge',
      badgeText: 'GM',
      models: genericModels,
    });
  }
  return groups;
}

/** 请求和预算单独解析通用模型；窗口传入通用项以获得同一规则下的完整目录。 */
export function getAssistantTextModelGroups(
  config: ProviderModelVisibilityConfig, generalModels?: GeneralModelConfig[],
): ModelGroup[] {
  const groups = getConfiguredModelGroups(config, 'ai-text', defaultModelGroups, { surface: 'assistant' });
  if (generalModels) groups.push(...getGeneralModelGroups(generalModels, config, 'ai-text', { surface: 'assistant' }));
  return groups;
}

/** 工作流定义独立存储，列出 API 工作流时须核对它原来绑定的连接。 */
export function isWorkflowModelVisible(workflow: WorkflowDefinition, providers: AppConfig['providers']): boolean {
  if (workflow.adapterType !== 'workflow-api') return true;
  const connectionId = workflow.workflowApi?.connectionId;
  return !!connectionId && Object.hasOwn(providers, connectionId);
}

export function getWorkflowMediaModelOptions(
  workflows: readonly WorkflowDefinition[], providers?: AppConfig['providers'],
): MediaModelOption[] {
  return workflows.flatMap((workflow) => {
    const mediaKind = WORKFLOW_MEDIA_KIND[workflow.category];
    if (!mediaKind || (providers && !isWorkflowModelVisible(workflow, providers))) return [];
    const api = workflow.adapterType === 'workflow-api';
    const cloud = isRunningHubWorkflow(workflow) || api;
    if (cloud && !(api ? workflow.workflowApi : workflow.runninghub)) return [];
    const execution = workflowExecution(workflow);
    return [{
      value: cloud ? execution.model : `comfyui/${workflow.id}`,
      provider: execution.provider,
      label: workflow.name,
      description: api ? '自定义云工作流' : cloud ? `RunningHub ${workflow.runninghub?.kind === 'app' ? 'AI 应用' : '云工作流'}` : 'ComfyUI 工作流',
      iconType: 'badge',
      badgeText: api ? 'WF' : cloud ? 'RH' : 'CF',
      nodeTypes: [workflow.category],
      mediaKind,
      groupId: api ? 'workflow-api' : cloud ? 'runninghubwf' : 'comfyui',
      groupName: api ? '工作流 API' : cloud ? 'RunningHub 工作流' : 'ComfyUI 工作流',
      workflowId: workflow.id,
      providerConfigId: api ? workflow.workflowApi?.connectionId : cloud ? workflow.runninghub?.connectionId : undefined,
    }];
  });
}

/** 节点与对话共用的图片/视频/音频模型目录；传入 workflows 时把 ComfyUI 工作流一并列为可选模型。 */
export function getMediaModelOptions(
  generalModels: GeneralModelConfig[] = [],
  config?: ProviderModelVisibilityConfig,
  workflows: WorkflowDefinition[] = [],
): MediaModelOption[] {
  const mediaTargets: Array<{ mediaKind: MediaModelKind; nodeType: NodeType }> = [
    { mediaKind: 'image', nodeType: 'ai-image' },
    { mediaKind: 'video', nodeType: 'ai-video' },
    { mediaKind: 'audio', nodeType: 'ai-audio' },
  ];
  const builtIn = mediaTargets.flatMap(({ mediaKind, nodeType }) => {
    const groups = config
      ? getConfiguredModelGroups(config, nodeType)
      : defaultModelGroups;
    return groups.flatMap((group) => group.models.flatMap((model) => {
      if (model.provider === 'runninghubwf' || !model.nodeTypes.includes(nodeType)) return [];
      return [{
        ...model,
        groupId: group.id,
        groupName: group.name,
        mediaKind,
      } satisfies MediaModelOption];
    }));
  });

  const custom: MediaModelOption[] = generalModels
    .filter((model) => (
      (model.category === 'image'
        || model.category === 'video'
        || model.category === 'audio')
      && (!config || isProviderCategoryVisible(
        config,
        model.providerConfigId,
        model.category,
      ))
    ))
    .map((model) => {
      const mediaKind: MediaModelKind = model.category === 'image'
        ? 'image'
        : model.category === 'video'
          ? 'video'
          : 'audio';
      const nodeType = mediaKind === 'image'
        ? 'ai-image'
        : mediaKind === 'video'
          ? 'ai-video'
          : 'ai-audio';
      const dedicatedGroup = dedicatedGeneralModelGroup(model, config);
      const audioPurpose = createGeneralModelOption(model, config).audioPurpose;
      return {
        value: `general/${model.id}`,
        provider: 'general',
        label: generalModelLabel(model, config),
        description: describeGeneralModel(model, config),
        inputModalities: model.inputModalities,
        ...(audioPurpose ? { audioPurpose } : {}),
        iconType: 'badge',
        badgeText: mediaKind === 'image' ? '图' : mediaKind === 'video' ? '视' : '音',
        nodeTypes: [nodeType],
        mediaKind,
        groupId: dedicatedGroup?.id || 'general-models',
        groupName: dedicatedGroup?.name || '通用模型',
      };
    });

  const unique = new Map<string, MediaModelOption>();
  for (const model of [...builtIn, ...custom, ...getWorkflowMediaModelOptions(workflows, config?.providers)]) {
    unique.set(`${model.mediaKind}:${model.value}`, model);
  }
  return [...unique.values()];
}

export function findMediaModelOption(
  modelRef: string,
  generalModels: GeneralModelConfig[] = [],
  config?: ProviderModelVisibilityConfig,
  workflows: WorkflowDefinition[] = [],
): MediaModelOption | undefined {
  if (modelRef.startsWith('apimart/') && isLegacyApimartOmni(modelRef)) {
    modelRef = 'apimart/gemini-omni-1.1-flash-ext';
  }
  const normalized = modelRef.startsWith('general/') ? modelRef : `general/${modelRef}`;
  return getMediaModelOptions(generalModels, config, workflows).find(
    (model) => model.value === modelRef || model.value === normalized,
  );
}
