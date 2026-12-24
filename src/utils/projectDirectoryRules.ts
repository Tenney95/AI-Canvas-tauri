/**
 * projectDirectoryRules — 按操作系统（Windows / macOS / 其他）提供项目目录选择限制说明，
 * 与 Rust 侧 `project_store/registry.rs` 的 `validate_project_directory` 安全边界逐项一致。
 */
export type DirectoryRulesPlatform = 'windows' | 'macos' | 'other';

export interface ProjectDirectoryRuleCopy {
  title: string;
  compact: string;
  items: readonly string[];
  recommended: string;
}

export function detectDirectoryRulesPlatform(
  userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : '',
  platform = typeof navigator !== 'undefined' ? navigator.platform : '',
): DirectoryRulesPlatform {
  if (/mac/i.test(platform) || /Macintosh|Mac OS X/i.test(userAgent)) {
    return 'macos';
  }
  if (/win/i.test(platform) || /Windows/i.test(userAgent)) {
    return 'windows';
  }
  return 'other';
}

export function getProjectDirectoryRules(platform: DirectoryRulesPlatform): ProjectDirectoryRuleCopy {
  if (platform === 'macos') {
    return {
      title: '项目目录选择须知（macOS）',
      compact: '不可选系统根目录（/）、用户主目录（~）、系统目录（/Applications / /System / /Library 等）、应用安装目录或符号链接；建议选普通文件夹（如 ~/Documents/AICanvas）。',
      items: [
        '不可选择系统根目录（/）或用户主目录本身（~）。',
        '不可选择系统保留目录（/Applications、/System、/Library、/usr、/etc、/private/etc 等）。',
        '不可选择应用安装位置（.app 所在目录）、应用私有数据目录，或符号链接目录。',
      ],
      recommended: '建议选择普通独立文件夹，例如 ~/Documents/AICanvas 或外接磁盘目录。',
    };
  }
  if (platform === 'windows') {
    return {
      title: '项目目录选择须知（Windows）',
      compact: '不可选磁盘根目录、用户主目录、系统目录（Windows / Program Files / ProgramData）、应用安装目录或符号链接；建议选普通文件夹（如 D:\\AICanvasProjects）。',
      items: [
        '不可选择磁盘根目录（如 C:\\、D:\\）或用户主目录本身。',
        '不可选择系统保留目录（Windows、Program Files、Program Files (x86)、ProgramData、回收站等）。',
        '不可选择应用安装目录、应用私有数据目录，或符号链接 / 目录联接。',
      ],
      recommended: '建议选择普通独立文件夹，例如 D:\\AICanvasProjects。',
    };
  }
  return {
    title: '项目目录选择须知',
    compact: '不可选系统根目录（/）、用户主目录、系统目录（/usr / /etc / /bin 等）、应用安装或私有目录及符号链接；建议选普通独立文件夹。',
    items: [
      '不可选择系统根目录（/）或用户主目录本身。',
      '不可选择系统保留目录（/bin、/sbin、/etc、/usr、/dev、/proc、/sys 等）。',
      '不可选择应用安装目录、应用私有数据目录，或符号链接目录。',
    ],
    recommended: '建议选择普通独立文件夹存放项目。',
  };
}
