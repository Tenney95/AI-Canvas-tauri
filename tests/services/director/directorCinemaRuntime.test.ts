import { beforeEach, describe, expect, it } from 'vitest';
import { useAppStore } from '../../../src/store/useAppStore';
import { setDirectorNodeRuntime } from '../../../src/services/director/directorNodeOperationService';
import {
  DIRECTOR_RUNTIME_OPTIONS, exportDirectorRuntimeFrame, exportDirectorRuntimeVideo,
  getDirectorRuntimeAvailability, resolveDirectorRuntime,
} from '../../../src/services/director/directorRuntimeRegistry';

const id = 'cinema-runtime';
const user = { source: 'ui', projectId: 'a' } as const;
const runtime = () => useAppStore.getState().nodes[0].data.directorRuntimeKind;

describe('AI 电影动画 · 主窗口运行时', () => {
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState(), true);
    useAppStore.setState({
      currentProjectId: user.projectId, projectLoadStatus: 'ready',
      projects: [{ id: 'a', name: '项目', createdAt: 1, updatedAt: 1 }],
      nodes: [{ id, type: 'ai-director', position: { x: 0, y: 0 },
        data: { label: '导演台', type: 'ai-director', directorInstanceId: 'instance-a', directorRuntimeKind: 'ai-threejs' } }],
    });
  });

  it('offers a fourth choice after the three original runtimes', async () => {
    expect(DIRECTOR_RUNTIME_OPTIONS.map((item) => item.kind)).toEqual(['lightweight-web', 'blender', 'ai-threejs', 'ai-cinema']);
    expect(resolveDirectorRuntime('ai-cinema')).toMatchObject({
      supported: true, kind: 'ai-cinema', descriptor: { label: 'AI 电影动画', selectable: true },
    });
    expect(resolveDirectorRuntime(' ai-cinema ')).toMatchObject({ supported: false });
    await expect(getDirectorRuntimeAvailability('ai-cinema')).resolves.toEqual({ state: 'ready' });
  });

  it('accepts the UI switch in the original project only, and keeps MCP choices fixed', async () => {
    expect(() => setDirectorNodeRuntime(id, 'ai-cinema', { source: 'mcp', projectId: 'a', taskId: 't', conversationId: 'c' }))
      .toThrow('导演台操作参数无效');
    expect(() => setDirectorNodeRuntime(id, 'ai-cinema', { ...user, projectId: 'b' })).toThrow();
    expect(runtime()).toBe('ai-threejs');
    for (const kind of ['ai-cinema', 'blender', 'lightweight-web', 'ai-threejs', 'ai-cinema']) {
      setDirectorNodeRuntime(id, kind, user);
      expect(runtime()).toBe(kind);
    }
    expect(await useAppStore.getState().undo()).toBe(true);
    expect(runtime()).toBe('ai-threejs');
    expect(await useAppStore.getState().redo()).toBe(true);
    expect(runtime()).toBe('ai-cinema');
  });

  it('requires the cinema editor for frame and movie export', async () => {
    await expect(exportDirectorRuntimeFrame('ai-cinema', id, {
      position: 'current', quality: '1080p', fileName: 'frame.png',
    })).rejects.toThrow('电影动画');
    await expect(exportDirectorRuntimeVideo('ai-cinema', id, {
      quality: '720p', fps: 24, fileName: 'film.mp4',
    })).rejects.toThrow('电影动画');
  });
});
