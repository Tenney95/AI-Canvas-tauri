/**
 * i18n — 回归测试：i18n runtime。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectLocale, getLocale, normalizeLocale, setLocale, t } from '../../src/i18n';
import enUS from '../../src/i18n/locales/en-US/index';
import jaJP from '../../src/i18n/locales/ja-JP';
import koKR from '../../src/i18n/locales/ko-KR';
import { IMAGE_HOSTING_TEMPLATES, PUBLIC_IMAGE_HOSTING_TEMPLATES } from '../../src/services/imageHostingTemplates';

afterEach(() => {
  setLocale('zh-CN');
});

describe('i18n runtime', () => {
  it('falls back to the Chinese source text when a translation is missing', () => {
    setLocale('en-US');
    expect(t('这条文案没有英文词条')).toBe('这条文案没有英文词条');
  });

  it('translates and interpolates named placeholders', () => {
    setLocale('en-US');
    expect(t('设置')).toBe('Settings');
    expect(t('发现新版本 v{version}', { version: '1.2.3' })).toBe('New version v1.2.3 available');
  });

  it('distinguishes the skip action in the entry guide from a skipped agent step', () => {
    setLocale('en-US');
    expect(t('跳过引导')).toBe('Skip guide');
    expect(t('跳过')).toBe('Skipped');
    setLocale('ja-JP');
    expect(t('跳过引导')).toBe('ガイドをスキップ');
    setLocale('ko-KR');
    expect(t('跳过引导')).toBe('안내 건너뛰기');
    expect(t('跳过')).toBe('건너뜀');
  });

  it('translates into Japanese and Korean', () => {
    setLocale('ja-JP');
    expect(t('设置')).toBe('設定');
    expect(t('新建项目')).toBe('新規プロジェクト');

    setLocale('ko-KR');
    expect(t('设置')).toBe('설정');
    expect(t('新建项目')).toBe('새 프로젝트');
  });

  it.each(['en-US', 'ja-JP', 'ko-KR'])('图床设置和连接上传模板随界面语言切换到 %s', (locale) => {
    setLocale(locale);
    const keys = [
      '图床设置',
      '本地图片、视频和音频需要公网链接，且当前连接没有对应上传方式时，使用这里的服务。',
      '保存图床设置',
      '沿用当前连接 API Key（仅同源）',
      ...IMAGE_HOSTING_TEMPLATES.map((item) => item.label),
      ...PUBLIC_IMAGE_HOSTING_TEMPLATES.flatMap((item) => [item.label, item.description]),
    ].filter((key) => /[\u4e00-\u9fff]/.test(key));
    expect(keys.filter((key) => t(key) === key)).toEqual([]);
    expect(t('模板单张上传上限：{size}', { size: '20 MB' })).toContain('20 MB');
  });

  it.each(['en-US', 'ja-JP', 'ko-KR'])('TOS 上传表单的凭据和区域提示使用 %s', (locale) => {
    setLocale(locale);
    const keys = [
      '私有 TOS 参考素材上传', 'TOS Access Key（AK）', '填写 TOS Access Key',
      'TOS Secret Key（SK）', '填写 TOS Secret Key', '清除 TOS 配置',
      '连接已保存，旧 TOS 凭据清理未完成',
    ];
    expect(keys.filter((key) => t(key) === key)).toEqual([]);
    expect(t('北京（cn-beijing）')).toContain('cn-beijing');
  });

  it.each(['en-US', 'ja-JP', 'ko-KR'])('存储检查的扫描状态和永久删除提示使用 %s', (locale) => {
    setLocale(locale);
    const keys = [
      '项目回收站', '扫描未完成（{reason}），暂不提供清理操作。请重新扫描。',
      '符号链接未纳入扫描', '文件在扫描时发生变化', '确认永久删除',
      '文件将从磁盘永久删除，不进入回收站。执行前会再次核对引用，仍被引用或无法确认的文件会保留。',
    ];
    expect(keys.filter((key) => t(key) === key)).toEqual([]);
    const preview = t('{count} 个文件 · 预计释放 {size}', { count: 3, size: '8 MiB' });
    expect(preview).toContain('3');
    expect(preview).toContain('8 MiB');
  });

  it.each(['en-US', 'ja-JP', 'ko-KR'])('Muse 连接状态和原生导航提示使用 %s', (locale) => {
    setLocale(locale);
    const keys = [
      '网页登录', 'Muse 账号未登录', 'Muse 会话已保存，待验证', 'Muse 会话已失效', 'Muse 账号已登录',
      'Muse 有任务占用，请先继续查询原任务或到官网核对状态。', '已在 Muse 核对，解除占用',
      'Muse 原生导航诊断', 'WebView2 报告：域名无法解析', '下载导航已被应用阻止',
    ];
    expect(keys.filter((key) => t(key) === key)).toEqual([]);
  });

  it('keeps unknown placeholders literal instead of printing undefined', () => {
    setLocale('en-US');
    expect(t('资产 · 新增短剧资产 ({count})')).toBe('Assets · {count} new drama asset(s)');
  });

  it('normalizes BCP-47 tags and falls back to Chinese for unsupported languages', () => {
    expect(normalizeLocale('zh-Hans-CN')).toBe('zh-CN');
    expect(normalizeLocale('en-GB')).toBe('en-US');
    expect(normalizeLocale('ja')).toBe('ja-JP');
    expect(normalizeLocale('ja-JP')).toBe('ja-JP');
    expect(normalizeLocale('ko')).toBe('ko-KR');
    expect(normalizeLocale('ko-KR')).toBe('ko-KR');
    expect(normalizeLocale('fr-FR')).toBe('zh-CN');
    expect(normalizeLocale(undefined)).toBe('zh-CN');
  });

  it('treats an empty language setting as "follow the system"', () => {
    setLocale('en-US');
    setLocale(undefined);
    expect(getLocale()).toBe(detectLocale());
  });
});

/**
 * 中文原文即 key：改动源码里的中文文案会静默丢失翻译。
 * 这条用例扫描全仓，把已经不存在于源码的词条揪出来。
 * en-US 是基准字典，ja-JP / ko-KR 的 key 集合必须与之完全一致。
 */
