import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale, type Locale } from '../../../src/i18n';
import { chooseProjectArchiveDestination } from '../../../src/services/projectTransfer/projectArchiveDestination';

const io = vi.hoisted(() => ({ invoke: vi.fn(), exists: vi.fn(), save: vi.fn(), message: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: io.invoke }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: io.save, message: io.message }));
vi.mock('@tauri-apps/plugin-fs', () => ({ exists: io.exists }));

const original = '作品.aicanvas';
const target = `/output/${original}`;
const inspection = { suggestedName: '作品 (2).aicanvas', overwriteToken: 'original-file' };

beforeEach(() => {
  vi.resetAllMocks();
  io.save.mockResolvedValueOnce(target);
  io.exists.mockResolvedValue(true);
  io.invoke.mockResolvedValue(inspection);
});
afterEach(() => setLocale('zh-CN'));

describe('项目包导出目标', () => {
  it('取消保存或选择空闲文件名时不检查覆盖', async () => {
    io.save.mockReset().mockResolvedValueOnce(null).mockResolvedValueOnce(target);
    io.exists.mockResolvedValue(false);
    await expect(chooseProjectArchiveDestination(original)).resolves.toBeNull();
    await expect(chooseProjectArchiveDestination(original)).resolves.toEqual({ outputPath: target });
    expect(io.save).toHaveBeenCalledWith({ title: '导出项目包', defaultPath: original,
      filters: [{ name: 'AI Canvas 项目包', extensions: ['aicanvas'] }] });
    expect(io.exists).toHaveBeenCalledTimes(1);
    expect(io.invoke).not.toHaveBeenCalled();
    expect(io.message).not.toHaveBeenCalled();
  });

  it.each<[Locale, string, string, string]>([
    ['zh-CN', '重命名', '覆盖', '取消'], ['en-US', 'Rename', 'Overwrite', 'Cancel'],
    ['ja-JP', '名前を変更', '上書き', 'キャンセル'], ['ko-KR', '이름 변경', '덮어쓰기', '취소'],
  ])('仅 %s 的明确覆盖选择携带本次凭据', async (locale, yes, no, cancel) => {
    setLocale(locale);
    io.message.mockResolvedValueOnce(no);
    await expect(chooseProjectArchiveDestination(original)).resolves.toEqual({
      outputPath: target, overwriteToken: inspection.overwriteToken,
    });
    expect(io.invoke).toHaveBeenCalledWith('pack_project_archive', { outputPath: target, entries: [], inspectOutput: true });
    expect(io.message).toHaveBeenCalledWith(expect.stringContaining(original),
      expect.objectContaining({ kind: 'warning', buttons: { yes, no, cancel } }));
    expect(io.message.mock.calls[0][0]).not.toContain('/output/');
  });

  it.each(['取消', 'Cancel', 'No', 'Overwrite', undefined])('关闭、取消或未知值 %s 均不覆盖', async (choice) => {
    io.message.mockResolvedValueOnce(choice);
    await expect(chooseProjectArchiveDestination(original)).resolves.toBeNull();
    expect(io.save).toHaveBeenCalledTimes(1);
  });

  it.each(['C:\\导出 路径\\', 'D:/输出/', '\\\\server\\share\\', '/Users/导出/', '/home/甲/', '/'])(
    '迟发冲突在原目录 %s 预填建议，可手动改名并重新检查', async (directory) => {
      const edited = directory + '选定 名称 01.AICANVAS';
      io.save.mockReset().mockResolvedValueOnce(edited);
      io.message.mockResolvedValueOnce('重命名');
      io.exists.mockResolvedValue(false);
      await expect(chooseProjectArchiveDestination(original, directory + original)).resolves.toEqual({ outputPath: edited });
      expect(io.save).toHaveBeenCalledTimes(1);
      expect(io.save).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: directory + inspection.suggestedName }));
      expect(io.exists).toHaveBeenCalledTimes(1);
      expect(io.exists).toHaveBeenCalledWith(edited);
    },
  );

  it('手改后再次重名，只有新目标的确认有效', async () => {
    const other = '/output/另一个.aicanvas';
    io.save.mockResolvedValueOnce(other);
    io.message.mockResolvedValueOnce('重命名').mockResolvedValueOnce('覆盖');
    io.invoke.mockResolvedValueOnce(inspection).mockResolvedValueOnce({ suggestedName: '另一个 (1).aicanvas', overwriteToken: 'other' });
    await expect(chooseProjectArchiveDestination(original)).resolves.toEqual({ outputPath: other, overwriteToken: 'other' });
    expect(io.message).toHaveBeenCalledTimes(2);
    expect(io.message.mock.calls[1][0]).toContain('另一个.aicanvas');
  });

  it('取消第二次保存不回落到原文件', async () => {
    io.message.mockResolvedValueOnce('重命名');
    io.save.mockResolvedValueOnce(null);
    await expect(chooseProjectArchiveDestination(original)).resolves.toBeNull();
  });

  it('检查时文件已移走，按独占新建继续', async () => {
    io.invoke.mockResolvedValueOnce(null);
    await expect(chooseProjectArchiveDestination(original)).resolves.toEqual({ outputPath: target });
    expect(io.message).not.toHaveBeenCalled();
  });

  it.each(['../other.aicanvas', '..\\other.aicanvas', 'C:other.aicanvas', '/other.aicanvas', 'bad\0.aicanvas', 'other.txt'])(
    '拒绝无效建议 %s', async (suggestedName) => {
      io.invoke.mockResolvedValueOnce({ ...inspection, suggestedName });
      await expect(chooseProjectArchiveDestination(original)).rejects.toThrow('无法核实导出位置');
      expect(io.message).not.toHaveBeenCalled();
      expect(io.save).toHaveBeenCalledTimes(1);
    },
  );

  it('不改写错误扩展名或将无法核实的文件当作空闲', async () => {
    io.save.mockReset().mockResolvedValueOnce('/output/other.txt').mockResolvedValue(target);
    await expect(chooseProjectArchiveDestination(original)).rejects.toThrow('.aicanvas');
    io.exists.mockRejectedValueOnce(new Error('access denied'));
    await expect(chooseProjectArchiveDestination(original)).rejects.toThrow('access denied');
    io.invoke.mockRejectedValueOnce(new Error('invalid file'));
    await expect(chooseProjectArchiveDestination(original)).rejects.toThrow('invalid file');
    io.invoke.mockResolvedValueOnce({ ...inspection, overwriteToken: '' });
    await expect(chooseProjectArchiveDestination(original)).rejects.toThrow('无法核实导出位置');
    expect(io.message).not.toHaveBeenCalled();
  });
});
