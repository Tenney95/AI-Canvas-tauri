/** 新归档发布使用专用目录，已持久化的旧目录仍可读取。 */
export const PROJECT_ARCHIVE_ASSETS_DIRECTORY = 'archive-assets';
export const LEGACY_PROJECT_ARCHIVE_ASSETS_DIRECTORY = 'imports';
export const PROJECT_ARCHIVE_ASSETS_DIRECTORIES = [PROJECT_ARCHIVE_ASSETS_DIRECTORY, LEGACY_PROJECT_ARCHIVE_ASSETS_DIRECTORY] as const;
export const PROJECT_MANUSCRIPT_VERSIONS_DIRECTORY = 'manuscripts/episode-script-versions';
export const PROJECT_CHARACTER_VISUAL_DIRECTORY = 'Library/character-visual';
export const PROJECT_CINEMA_LIBRARY_DIRECTORY = 'director/library';
export const REFERENCE_ONLY_PROJECT_ASSET_DIRECTORIES = [
  ...PROJECT_ARCHIVE_ASSETS_DIRECTORIES, PROJECT_MANUSCRIPT_VERSIONS_DIRECTORY, PROJECT_CHARACTER_VISUAL_DIRECTORY,
  PROJECT_CINEMA_LIBRARY_DIRECTORY,
] as const;

export function isProjectArchiveAssetsDirectory(segment: string): boolean {
  const directory = segment.toLowerCase();
  return directory === PROJECT_ARCHIVE_ASSETS_DIRECTORY || directory === LEGACY_PROJECT_ARCHIVE_ASSETS_DIRECTORY;
}

export function isProjectArchiveAssetPath(relativePath: string): boolean {
  return projectArchiveAssetSuffix(relativePath) !== undefined;
}

export function projectArchiveAssetSuffix(relativePath: unknown): string | undefined {
  if (typeof relativePath !== 'string') return undefined;
  const separator = relativePath.indexOf('/');
  return separator > 0 && isProjectArchiveAssetsDirectory(relativePath.slice(0, separator))
    ? relativePath.slice(separator + 1) : undefined;
}

export function isNativeProjectUpdateSourceRef(sourceRef: string | undefined, operationId: string): sourceRef is string {
  return typeof sourceRef === 'string' && projectArchiveAssetSuffix(sourceRef) === `native-update-${operationId}`;
}

/** 版本稿、角色草稿、三维库和归档发布只在有明确引用时进入项目包。 */
export function isReferenceOnlyProjectAssetPath(path: string): boolean {
  const normalized = path.toLowerCase();
  return REFERENCE_ONLY_PROJECT_ASSET_DIRECTORIES.some((directory) => normalized.startsWith(`${directory.toLowerCase()}/`));
}
