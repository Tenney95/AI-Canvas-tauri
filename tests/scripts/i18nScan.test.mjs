import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('缺词扫描包含静态占位符及条件分支，忽略动态模板和同名成员方法', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'ai-canvas-i18n-'));
  try {
    for (const lang of ['en-US', 'ja-JP', 'ko-KR']) {
      const dir = join(cwd, 'src/i18n/locales', lang);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'sample.ts'), "export default { '已完成 {count} 项': 'Done {count}' };");
    }
    writeFileSync(join(cwd, 'src/sample.tsx'), [
      "t(\n  '已完成 {count} 项', { count });",
      't(`剩余 {count} 项`, { count });',
      "t((mode === '素材类型' ? ('已选素材') : (archived ? `回收站 {trash}` : describe('动态参数'))), { label: '附带数据' });",
      't(`正在处理 ${count} 项`);',
      "other.t('成员 {count}');",
      "// t('注释里的 {count}')",
      "const label = '普通中文';",
    ].join('\n'));
    const script = fileURLToPath(new URL('../../scripts/i18n-scan.mjs', import.meta.url));
    const result = JSON.parse(execFileSync(process.execPath, [script, '--json'], { cwd, encoding: 'utf8' }));
    expect(result.wrappedCount).toBe(4);
    expect(result.missing).toEqual({ enUS: 3, jaJP: 3, koKR: 3 });
    expect(result.bare.map((entry) => entry.text)).toEqual(['素材类型', '动态参数', '附带数据', '普通中文']);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