describe('locale dictionaries', () => {
  const SOURCE_ROOTS = [join(__dirname, '../../src'), join(__dirname, '../../src-tauri/src')];
  const DICTS = { enUS, jaJP, koKR } as const;

  function collectSources(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      // 词条文件本身当然包含 key，扫描时必须跳过，否则这条用例永远通过
      if (entry.name === 'locales') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) collectSources(full, out);
      else if (/\.(?:tsx?|rs)$/.test(entry.name)) out.push(readFileSync(full, 'utf8'));
    }
    return out;
  }

  // 全仓同步文件扫描随源码增长，单独预留 CI 文件 I/O 预算，不改变扫描或断言范围。
  it('has no entry whose Chinese source text disappeared from the codebase', () => {
    const sources = SOURCE_ROOTS.flatMap((root) => collectSources(root)).join('\n');
    // 多个字典共用大量 key，每个唯一 key 只扫描一次源码，保留逐字典的完整断言。
    const keys = new Set(Object.values(DICTS).flatMap((dict) => Object.keys(dict)));
    // 含反斜杠或换行的 key 会被 TS 转义改写，源码原始文本与运行时字符串值不一致，
    // 无法可靠比对，跳过这类 key 的孤儿检测。
    const missingKeys = new Set([...keys].filter(
      (key) => !key.includes('\\') && !key.includes('\n') && !sources.includes(key),
    ));
    for (const [name, dict] of Object.entries(DICTS)) {
      const orphans = Object.keys(dict).filter(
        (key) => missingKeys.has(key),
      );
      expect(orphans, `${name} 存在源码中已消失的孤儿词条`).toEqual([]);
    }
  }, 60_000);

  it('has the same keys in every supported dictionary', () => {
    // 三语同步维护；新增界面词条时同时补齐英文、日文和韩文。
    const base = Object.keys(enUS).sort();
    for (const [name, dict] of Object.entries(DICTS)) {
      expect(Object.keys(dict).sort(), `${name} 与 en-US 的 key 集合不一致`).toEqual(base);
    }
  });

  it('declares the same placeholders on both sides of every entry', () => {
    const placeholders = (text: string) => (text.match(/\{(\w+)\}/g) ?? []).sort();
    for (const [name, dict] of Object.entries(DICTS)) {
      const mismatched = Object.entries(dict)
        .filter(([zh, value]) => placeholders(zh).join() !== placeholders(value).join())
        .map(([zh]) => zh);
      expect(mismatched, `${name} 存在占位符不一致的词条`).toEqual([]);
    }
  });
});
