/**
 * 将 MCP stdio 适配器和 CLI 分别打包为独立的 Node 脚本。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outdir = resolve(projectRoot, 'src-tauri', 'resources');
const names = ['ai-canvas-mcp.mjs', 'ai-canvas-cli.mjs'];

const result = await build({
  entryPoints: names.map((name) => resolve(projectRoot, 'scripts', name)),
  outdir,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'esm',
  minifyWhitespace: true,
  sourcemap: false,
  legalComments: 'none',
  write: false,
});

const outputs = names.map((name) => {
  const path = resolve(outdir, name);
  const bundled = result.outputFiles.find((file) => file.path === path)?.text;
  if (!bundled) throw new Error('缺少构建产物 ' + name);
  return { path, text: bundled.replace(/[ \t]+$/gm, '') };
});
await mkdir(outdir, { recursive: true });
await Promise.all(outputs.map(({ path, text }) => writeFile(path, text, 'utf8')));
