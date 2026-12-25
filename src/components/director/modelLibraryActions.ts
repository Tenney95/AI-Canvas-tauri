import type { CinemaModelEntry, CinemaModelVersion } from '../../types/cinemaLibrary';
import { saveBinaryToLocalFile } from '../../services/fileService';
import { loadModelBytes } from '../../services/director/cinema/libraryFiles';

export function cinemaImportError(error: unknown) {
  if (error instanceof Error && error.message === '仅支持内嵌几何与纯色材质的静态三角网格 GLB') {
    return '请使用自包含的静态三角网格 GLB，移除动画、压缩和外部资源。';
  }
  return error instanceof Error && [
    '请选择不超过 64 MB 的 GLB 文件', '请选择不超过 2 MB 的 Sculta 源文件', '该网格已有其他源文件，请先导出新的 GLB',
    '模型过于复杂，超出精渲上限', 'Sculta 源文件无效',
    '贴图仅支持限额内的内嵌 PNG 或 JPEG 基础色',
  ].includes(error.message) ? error.message : '入库失败，请检查文件、资产名和项目空间';
}

export async function saveModelCopy(
  projectId: string, entry: CinemaModelEntry, version: CinemaModelVersion, source: boolean, signal: AbortSignal,
) {
  const ref = source ? version.source : version.file;
  if (!ref) return;
  const kind = source ? 'sculta' : version.kind;
  const ext = kind === 'shape' ? 'json' : kind;
  const bytes = await loadModelBytes(projectId, ref, kind);
  await saveBinaryToLocalFile(bytes, `${entry.name} - v${entry.versions.indexOf(version) + 1}.${ext}`,
    [{ name: ext.toUpperCase(), extensions: [ext] }], { assertCurrent: () => signal.throwIfAborted() });
}
