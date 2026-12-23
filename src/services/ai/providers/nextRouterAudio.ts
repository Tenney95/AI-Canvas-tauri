import type { ProviderModelSelection } from '../../../types';
import type {
  AudioModelCapability, AudioOutputFormat, ModelExecutionProfile, ModelProtocolPollResponseConfig, ProtocolJsonValue,
} from '../../../types/aiTypes';
import { comparableProtocol } from '../modelProtocol';
import type { ModelProtocolVariables } from '../modelProtocolTypes';

// 仅 API 站。https://labs.next-router.org/v1/reference/openapi.json?platform=api
function audioModel(id: string, name: string, path: string, body: ProtocolJsonValue, task?: {
  idPath: string; pollPath: string; response: ModelProtocolPollResponseConfig;
}): ProviderModelSelection {
  return {
    id, name, provider: 'next-router', category: 'audio', inputModalities: ['text'],
    executionProfile: { preset: 'custom', protocol: {
      version: 2, mode: task ? 'async' : 'sync', auth: { type: 'bearer' },
      submit: { method: 'POST', path, pathMode: 'origin', bodyEncoding: 'json', body },
      response: task ? { type: 'json', taskIdPath: task.idPath, errorPath: 'message' } : { type: 'binary' },
      ...(task ? { poll: { method: 'GET' as const, path: task.pollPath, pathMode: 'origin' as const,
        intervalMs: 3000, response: task.response } } : {}),
    } },
  };
}

export const NEXT_ROUTER_AUDIO_MODELS: readonly ProviderModelSelection[] = [
  audioModel('tts-1-hd', 'TTS-1 HD', '/v1/audio/speech', {
    model: '{{model}}', input: '{{prompt}}', voice: '{{audioVoice}}', response_format: '{{audioFormat}}', speed: '{{audioSpeed}}',
  }),
  audioModel('qwen3-tts-flash', 'Qwen3 TTS Flash', '/v1/audio/speech', {
    model: '{{model}}', input: '{{prompt}}', voice: '{{audioVoice}}',
  }),
  audioModel('eleven_v4', 'Eleven v4', '/elevenlabs/v1/tasks', {
    model: 'eleven_v4/text-to-speech', input: { text: '{{prompt}}', voice_id: '{{audioVoice}}',
      voice_settings: { speed: '{{audioSpeed}}' } },
  }, {
    idPath: 'data.task_id', pollPath: '/elevenlabs/v1/tasks/{{submit.data.task_id}}',
    response: { statusPath: 'status', successValues: ['completed'], failureValues: ['failed'],
      errorPath: 'error', result: { urlPath: 'outputs.0' } },
  }),
  audioModel('suno-v6.1', 'Suno v6.1', '/suno-music/submit/music', {
    model: '{{model}}', input_type: '10', gpt_description_prompt: '{{prompt}}',
  }, {
    idPath: 'data', pollPath: '/suno-music/fetch/{{submit.data}}',
    response: { statusPath: 'data.status', successValues: ['SUCCESS'], failureValues: ['FAILURE'],
      errorPath: 'data.fail_reason', result: { urlPath: 'data.data.clips.0.audio_url' } },
  }),
  // 播客复用视频任务端点，video_url 指向 MP3，只接收主题描述。
  audioModel('muse-podcast', 'Muse Podcast', '/v1/videos', { model: '{{model}}', prompt: '{{prompt}}' }, {
    idPath: 'id', pollPath: '/v1/videos/{{submit.id}}',
    response: { statusPath: 'status', successValues: ['completed'], failureValues: ['failed', 'cancelled', 'expired'],
      errorPath: 'error.message', result: { urlPath: 'video_url' } },
  }),
];

export function usesNextRouterAudioProtocol(id: string, profile?: ModelExecutionProfile): boolean {
  const model = NEXT_ROUTER_AUDIO_MODELS.find((item) => item.id === id);
  const actual = comparableProtocol(profile);
  return !!model && !!actual && actual === comparableProtocol(model.executionProfile);
}

