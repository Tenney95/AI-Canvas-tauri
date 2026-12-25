import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import type { CinemaModelVersion } from '../../types/cinemaLibrary';
import type { ModelView } from '../../types/model3d';
import { mountModelViewport, previewResource, type ModelViewport } from '../../services/director/cinema/modelViewport';
import Select from '../shared/Select';
import './cinemaLibrary.css';

export default function CinemaModelPreview({ projectId, version, group, setGroup, locked, expanded = false,
  initialView, onReady }: {
  expanded?: boolean;
  initialView?: ModelView;
  onReady?: (viewport: ModelViewport | null) => void;
  projectId: string; version: CinemaModelVersion; group: string; setGroup: (s: string) => void; locked: boolean;
}) {
  const t = useT();
  const host = useRef<HTMLDivElement>(null);
  const viewport = useRef<ModelViewport | null>(null);
  const [groups, setGroups] = useState<string[]>();
  const [error, setError] = useState(false);
  const publish = useEffectEvent((view: ModelViewport | null) => onReady?.(view));
  useEffect(() => {
    const element = host.current!;
    const controller = new AbortController();
    function release() {
      publish(null);
      viewport.current?.dispose();
      viewport.current = null;
    }
    function fail() {
      if (!controller.signal.aborted) { release(); setError(true); }
    }
    void previewResource(projectId, version, controller.signal).then((resource) => {
      if (controller.signal.aborted) return resource.dispose();
      try {
        viewport.current = mountModelViewport(element, resource, expanded, fail);
      } catch (cause) {
        resource.dispose();
        throw cause;
      }
      setGroups([...resource.groups.keys()]);
    }).catch(fail);
    return () => { controller.abort(); release(); };
  }, [projectId, version, expanded]);
  useEffect(() => {
    const view = viewport.current;
    if (groups && view) publish(view.focus(group, initialView) ? view : null);
  }, [group, groups, initialView]);
  const missing = group && groups && !groups.includes(group);
  return <>
    <div className="cinema-model-preview" ref={host} aria-label={t('三维模型预览')}>
      {error ? <span role="alert">{t('无法读取三维资产，请检查项目文件')}</span>
        : missing ? <span role="alert">{t('该版本没有对应的模型部件')}</span>
        : !groups ? <span className="ui-spinner" />
        : <small><Icon icon="lucide:rotate-3d" width={13} />{expanded ? t('拖动旋转 · 右键平移 · 滚轮缩放') : t('拖动旋转')}</small>}
    </div>
    {groups && (groups.length > 0 || group) && <Select size="sm" value={group} onChange={setGroup}
      aria-label={t('模型部件')} disabled={locked}
      options={[{ value: '', label: t('完整模型') }, ...groups.map((name) => ({ value: name, label: name }))]} />}
  </>;
}
