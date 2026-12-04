/**
 * mediaReferenceMemoryGuards — 回归测试：媒体引用内存守卫接线。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function source(relativePath: string): string {
  return readFileSync(new URL(`../../src/services/ai/${relativePath}`, import.meta.url), 'utf8');
}

describe('媒体引用内存守卫接线', () => {
  it('图片上传透传调用方取消信号', () => {
    // 这里守住上传调用的取消信号，具体连接分流由请求用例覆盖。
    expect(source('generateImage.ts')).toMatch(
      /resolveImageUrlArray\(allImageUrls,[^\n]*,\s*signal\)/,
    );
  });

  it('通用视频的音视频引用共享一个请求级 Data URL 总预算', () => {
    const videoSource = source('generateVideo.ts');
    expect(videoSource).toContain("const dataUrlBudget = createMediaDataUrlBudget('本次视频模型参考媒体',");
    expect(videoSource).toContain('Math.min(MEDIA_DATA_URL_TOTAL_MAX_BYTES, inlineLimit)');
    expect(videoSource).toContain("originalReferences, 'video', dataUrlBudget, signal");
    expect(videoSource).toContain("originalReferences, 'audio', dataUrlBudget, signal");
  });

  it('通用音频引用按顺序转换并检查取消信号', () => {
    const audioSource = source('generateAudio.ts');
    expect(audioSource).toContain('for (const reference of audioReferences)');
    expect(audioSource).toContain("mode: provider ? 'publicUrl' : 'dataUrl', kind: 'audio', signal, dataUrlBudget: budget");
    expect(audioSource).toContain('...(provider ? { provider } : {})');
    expect(audioSource).toContain("if (signal?.aborted) throw signal.reason ?? new DOMException('请求已取消', 'AbortError')");
    expect(audioSource).not.toMatch(
      /Promise\.all\(references\.filter\(\(reference\) => reference\.kind === 'audio'\)/,
    );
  });
});
