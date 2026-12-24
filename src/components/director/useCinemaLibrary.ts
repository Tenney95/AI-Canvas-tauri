import { useState } from 'react';
import { useAppStore } from '../../store/useAppStore';
import type { CinemaBinding, CinemaModelEntry, CinemaModelVersion } from '../../types/cinemaLibrary';
import type { CinemaScene } from '../../types/directorCinema';
import { saveBinaryToLocalFile } from '../../services/fileService';
import { switchActorModel } from '../../services/director/cinema/library';
import { importCinemaModel, loadModelBytes, loadModelShape } from '../../services/director/cinema/libraryFiles';
import { findLinkedShots, syncLinkedShots, type LinkedShot } from '../../services/director/cinema/libraryShots';
import type { CinemaEditor } from './useCinemaEditor';

const empty: CinemaModelEntry[] = [];

export function useCinemaLibrary(editor: CinemaEditor, scene: CinemaScene) {
  const projectId = useAppStore((s) => s.currentProjectId);
  const models = useAppStore((s) => s.dramaAssets?.cinemaModels ?? empty);
  const actor = scene.actors.find((a) => a.id === editor.target?.actorId) ?? scene.actors[0];
  const [selected, setSelected] = useState({ id: actor.model?.modelId, revision: actor.model?.revision });
  const entry = models.find((m) => m.id === selected.id) ?? models[0];
  const version = entry?.versions.find((v) => v.file.sha256 === selected.revision) ?? entry?.versions.at(-1);
  const [group, setGroup] = useState(actor.model?.group ?? '');
  const [fit, setFit] = useState(actor.model?.kind === 'glb' ? !!actor.model.fit : true);
  const [feedback, setFeedback] = useState('');
  const [links, setLinks] = useState<{ links: LinkedShot[]; unavailable: number }>();
  const [checked, setChecked] = useState<string[]>([]);
  const locked = editor.locked || !!editor.preview || !editor.desktop;
  const binding: CinemaBinding | undefined = entry && version && {
    modelId: entry.id, revision: version.file.sha256, kind: version.kind,
    ...(version.kind === 'glb' && { ...(group && { group }), ...(fit && { fit: true }),
      ...(group && group === actor.model?.group && actor.model.restRotation && { restRotation: actor.model.restRotation }) }),
  };
  function choose(item: CinemaModelEntry, choice?: CinemaModelVersion) {
    setSelected({ id: item.id, revision: choice?.file.sha256 });
    setGroup(item.id === actor.model?.modelId ? actor.model.group ?? '' : '');
    setFit(item.id === actor.model?.modelId ? !!actor.model.fit : true);
    setFeedback('');
    setLinks(undefined);
  }
  function add(name: string, asVersion: boolean, onSave: () => void, file?: File, source?: File) {
    if (locked || (asVersion && !entry)) return;
    setFeedback('');
    void editor.run('正在保存三维资产', async (signal) => {
      const imported = await importCinemaModel(editor.nodeId,
        file ? { kind: 'glb', file, source } : { kind: 'shape', actor }, name, asVersion ? entry.id : undefined, signal);
      signal.throwIfAborted();
      choose(imported.entry, imported.version);
      setFeedback(imported.duplicate ? '该版本已在资产库中' : '已入库，镜头仍使用原版本');
      onSave();
    }, (error) => error instanceof Error && [
      '请选择不超过 64 MB 的 GLB 文件', '请选择不超过 2 MB 的 Sculta 源文件', '该网格已有其他源文件，请先导出新的 GLB',
      '仅支持内嵌几何与纯色材质的静态三角网格 GLB', '模型过于复杂，超出精渲上限', 'Sculta 源文件无效',
    ].includes(error.message) ? error.message : '入库失败，请检查文件、资产名和项目空间');
  }
  function preview(detach = false) {
    if (!projectId || locked || (!detach && (!binding || !version))) return;
    setFeedback('');
    void editor.run('正在读取三维资产', async (signal) => {
      const parts = !detach && version?.kind === 'shape' ? await loadModelShape(projectId, version) : undefined;
      signal.throwIfAborted();
      const change = !detach && binding ? { binding, parts } : null;
      const updated = switchActorModel(scene, actor.id, change);
      editor.propose(updated, true);
    }, () => '无法应用模型，请检查版本、部件和镜头容量');
  }
  function listShots() {
    if (locked || !binding) return;
    setFeedback('');
    setChecked([]);
    void editor.run('正在查找引用镜头', async (signal) => {
      const result = await findLinkedShots(editor.nodeId, binding, signal);
      signal.throwIfAborted();
      setLinks(result);
    });
  }
  function sync() {
    if (!links || !binding || locked || !checked.length) return;
    const shots = links.links.filter((item) => checked.includes(item.nodeId));
    void editor.run('正在同步选中镜头', async (signal) => {
      await syncLinkedShots(editor.nodeId, editor.current?.reference, binding, shots, signal);
      setFeedback('已同步选中镜头，可在画布撤销');
      setLinks(undefined);
    }, (error) => error instanceof Error && error.message === '该版本没有对应的模型部件'
      ? error.message : '同步失败，原镜头已保留');
  }
  function saveCopy(source = false) {
    if (locked || !entry || !version || !projectId) return;
    const ref = source ? version.source : version.file;
    if (!ref) return;
    const kind = source ? 'sculta' : version.kind;
    const ext = kind === 'shape' ? 'json' : kind;
    void editor.run('正在读取三维资产', async (signal) => {
      const bytes = await loadModelBytes(projectId, ref, kind);
      await saveBinaryToLocalFile(bytes, `${entry.name} - v${entry.versions.indexOf(version) + 1}.${ext}`,
        [{ name: ext.toUpperCase(), extensions: [ext] }], { assertCurrent: () => signal.throwIfAborted() });
    }, () => '无法读取三维资产，请检查项目文件');
  }
  return { projectId, actor, models, entry, version, locked, group, setGroup, fit, setFit, choose,
    add, feedback, preview, listShots, sync, links, checked, setChecked, closeLinks: () => setLinks(undefined), saveCopy };
}

export type CinemaLibrary = ReturnType<typeof useCinemaLibrary>;
