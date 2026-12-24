/**
 * projectDirectoryRules — 回归测试：按 Windows / macOS / 其他平台返回对应目录选择限制。
 */
import { describe, expect, it } from 'vitest';
import {
  detectDirectoryRulesPlatform,
  getProjectDirectoryRules,
} from '../../src/utils/projectDirectoryRules';

describe('projectDirectoryRules', () => {
  it('detects macOS, Windows, and generic platforms cleanly', () => {
    expect(detectDirectoryRulesPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel')).toBe('macos');
    expect(detectDirectoryRulesPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Win32')).toBe('windows');
    expect(detectDirectoryRulesPlatform('Mozilla/5.0 (X11; Linux x86_64)', 'Linux x86_64')).toBe('other');
  });

  it('returns Windows-specific restricted paths and recommended example', () => {
    const rules = getProjectDirectoryRules('windows');
    expect(rules.title).toContain('Windows');
    expect(rules.compact).toContain('Program Files');
    expect(rules.items.join(' ')).toContain('Program Files (x86)');
    expect(rules.items.join(' ')).toContain('目录联接');
    expect(rules.recommended).toContain('D:\\AICanvasProjects');
  });

  it('returns macOS-specific restricted paths and recommended example', () => {
    const rules = getProjectDirectoryRules('macos');
    expect(rules.title).toContain('macOS');
    expect(rules.compact).toContain('/Applications');
    expect(rules.items.join(' ')).toContain('/System');
    expect(rules.items.join(' ')).toContain('.app');
    expect(rules.recommended).toContain('~/Documents/AICanvas');
  });
});
