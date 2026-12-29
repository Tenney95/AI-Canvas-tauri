import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readVerifiedProjectFile, sha256Hex, writeImmutableProjectFile } from '../../src/services/fs/projectFiles';

const native = vi.hoisted(() => ({
  owner: vi.fn<() => string | undefined>(),
  root: vi.fn<() => Promise<string>>(),
  invoke: vi.fn(), read: vi.fn(), write: vi.fn(), mkdir: vi.fn(), notify: vi.fn(),
  exists: vi.fn(), stat: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args: unknown) => command === 'prepare_project_agent_workspace'
    ? Promise.resolve() : native.invoke(command, args),
}));
vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: native.exists, lstat: native.stat, readFile: native.read, writeFile: native.write, mkdir: native.mkdir,
}));
vi.mock('../../src/services/fs/core', () => ({
  getNativeProjectOwner: native.owner, isTauriEnv: () => true, joinPath: (...parts: string[]) => parts.join('/'),
  getProjectDataDir: native.root, ensureProjectDataDir: native.root, notifyProjectDiskChanged: native.notify,
}));

const owner = 'p2-11111111-1111-4111-8111-111111111111';
const projectId = 'c2-22222222-2222-4222-8222-222222222222';
const command = 'access_native_agent_workspace';
const text = JSON.stringify({ version: 1, runId: 'run-1', kind: 'input', parentArtifactIds: [], text: '场景一 🎬' });
const bytes = new TextEncoder().encode(text);
async function file(data = bytes) {
  const sha256 = await sha256Hex(data);
  const relativePath = `.agent-workspace/agent-teams/run-1/input-${sha256}.json`;
  return { projectId, reference: { relativePath, bytes: data.length, sha256 }, maxBytes: 1024, data };
}

beforeEach(() => {
  vi.resetAllMocks();
  native.owner.mockReturnValue(owner);
  native.root.mockResolvedValue('/fixture');
  native.exists.mockImplementation((p: string) => !p.endsWith('.json'));
  native.stat.mockImplementation((p: string) => ({
    isFile: p.endsWith('.json'), isDirectory: !p.endsWith('.json'), isSymlink: false, size: bytes.length,
  }));
  native.read.mockResolvedValue(bytes);
});

