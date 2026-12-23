import { describe, expect, it } from 'vitest';
import {
  classifyDroppedProjectPaths,
  formatBackupSize,
  isOfflineProbeStatus,
  isProjectManifestFilePath,
  sortBackupsNewestFirst,
} from '../../src/services/projectStore/openRouting';
import enUS from '../../src/i18n/locales/en-US/index';
import jaJP from '../../src/i18n/locales/ja-JP';
import koKR from '../../src/i18n/locales/ko-KR';

const STAGE3_REQUIRED_I18N_KEYS = [
  '打开 / 导入',
  '打开项目文件夹 / project.aicproj，或导入 .aicanvas 项目包',
  '打开 / 导入项目',
  '打开项目文件夹',
  '打开工程文件 / 导入项目包',
  '原地打开项目',
  '作为独立副本打开',
  '按项目搬家重绑',
  '从备份恢复并打开',
  '在此文件夹初始化新项目',
  '原地升级并打开',
  '存放位置',
  '默认保存根目录',
  '选择目录',
  '恢复默认',
  '脱机',
  '库损坏',
  '外部',
  '重新定位文件夹',
  '从列表移除',
  '重新检测',
  '确认移除',
  '项目文件夹原位升级',
  '一键全部落盘',
] as const;

describe('projectStore stage 3 open/import routing & i18n parity', () => {
  it('按扩展名与数量准确分流拖放路径（.aicanvas 归档 vs 文件夹/project.aicproj）', () => {
    expect(classifyDroppedProjectPaths([])).toEqual({ kind: 'invalid', reason: 'empty' });
    expect(classifyDroppedProjectPaths(['   '])).toEqual({ kind: 'invalid', reason: 'empty' });
    expect(classifyDroppedProjectPaths(['D:/a.aicanvas', 'D:/b.aicanvas'])).toEqual({
      kind: 'invalid',
      reason: 'multiple',
    });

    expect(classifyDroppedProjectPaths(['D:/Exports/demo.aicanvas'])).toEqual({
      kind: 'archive',
      path: 'D:/Exports/demo.aicanvas',
    });
    expect(classifyDroppedProjectPaths(['E:\\Share\\PROJECT.AICANVAS'])).toEqual({
      kind: 'archive',
      path: 'E:\\Share\\PROJECT.AICANVAS',
    });

    expect(classifyDroppedProjectPaths(['D:/Work/MyFilm/project.aicproj'])).toEqual({
      kind: 'folder-or-manifest',
      path: 'D:/Work/MyFilm/project.aicproj',
    });
    expect(classifyDroppedProjectPaths(['E:/ExternalDrive/ShortDrama'])).toEqual({
      kind: 'folder-or-manifest',
      path: 'E:/ExternalDrive/ShortDrama',
    });
  });

  it('识别 project.aicproj 入口文件名与离线探测状态', () => {
    expect(isProjectManifestFilePath('D:/Film/project.aicproj')).toBe(true);
    expect(isProjectManifestFilePath('D:\\Film\\PROJECT.AICPROJ')).toBe(true);
    expect(isProjectManifestFilePath('D:/Film/demo.aicanvas')).toBe(false);
    expect(isProjectManifestFilePath('D:/Film')).toBe(false);

    expect(isOfflineProbeStatus('offline')).toBe(true);
    expect(isOfflineProbeStatus('timeout')).toBe(true);
    expect(isOfflineProbeStatus('mismatch')).toBe(true);
    expect(isOfflineProbeStatus('online')).toBe(false);
    expect(isOfflineProbeStatus('corrupt')).toBe(false);
    expect(isOfflineProbeStatus(undefined)).toBe(false);
  });

  it('备份列表按时间倒序排列并正确格式化体积', () => {
    const sorted = sortBackupsNewestFirst([
      { fileName: 'snap-01.db', createdAt: 1000, bytes: 512 },
      { fileName: 'snap-03.db', createdAt: 3000, bytes: 2048 },
      { fileName: 'snap-02.db', createdAt: 2000, bytes: 1024 * 1024 * 2 },
    ]);
    expect(sorted.map((item) => item.fileName)).toEqual(['snap-03.db', 'snap-02.db', 'snap-01.db']);
    expect(formatBackupSize(0)).toBe('0 B');
    expect(formatBackupSize(512)).toBe('512 B');
    expect(formatBackupSize(2048)).toBe('2.0 KB');
    expect(formatBackupSize(2 * 1024 * 1024)).toBe('2.00 MB');
  });

  it('阶段 3 全部新增中文文案已同步英、日、韩三语词典', () => {
    for (const key of STAGE3_REQUIRED_I18N_KEYS) {
      expect(enUS[key], `en-US missing: ${key}`).toBeTruthy();
      expect(jaJP[key], `ja-JP missing: ${key}`).toBeTruthy();
      expect(koKR[key], `ko-KR missing: ${key}`).toBeTruthy();
    }
  });
});
