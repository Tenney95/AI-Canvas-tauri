import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BaseNodeData } from '../../src/types';

const mocks = vi.hoisted(() => ({
  store: {
    nodes: [] as Array<{ id: string; data: BaseNodeData }>,
    currentProjectId: 'native-canvas',
    updateNodeData: vi.fn(),
    renameNodeMediaFile: vi.fn(),
    showToast: vi.fn(),
  },
  getNativeProjectOwner: vi.fn(),
  getAssetUrlFromPath: vi.fn(),
  renameProjectFileToLabel: vi.fn(),
}));

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useCallback: <T>(callback: T) => callback,
}));
vi.mock('../../src/store/useAppStore', () => ({ useAppStore: { getState: () => mocks.store } }));
vi.mock('../../src/services/fileService', () => ({
  buildNodeFileName: vi.fn(),
  getAssetUrlFromPath: mocks.getAssetUrlFromPath,
  getNativeProjectOwner: mocks.getNativeProjectOwner,
  renameProjectFileToLabel: mocks.renameProjectFileToLabel,
}));

import { useNodeRename } from '../../src/components/nodes/shared/useNodeRename';

const digest = 'b'.repeat(64);

describe('原生媒体节点标题', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getNativeProjectOwner.mockReturnValue('native-project');
  });

  it.each([
    ['ai-image', 'imageUrl', `media/${digest}.png`],
    ['ai-video', 'videoUrl', `imports/retained-${digest}/${digest}.mp4`],
    ['ai-audio', 'audioUrl', `media/${digest}.wav`],
    ['ai-image', 'imageUrl', '傻狍子.png'],
    ['ai-video', 'videoUrl', 'E01-01｜台灯下.mp4'],
  ] as const)('%s 改名只更新标题并保留原文件名与身份', (type, mediaField, relativePath) => {
    const filePath = `/project/${relativePath}`;
    const node: BaseNodeData = {
      type, label: '原产物', fileName: relativePath.split('/').at(-1), filePath,
      relativePath, artifactId: 'native-media-12345678-1234-4123-8123-123456789abc',
      ...(relativePath.includes('/') ? {} : {
        [mediaField === 'imageUrl' ? 'nativeRootImage' : 'nativeRootVideo']: { bytes: 12, sha256: digest },
      }),
      [mediaField]: `asset://${filePath}`,
    };
    mocks.store.nodes = [{ id: 'media', data: node }];

    useNodeRename('media', node, '').handleRename('新标题');

    expect(mocks.store.updateNodeData).toHaveBeenCalledExactlyOnceWith('media', { label: '新标题', displayLabel: '新标题' });
    expect(mocks.store.renameNodeMediaFile).not.toHaveBeenCalled();
    expect(mocks.renameProjectFileToLabel).not.toHaveBeenCalled();
    expect(mocks.getAssetUrlFromPath).not.toHaveBeenCalled();
  });

  it.each([
    ['ai-image', 'imageUrl', 'png'],
    ['ai-video', 'videoUrl', 'mp4'],
    ['ai-audio', 'audioUrl', 'wav'],
  ] as const)('%s 普通文件通过项目动作提交最新路径和资产身份', async (type, mediaField, ext) => {
    const filePath = `/project/分组/原名.${ext}`;
    const node: BaseNodeData = {
      type, label: '原名', fileName: `原名.${ext}`, filePath, assetId: 'asset-1',
      relativePath: `分组/原名.${ext}`, [mediaField]: `asset://${filePath}`,
    };
    mocks.store.nodes = [{ id: 'media', data: node }];
    const renamed = {
      fileName: `新标题_2.${ext}`, filePath: `/project/分组/新标题_2.${ext}`, assetUrl: `asset:///project/分组/新标题_2.${ext}`,
    };
    mocks.store.renameNodeMediaFile.mockImplementationOnce(async () => {
      // Store 在返回回执之前已经把实际编号、相对路径和 URL 投影给全部引用。
      mocks.store.nodes = [{ id: 'media', data: { ...node, fileName: renamed.fileName, filePath: renamed.filePath,
        relativePath: `分组/${renamed.fileName}`, [mediaField]: renamed.assetUrl } }];
      return renamed;
    });
    const stale = { ...node, filePath: '/project/旧路径', assetId: 'old-asset' };
    await useNodeRename('media', stale, '').handleRename('新标题');
    expect(mocks.store.renameNodeMediaFile).toHaveBeenCalledExactlyOnceWith(filePath, '新标题', 'native-canvas', 'asset-1');
    expect(mocks.renameProjectFileToLabel).not.toHaveBeenCalled();
    expect(mocks.store.updateNodeData).toHaveBeenCalledExactlyOnceWith('media', { label: '新标题', displayLabel: '新标题' });
  });

  it('等待改名时同一节点已更换素材，迟到的回执不改新素材标题', async () => {
    const node: BaseNodeData = { type: 'ai-audio', label: '录音', assetId: 'old', filePath: '/project/a.wav', audioUrl: 'asset:///project/a.wav' };
    mocks.store.nodes = [{ id: 'media', data: node }];
    const renamed = { fileName: '旁白.wav', filePath: '/project/旁白.wav', assetUrl: 'asset:///project/旁白.wav' };
    mocks.store.renameNodeMediaFile.mockResolvedValueOnce(renamed);
    const saving = useNodeRename('media', node, '').handleRename('旁白');
    mocks.store.nodes = [{ id: 'media', data: { ...node, assetId: 'new', filePath: renamed.filePath, audioUrl: renamed.assetUrl } }];
    await saving;
    expect(mocks.store.renameNodeMediaFile).toHaveBeenCalledOnce();
    expect(mocks.store.updateNodeData).not.toHaveBeenCalled();
  });

  it('回滚磁盘改名时保留原标题并提示失败', async () => {
    const node: BaseNodeData = { type: 'ai-image', label: '图片', filePath: '/project/a.png', imageUrl: 'asset:///project/a.png' };
    mocks.store.nodes = [{ id: 'media', data: node }];
    mocks.store.renameNodeMediaFile.mockRejectedValueOnce(new Error('引用同步失败，已恢复磁盘原文件名'));
    await useNodeRename('media', node, '').handleRename('角色');
    expect(mocks.store.showToast).toHaveBeenCalledExactlyOnceWith('引用同步失败，已恢复磁盘原文件名', 'error');
    expect(mocks.store.updateNodeData).not.toHaveBeenCalled();
  });
});
