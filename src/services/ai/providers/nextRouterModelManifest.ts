import type { ProviderModelSelection } from '../../../types';
import { NEXT_ROUTER_AUDIO_MODELS } from './nextRouterAudio';
import { NEXT_ROUTER_IMAGE_MODELS } from './nextRouterImage';
import { NEXT_ROUTER_VIDEO_MODELS } from './nextRouterVideoManifest';

export const NEXT_ROUTER_BASE_URL = 'https://api.openai-next.com/v1';

// Credits 的 API 站与 Draw 站目录不同。只登记画布已接入的精确型号。
const TEXT_IDS = [
  'claude-fable-5-1', 'claude-opus-5-5',
  'gpt-6.3-astra', 'gpt-6.2-sol',
  'gemini-4-argon', 'gemini-4-carbon', 'gemini-4-helium', 'gemini-4-hydrogen', 'gemini-4-neon',
  'grok-4.6', 'deepseek-v4.1-flash',
];

export const NEXT_ROUTER_MODEL_MANIFEST: readonly ProviderModelSelection[] = [
  ...TEXT_IDS.map((id): ProviderModelSelection => ({
    id, name: id, provider: 'next-router', category: 'text', inputModalities: ['text', 'image'],
    executionProfile: { preset: 'openai-chat' },
  })),
  ...NEXT_ROUTER_IMAGE_MODELS,
  ...NEXT_ROUTER_VIDEO_MODELS,
  ...NEXT_ROUTER_AUDIO_MODELS,
];