export function getNextRouterAudioCapability(id: string): AudioModelCapability | undefined {
  switch (id) {
    case 'tts-1-hd':
      return { kind: 'speech', supportsVoiceReference: false, voiceInput: 'select', defaultVoice: 'alloy',
        voices: ['alloy', 'ash', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer'],
        formats: ['mp3', 'opus', 'aac', 'flac', 'wav'], defaultFormat: 'mp3',
        speed: { min: 0.25, max: 4, step: 0.05, default: 1 } };
    case 'qwen3-tts-flash':
      return { kind: 'speech', supportsVoiceReference: false, voiceInput: 'select', defaultVoice: 'Cherry',
        voices: ['Cherry', 'Ethan', 'Nofish', 'Jennifer', 'Ryan', 'Katerina', 'Elias', 'Jada', 'Dylan',
          'Sunny', 'Li', 'Marcus', 'Roy', 'Peter', 'Rocky', 'Kiki', 'Eric'] };
    case 'eleven_v4':
      return { kind: 'speech', supportsVoiceReference: false, voiceInput: 'id', defaultVoice: '21m00Tcm4TlvDq8ikWAM',
        speed: { min: 0.7, max: 1.2, step: 0.05, default: 1 } };
    case 'suno-v6.1':
      return { kind: 'music', supportsVoiceReference: false,
        musicControls: { title: true, lyrics: true, bpm: false, duration: false, autoGenerateLyrics: false } };
  }
}

export function prepareNextRouterAudio(id: string, profile: ModelExecutionProfile, variables: ModelProtocolVariables,
  autoGenerateLyrics?: boolean) {
  const capability = getNextRouterAudioCapability(id);
  const { prompt, audioSpeed, audioFormat, audioVoice, musicTitle, musicLyrics, musicBpm, duration } = variables;
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Next Router 音频生成内容不能为空');
  // 播客没有参数面板，切换模型后旧的音色、歌词等隐藏参数不应阻止提交。
  if (id === 'muse-podcast') return { variables: { model: id, prompt }, profile };
  if (autoGenerateLyrics) throw new Error('Next Router 不支持单独生成歌词，请关闭「自动生成歌词」');
  if (musicBpm != null || duration != null) throw new Error('Next Router 当前音频模型不支持 BPM 或固定时长');
  if (capability?.kind !== 'speech' && (audioVoice || audioFormat || audioSpeed != null)) {
    throw new Error('Next Router 音乐不支持语音参数');
  }
  if (capability?.kind === 'music') {
    if (prompt.length > 200) throw new Error('Suno 歌曲描述或风格不能超过 200 个字符');
    if (musicTitle || musicLyrics) {
      if (typeof musicTitle !== 'string' || !musicTitle.trim() || typeof musicLyrics !== 'string' || !musicLyrics.trim()) {
        throw new Error('自定义 Suno 歌词时请同时填写标题和歌词，并在提示词中描述风格');
      }
      if (musicLyrics.length > 3000) throw new Error('Suno 歌词不能超过 3000 个字符');
      // 只替换本次提交正文，保留原连接的任务查询合同，不改用户保存的协议。
      const protocol = profile.protocol!;
      const body = { model: '{{model}}', input_type: '20', prompt: '{{musicLyrics}}', tags: '{{prompt}}', title: '{{musicTitle}}' };
      return { variables, profile: { ...profile, protocol: { ...protocol, submit: { ...protocol.submit, body } } } };
    }
    return { variables, profile };
  }
  if (musicTitle || musicLyrics) throw new Error('Next Router 语音不接受歌曲标题或歌词');
  if (!capability) throw new Error('未找到 Next Router 音频模型');
  const limit = id === 'eleven_v4' ? 5000 : 4096;
  if (prompt.length > limit) throw new Error(`Next Router 朗读文本不能超过 ${limit} 个字符`);
  const voice = audioVoice ?? capability.defaultVoice;
  if (typeof voice !== 'string' || !voice.trim() || voice.length > 256 || /\s/.test(voice) ||
    capability.voices && !capability.voices.includes(voice)) throw new Error('请选择或填写该模型支持的音色 ID');
  const format = audioFormat ?? capability.defaultFormat;
  if (format !== undefined && !capability.formats?.includes(format as AudioOutputFormat)) throw new Error('该语音模型不支持所选输出格式');
  const speed = audioSpeed ?? capability.speed?.default;
  if (speed !== undefined && (typeof speed !== 'number' || !Number.isFinite(speed) || !capability.speed ||
    speed < capability.speed.min || speed > capability.speed.max)) throw new Error('该语音模型不支持所选语速');
  return { profile, variables: { ...variables, audioVoice: voice, audioSpeed: speed, audioFormat: format } };
}
