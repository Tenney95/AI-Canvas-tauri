import { invoke } from '@tauri-apps/api/core';
import { message, save } from '@tauri-apps/plugin-dialog';
import { exists } from '@tauri-apps/plugin-fs';
import { t } from '../../i18n';
import { hasControlCharacters } from '../../utils/controlCharacters';
import { PROJECT_ARCHIVE_EXTENSION } from './projectTransferTypes';

export interface ProjectArchiveDestination {
  outputPath: string;
  overwriteToken?: string;
}

const suffix = `.${PROJECT_ARCHIVE_EXTENSION}`;

function isArchiveName(name: string): boolean {
  return name.length > suffix.length && name.toLowerCase().endsWith(suffix) && !hasControlCharacters(name);
}

function selectOutput(defaultPath: string) {
  return save({ title: t('导出项目包'), defaultPath,
    filters: [{ name: t('AI Canvas 项目包'), extensions: [PROJECT_ARCHIVE_EXTENSION] }] });
}

/** 重命名必须再次经保存框授权，建议名和覆盖凭据都只用于当前选择。 */
export async function chooseProjectArchiveDestination(
  defaultPath: string, conflictPath?: string,
): Promise<ProjectArchiveDestination | null> {
  let outputPath = conflictPath ?? await selectOutput(defaultPath);
  let inspectConflict = conflictPath !== undefined;
  while (outputPath) {
    // 保留原始目录（含盘符、UNC 和 POSIX 根），不改写选择器授予的路径。
    const separator = outputPath.startsWith('/') ? outputPath.lastIndexOf('/')
      : Math.max(outputPath.lastIndexOf('/'), outputPath.lastIndexOf('\\'));
    const name = outputPath.slice(separator + 1);
    if (!isArchiveName(name)) throw new Error(t('请使用 .aicanvas 扩展名保存项目包。'));
    if (!inspectConflict && !(await exists(outputPath))) return { outputPath };

    const inspected = await invoke<{ suggestedName: string; overwriteToken: string } | null>(
      'pack_project_archive', { entries: [], outputPath, inspectOutput: true },
    );
    if (inspected === null) return { outputPath };
    const { suggestedName, overwriteToken } = inspected;
    if (typeof suggestedName !== 'string' || !isArchiveName(suggestedName) || /[/\\:]/.test(suggestedName)
        || typeof overwriteToken !== 'string' || !overwriteToken.trim()) {
      throw new Error(t('无法核实导出位置，请重新选择。'));
    }

    const buttons = { yes: t('重命名'), no: t('覆盖'), cancel: t('取消') };
    const choice = await message(t('“{name}”已存在。覆盖会替换原文件，重命名只改变本次导出的文件名。', { name }),
      { title: t('导出项目包'), kind: 'warning', buttons });
    if (choice === buttons.no) return { outputPath, overwriteToken };
    if (choice !== buttons.yes) return null;
    outputPath = await selectOutput(outputPath.slice(0, separator + 1) + suggestedName);
    inspectConflict = false;
  }
  return null;
}
