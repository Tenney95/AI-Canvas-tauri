/** 原生作品目录的本地归属标记与目录工程库元数据保留给项目仓储。 */
export const NATIVE_PROJECT_BINDING_FILE = '.ai-canvas-native-project.json';
export const PROJECT_STORE_MANIFEST_FILE = 'project.aicproj';
export const PROJECT_STORE_META_DIR = '.aicanvas';

/**
 * 识别目录工程库保留元数据路径：
 * - 根目录入口清单 `project.aicproj`
 * - 工程库隐藏目录 `.aicanvas` 及其任意子文件（如 `.aicanvas/project.db`）
 * 不误伤普通导出归档文件（如 `demo.aicanvas`）。
 */
export function isProjectStoreMetaPath(nameOrPath: string): boolean {
  if (!nameOrPath) return false;
  const segments = nameOrPath.split(/[\\/]+/).filter(Boolean);
  if (!segments.length) return false;
  if (segments[segments.length - 1].toLowerCase() === PROJECT_STORE_MANIFEST_FILE) return true;
  return segments.some((segment) => segment.toLowerCase() === PROJECT_STORE_META_DIR);
}

export function isNativeProjectBindingFile(nameOrPath: string): boolean {
  if (!nameOrPath) return false;
  const name = nameOrPath.slice(Math.max(nameOrPath.lastIndexOf('/'), nameOrPath.lastIndexOf('\\')) + 1);
  return name.toLowerCase() === NATIVE_PROJECT_BINDING_FILE || isProjectStoreMetaPath(nameOrPath);
}
