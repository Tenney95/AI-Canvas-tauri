/**
 * projectCreateError — 回归测试：新建项目分阶段报错透出具体原因并脱敏本地路径。
 */
import { describe, expect, it } from 'vitest';
import { ProjectStoreClientError } from '../../src/services/projectStore/types';
import { extractSafeProjectErrorReason, formatProjectCreateError } from '../../src/utils/projectCreateError';

describe('projectCreateError', () => {
  it('formats structured ProjectStoreClientError with stage and concrete reason', () => {
    const error = new ProjectStoreClientError({
      code: 'permissionDenied',
      message: '创建项目文件夹失败：没有目录或文件访问权限',
      recoverable: false,
    });
    expect(formatProjectCreateError('create-storage', error)).toBe(
      '新建项目失败（创建项目目录与工程库）：创建项目文件夹失败：没有目录或文件访问权限，已保留已有数据',
    );
  });

  it('parses serialized Rust ProjectStoreError payloads', () => {
    const raw = JSON.stringify({
      code: 'diskFull',
      message: '创建项目文件夹失败：磁盘剩余空间不足',
      recoverable: true,
    });
    expect(formatProjectCreateError('create-storage', raw)).toBe(
      '新建项目失败（创建项目目录与工程库）：创建项目文件夹失败：磁盘剩余空间不足，已保留已有数据',
    );
  });

  it('maps common IndexedDB DOMException errors to clear Chinese messages', () => {
    const quota = new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    expect(formatProjectCreateError('create-storage', quota)).toBe(
      '新建项目失败（创建项目目录与工程库）：本地存储空间不足，请清理磁盘或浏览器存储后重试，已保留已有数据',
    );

    const version = new DOMException('Version mismatch', 'VersionError');
    expect(formatProjectCreateError('check-id', version)).toBe(
      '新建项目失败（校验项目标识）：本地项目数据库版本较新，请升级到最新版本后重试，已保留已有数据',
    );

    expect(extractSafeProjectErrorReason(new Error('新项目仓储不可用：invalid-name'))).toBe(
      '项目名称无效，请修改后重试',
    );
  });

  it('redacts Windows, POSIX, and file:// absolute paths from error text', () => {
    const winError = new Error('创建目录失败 C:\\Users\\Alice\\Documents\\MyProject\\db.sqlite 无权限');
    const formatted = formatProjectCreateError('create-storage', winError);
    expect(formatted).not.toContain('C:\\Users');
    expect(formatted).not.toContain('Alice');
    expect(formatted).toContain('创建目录失败');
    expect(formatted).toContain('无权限');

    const macError = new Error('/Users/alice/Library/Application Support/ai-canvas/data');
    expect(formatProjectCreateError('open-canvas', macError)).toBe(
      '新建项目失败（打开新建画布），已保留已有数据',
    );

    const fileUrlError = new Error('无法读取 file:///C:/Users/Alice/project.aicproj');
    expect(extractSafeProjectErrorReason(fileUrlError)).toBe('无法读取');
  });

  it('falls back to stage-only message when error has no usable text', () => {
    expect(formatProjectCreateError('refresh-catalog', null)).toBe(
      '新建项目失败（刷新项目列表），已保留已有数据',
    );
    expect(formatProjectCreateError('open-canvas', new Error('   \n  '))).toBe(
      '新建项目失败（打开新建画布），已保留已有数据',
    );
  });
});
