import { describe, expect, it, vi } from 'vitest';
import {
  isProjectStoreError,
  parseProjectStoreError,
  ProjectStoreClientError,
} from '../../src/services/projectStore/types';
import {
  decodeCoverDataUrl,
  encodeCoverBytesToDataUrl,
  projectStoreRecoverBackup,
} from '../../src/services/projectStore/client';
import {
  isNativeProjectBindingFile,
  isProjectStoreMetaPath,
} from '../../src/utils/nativeProjectBindingFile';
import {
  classifyStorageError,
  describeStorageError,
} from '../../src/services/storageQuota';

describe('projectStore client & metadata protection', () => {
  it('备份恢复透传原始选择凭据或拖入路径，项目库按 ID 恢复不附加目录', async () => {
    const invoke = vi.fn().mockResolvedValue({ fileName: 'snapshot.db', createdAt: 1, bytes: 100 });
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
    try {
      const projectId = 'p2-11111111-1111-4111-8111-111111111111';
      for (const candidate of [{ candidateId: 'picker' }, { droppedPath: '/project/project.aicproj' }]) {
        await projectStoreRecoverBackup(projectId, 'snapshot.db', candidate);
        expect(invoke).toHaveBeenLastCalledWith('project_store_recover_backup', {
          projectId, backupName: 'snapshot.db', candidate,
        }, undefined);
      }
      await projectStoreRecoverBackup(projectId);
      expect(invoke).toHaveBeenLastCalledWith('project_store_recover_backup', { projectId }, undefined);
    } finally { vi.unstubAllGlobals(); }
  });

  it('结构化解析 Rust ProjectStoreError（对象、JSON 字符串、Error 包装）', () => {
    const fromObject = parseProjectStoreError({
      code: 'directoryUnavailable',
      message: '目录脱机',
      recoverable: true,
    });
    expect(isProjectStoreError(fromObject)).toBe(true);
    expect(fromObject?.code).toBe('directoryUnavailable');
    expect(fromObject?.recoverable).toBe(true);

    const fromJson = parseProjectStoreError(JSON.stringify({
      code: 'corrupt',
      message: '数据库损坏',
      recoverable: true,
      backupTimestamp: 1700000000000,
    }));
    expect(fromJson?.code).toBe('corrupt');
    expect(fromJson?.backupTimestamp).toBe(1700000000000);

    const fromError = parseProjectStoreError(new Error(JSON.stringify({
      code: 'diskFull',
      message: '磁盘已满',
      recoverable: true,
    })));
    expect(fromError?.code).toBe('diskFull');

    expect(parseProjectStoreError('ordinary error')).toBeNull();
    expect(parseProjectStoreError({ code: 'unknownCode', message: 'x' })).toBeNull();
  });

  it('封面 data URL 编解码支持 WebP/PNG/JPEG 且拒绝非法数据', () => {
    // 最小有效 WebP 头（RIFF....WEBP）
    const webpBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    ]);
    const dataUrl = encodeCoverBytesToDataUrl(webpBytes);
    expect(dataUrl).toMatch(/^data:image\/webp;base64,/);
    const decoded = decodeCoverDataUrl(dataUrl!);
    expect(decoded?.mime).toBe('image/webp');
    expect(Array.from(decoded!.bytes)).toEqual(Array.from(webpBytes));

    expect(decodeCoverDataUrl('data:text/plain;base64,aGVsbG8=')).toBeNull();
    expect(encodeCoverBytesToDataUrl(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  it('精确识别 .aicanvas 目录与 project.aicproj，绝不误伤 .aicanvas 归档文件', () => {
    expect(isProjectStoreMetaPath('project.aicproj')).toBe(true);
    expect(isProjectStoreMetaPath('D:/Projects/Demo/project.aicproj')).toBe(true);
    expect(isProjectStoreMetaPath('D:\\Projects\\Demo\\PROJECT.AICPROJ')).toBe(true);
    expect(isProjectStoreMetaPath('.aicanvas')).toBe(true);
    expect(isProjectStoreMetaPath('D:/Projects/Demo/.aicanvas/project.db')).toBe(true);
    expect(isProjectStoreMetaPath('D:\\Projects\\Demo\\.aicanvas\\project.db-wal')).toBe(true);
    expect(isProjectStoreMetaPath('D:/Projects/Demo/.AICANVAS/backups/auto.db')).toBe(true);

    expect(isNativeProjectBindingFile('.ai-canvas-native-project.json')).toBe(true);
    expect(isNativeProjectBindingFile('D:/Projects/Demo/project.aicproj')).toBe(true);
    expect(isNativeProjectBindingFile('D:/Projects/Demo/.aicanvas/project.db')).toBe(true);

    // 导出归档包（*.aicanvas）与普通素材绝不能被误判为工程元数据
    expect(isProjectStoreMetaPath('demo.aicanvas')).toBe(false);
    expect(isProjectStoreMetaPath('D:/Exports/my-project.aicanvas')).toBe(false);
    expect(isNativeProjectBindingFile('D:/Exports/my-project.aicanvas')).toBe(false);
    expect(isProjectStoreMetaPath('D:/Projects/Demo/images/poster.png')).toBe(false);
    expect(isProjectStoreMetaPath('D:/Projects/Demo/project.aicproj.bak')).toBe(false);
  });

  it('storageQuota 准确归因 ProjectStoreClientError 各类持久性存储故障', async () => {
    const cases = [
      ['diskFull', 'disk-full', '磁盘空间不足'],
      ['directoryUnavailable', 'directory-unavailable', '项目目录当前不可用'],
      ['readOnly', 'read-only', '只读'],
      ['busyLocked', 'busy-locked', '占用'],
      ['corrupt', 'corrupt', '损坏'],
      ['versionConflict', 'version-conflict', '版本已发生变化'],
    ] as const;

    for (const [code, expectedKind, expectedSnippet] of cases) {
      const err = new ProjectStoreClientError({
        code,
        message: `raw-${code}`,
        recoverable: true,
      });
      expect(classifyStorageError(err)).toBe(expectedKind);
      const described = await describeStorageError(err);
      expect(described.kind).toBe(expectedKind);
      expect(described.reason).toContain(expectedSnippet);
    }
  });
});