describe('项目 Agent 工作目录', () => {
  it('通过归属项目一次性落盘，重复提交返回已存在，读取按 UTF-8 原字节复核', async () => {
    const input = await file();
    native.invoke.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(text);
    const results = await Promise.all([writeImmutableProjectFile(input), writeImmutableProjectFile(input)]);
    // 两次调用在排队前各自异步核对摘要，先获得写锁的调用才是创建者。
    expect(results).toEqual(expect.arrayContaining([
      { ...input.reference, created: true },
      { ...input.reference, created: false },
    ]));
    expect(await readVerifiedProjectFile(input)).toEqual(bytes);
    const write = { projectId: owner, reference: input.reference, request: { action: 'write', data: text } };
    expect(native.invoke.mock.calls).toEqual([
      [command, write], [command, write], [command, { projectId: owner, reference: input.reference, request: { action: 'read' } }],
    ]);
    expect(native.exists.mock.calls).toEqual([['/fixture']]);
    expect(native.read).not.toHaveBeenCalled();
    expect(native.write).not.toHaveBeenCalled();
    expect(native.mkdir).not.toHaveBeenCalled();
    expect(native.notify).not.toHaveBeenCalled();
  });

  it('首次写入完成后顺序重试，依次返回新建和已存在', async () => {
    const input = await file();
    native.invoke.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(writeImmutableProjectFile(input)).resolves.toEqual({ ...input.reference, created: true });
    await expect(writeImmutableProjectFile(input)).resolves.toEqual({ ...input.reference, created: false });
    expect(native.invoke).toHaveBeenCalledTimes(2);
  });

  it('工具结果只提交相对引用，不在原生拒绝时用通用文件权限重试', async () => {
    const input = await file();
    input.reference.relativePath = `.agent-workspace/agent-results/run-1/result-33333333-3333-4333-8333-333333333333-${input.reference.sha256}.json`;
    native.invoke.mockRejectedValue(new Error('拒绝'));
    await expect(writeImmutableProjectFile(input)).rejects.toThrow();
    await expect(readVerifiedProjectFile(input)).rejects.toThrow();
    expect(native.invoke).toHaveBeenCalledTimes(2);
    expect(native.invoke).toHaveBeenLastCalledWith(command, {
      projectId: owner, reference: input.reference, request: { action: 'read' },
    });
    expect(native.read).not.toHaveBeenCalled();
    expect(native.write).not.toHaveBeenCalled();
  });

  it('内容、上限、UTF-8 或租约校验失败均不发出写命令', async () => {
    const input = await file();
    await expect(writeImmutableProjectFile({ ...input, data: bytes.slice(1) })).rejects.toThrow('引用');
    await expect(readVerifiedProjectFile({ ...input, maxBytes: 1 })).rejects.toThrow('上限');
    await expect(writeImmutableProjectFile(await file(Uint8Array.of(0xff)))).rejects.toThrow();
    const assertCurrent = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw new Error('租约过期'); });
    await expect(writeImmutableProjectFile({ ...input, assertCurrent })).rejects.toThrow('租约过期');
    expect(native.invoke).not.toHaveBeenCalled();
    expect(native.write).not.toHaveBeenCalled();
  });

  it('拒绝异常回执、错误字节数及等长内容替换', async () => {
    const input = await file();
    native.invoke.mockResolvedValueOnce('true').mockResolvedValueOnce(false).mockResolvedValueOnce(text + ' ').mockResolvedValueOnce(text.replace('一', '二'));
    await expect(writeImmutableProjectFile(input)).rejects.toThrow();
    await expect(readVerifiedProjectFile(input)).rejects.toThrow();
    await expect(readVerifiedProjectFile(input)).rejects.toThrow('字节数');
    await expect(readVerifiedProjectFile(input)).rejects.toThrow('SHA-256');
    expect(native.read).not.toHaveBeenCalled();
  });

  it('目录查询期间归属发生变化时不改用新项目或旧路径', async () => {
    const input = await file();
    native.root.mockImplementation(async () => { native.owner.mockReturnValue(undefined); return '/fixture'; });
    await expect(writeImmutableProjectFile(input)).rejects.toThrow();
    native.owner.mockReturnValue(owner);
    await expect(readVerifiedProjectFile(input)).rejects.toThrow();
    expect(native.invoke).not.toHaveBeenCalled();
    expect(native.write).not.toHaveBeenCalled();
  });

  it('命令执行期间变更项目或撤销租约后不采用结果', async () => {
    const input = await file();
    native.invoke.mockImplementationOnce(async () => { native.owner.mockReturnValue(undefined); return text; });
    await expect(readVerifiedProjectFile(input)).rejects.toThrow();
    native.owner.mockReturnValue(owner);
    let active = true;
    native.invoke.mockImplementationOnce(async () => { active = false; return true; });
    const assertCurrent = () => { if (!active) throw new Error('租约过期'); };
    await expect(writeImmutableProjectFile({ ...input, assertCurrent })).rejects.toThrow('租约过期');
    expect(native.write).not.toHaveBeenCalled();
  });

  it('未迁移项目和旧目录继续按原文件引用读取', async () => {
    const input = await file();
    native.exists.mockResolvedValue(true);
    native.owner.mockReturnValue(undefined);
    expect(await readVerifiedProjectFile({ ...input, projectId: 'legacy' })).toEqual(bytes);
    native.owner.mockReturnValue(owner);
    input.reference.relativePath = input.reference.relativePath.replace('.agent-workspace/', '');
    expect(await readVerifiedProjectFile(input)).toEqual(bytes);
    expect(native.read).toHaveBeenCalledTimes(2);
    expect(native.invoke).not.toHaveBeenCalled();
  });
});
