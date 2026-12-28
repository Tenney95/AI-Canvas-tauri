/**
 * settings/FileAppSettings — 文件与应用设置子页。
 * 展示并配置项目数据目录、默认根目录与应用可执行文件目录，
 * 支持在系统文件管理器中打开这些目录，并监听磁盘变更事件刷新路径。
 */
import { useEffect, useState } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { useShallow } from 'zustand/react/shallow';
import {
  getAppExecutableDir,
  getBaseDir,
  getDefaultBaseDir,
  getProjectDataDir,
  isTauriEnv,
  openDirectoryInFileManager,
  PROJECT_DISK_CHANGED_EVENT,
} from '../../services/fileService';
import {
  upgradeAllLegacyNativeProjectsToFolder,
  type BatchUpgradeSummary,
} from '../../services/projectStore/legacyNativeUpgrade';
import { projectStorePickDirectory } from '../../services/projectStore/client';
import type { PickedCandidate } from '../../services/projectStore/types';
import { extractSafeProjectErrorReason } from '../../utils/projectCreateError';
import { useAppStore } from '../../store/useAppStore';
import {
  chooseDirectorBlenderInstallation,
  detectDirectorBlenderInstallation,
  type DirectorBlenderInstallationCandidate,
} from '../../services/director/directorBlenderRuntimeService';
import { BLENDER_RUNTIME_UNAVAILABLE_REASON } from '../../services/director/directorRuntimeRegistry';
import AnimatedButton from '../shared/AnimatedButton';
import ProjectDirectoryRulesHint from '../shared/ProjectDirectoryRulesHint';
import { t as translate, useT } from '../../i18n';

const isMacOS = typeof navigator !== 'undefined'
  && (/mac/i.test(navigator.platform || '') || /Macintosh|Mac OS X/.test(navigator.userAgent || ''));

interface ExternalEditorRow {
  id: string;
  label: string;
  path?: string;
  description: string;
  onChoose: () => Promise<void>;
}

const blenderInstallationMessages = new Set([
  BLENDER_RUNTIME_UNAVAILABLE_REASON, 'Blender 安装检测失败', 'Blender 选择失败',
  'Blender 原生运行时调用失败', 'Blender 安装候选格式无效', 'Blender 安装发现结果格式无效', '无法打开 Blender 文件选择器',
]);

function formatBlenderInstallation(candidate: DirectorBlenderInstallationCandidate): string {
  const version = candidate.versionHint?.trim();
  if (!version || candidate.displayName.includes(version)) return candidate.displayName;
  return `${candidate.displayName} · ${version}`;
}

interface UpgradeBatch {
  summary: BatchUpgradeSummary;
  target: PickedCandidate | null;
}

/** 单项重试只替换对应失败记录。未核实的结果不能解除切换保存根目录的限制。 */
function mergeUpgradeRetry(previous: BatchUpgradeSummary, projectId: string, retry: BatchUpgradeSummary): BatchUpgradeSummary {
  if (!previous.failed.includes(projectId) || retry.total !== 1
    || retry.upgraded + retry.alreadyUpgraded + retry.failed.length !== 1
    || retry.failed.length !== retry.failedDetails.length
    || retry.failed.some(id => id !== projectId) || retry.failedDetails.some(item => item.projectId !== projectId)) {
    throw new Error(translate('无法确认重试结果，请重新检查全部项目'));
  }
  const failedDetails = previous.failedDetails.flatMap(item => item.projectId === projectId ? retry.failedDetails : [item]);
  return {
    total: previous.total,
    upgraded: previous.upgraded + retry.upgraded,
    alreadyUpgraded: previous.alreadyUpgraded + retry.alreadyUpgraded,
    failed: failedDetails.map(item => item.projectId),
    failedDetails,
    hasRestrictedFailure: failedDetails.some(item => item.restrictedPath),
  };
}

export default function FileAppSettings({ active }: { active: boolean }) {
  const t = useT();
  const { config, updateConfig, saveConfig, currentProjectId } = useAppStore(useShallow((state) => ({
    config: state.config,
    updateConfig: state.updateConfig,
    saveConfig: state.saveConfig,
    currentProjectId: state.currentProjectId,
  })));
  const [projectDir, setProjectDir] = useState<string | null>(null);
  const [defaultBaseDir, setDefaultBaseDir] = useState<string | null>(null);
  const [appExecutableDir, setAppExecutableDir] = useState<string | null>(null);
  const [dirLoading, setDirLoading] = useState(false);
  const [blenderInstallation, setBlenderInstallation] =
    useState<DirectorBlenderInstallationCandidate | null>(null);
  const [blenderLoading, setBlenderLoading] = useState(true);
  const [blenderError, setBlenderError] = useState<string | null>(null);
  const [batchUpgrading, setBatchUpgrading] = useState(false);
  const [upgradeBatch, setUpgradeBatch] = useState<UpgradeBatch | null>(null);
  const [upgradeError, setUpgradeError] = useState<string | null>(null);
  const batchUpgradeSummary = upgradeBatch?.summary;

  const runUpgrade = async (action: 'in-place' | 'move' | { retry: string }) => {
    if (batchUpgrading) return;
    const retry = typeof action === 'object' ? action.retry : undefined;
    let target = retry ? upgradeBatch?.target ?? null : null;
    let failure = action === 'move' || target ? t('迁出升级失败，原数据已保留') : t('批量原位升级失败，原数据已保留');
    setBatchUpgrading(true);
    try {
      if (action === 'move') {
        target = await projectStorePickDirectory(t('选择新项目存放根目录'));
        if (!target) return;
      }
      setUpgradeError(null);
      const result = await upgradeAllLegacyNativeProjectsToFolder({
        ...(target ? { targetParentCandidate: { candidateId: target.candidateId } } : {}),
        ...(retry ? { projectId: retry } : {}),
      });
      const summary = retry && batchUpgradeSummary ? mergeUpgradeRetry(batchUpgradeSummary, retry, result) : result;
      const { upgraded, failed } = summary;
      // 仅在当前设置页保留未完成迁出的目录凭证，续办不重新选址。
      setUpgradeBatch({ summary, target: failed.length ? target : null });
      failure = t('刷新项目列表失败，请重新检查全部项目');
      await useAppStore.getState().refreshProjectCatalog();
      if (failed.length) {
        useAppStore.getState().showToast(target
          ? t('已升级 {upgraded} 个，仍有 {failed} 个未完成，保存根目录未变', { upgraded, failed: failed.length })
          : t('已落盘升级 {upgraded} 个项目，{failed} 个未完成', { upgraded, failed: failed.length }), 'info');
      } else if (target) {
        failure = t('项目升级已完成，请检查保存根目录设置');
        updateConfig({ baseDataDir: target.path });
        await saveConfig({ silent: true });
        useAppStore.getState().showToast(upgraded > 0
          ? t('已升级 {upgraded} 个旧项目并切换保存根目录，原目录已保留', { upgraded })
          : t('已完成目录化检查并切换保存根目录'), 'success');
      } else {
        useAppStore.getState().showToast(t('全部项目目录化检查完成（新升级 {upgraded} 个）', { upgraded }), 'success');
      }
    } catch (error) {
      const reason = extractSafeProjectErrorReason(error);
      const message = reason ? `${failure} · ${reason}` : failure;
      setUpgradeError(message);
      useAppStore.getState().showToast(message, 'error');
    } finally {
      setBatchUpgrading(false);
    }
  };

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const refreshDirectories = () => {
      setDirLoading(true);
      Promise.all([
        currentProjectId ? getProjectDataDir(currentProjectId) : Promise.resolve(null),
        getDefaultBaseDir(),
        getAppExecutableDir(),
      ])
        .then(([nextProjectDir, nextDefaultBaseDir, nextAppExecutableDir]) => {
          if (cancelled) return;
          setProjectDir(nextProjectDir);
          setDefaultBaseDir(nextDefaultBaseDir);
          setAppExecutableDir(nextAppExecutableDir);
        })
        .catch(() => {
          if (cancelled) return;
          setProjectDir(null);
          setDefaultBaseDir(null);
          setAppExecutableDir(null);
        })
        .finally(() => {
          if (!cancelled) setDirLoading(false);
        });
    };
    refreshDirectories();
    window.addEventListener(PROJECT_DISK_CHANGED_EVENT, refreshDirectories);
    return () => {
      cancelled = true;
      window.removeEventListener(PROJECT_DISK_CHANGED_EVENT, refreshDirectories);
    };
  }, [active, currentProjectId]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void detectDirectorBlenderInstallation()
      .then((candidate) => {
        if (cancelled) return;
        setBlenderInstallation(candidate);
        setBlenderError(null);
      })
      .catch((error) => {
        if (cancelled) return;
        setBlenderInstallation(null);
        setBlenderError(error instanceof Error ? error.message : 'Blender 安装检测失败');
      })
      .finally(() => {
        if (!cancelled) setBlenderLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active]);

  const chooseDirectory = async (
    title: string,
    patch: (path: string) => Record<string, string>,
  ) => {
    try {
      const selected = await openDialog({ directory: true, title });
      if (selected && typeof selected === 'string') {
        updateConfig(patch(selected));
        await saveConfig().catch(() => { /* 设置 Store 已给出保存失败的具体原因。 */ });
      }
    } catch {
      useAppStore.getState().showToast(t('目录选择或保存失败，请重试'), 'error');
    }
  };

  const chooseApplication = async (
    title: string,
    name: string,
    patch: (path: string) => Record<string, string>,
    currentPath?: string,
  ) => {
    try {
      const isMacPath = (p: string) => p.startsWith('/') || p.startsWith('~');
      const defaultPath = isMacOS
        ? (currentPath?.trim() && isMacPath(currentPath.trim()) ? currentPath.trim() : '/Applications')
        : (currentPath?.trim() || undefined);

      const selected = await openDialog({
        multiple: false,
        title,
        filters: [{ name, extensions: [isMacOS ? 'app' : 'exe'] }],
        defaultPath,
        ...(isMacOS ? { canCreateDirectories: false } : {}),
      });
      if (selected && typeof selected === 'string') {
        updateConfig(patch(selected));
        await saveConfig();
      }
    } catch {
      useAppStore.getState().showToast(t('程序选择或保存失败，请重试'), 'error');
    }
  };

  const chooseBlender = async () => {
    setBlenderLoading(true);
    setBlenderError(null);
    try {
      setBlenderInstallation(await chooseDirectorBlenderInstallation());
    } catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError')) {
        setBlenderError(error instanceof Error ? error.message : 'Blender 选择失败');
      }
    } finally {
      setBlenderLoading(false);
    }
  };

  const baseDataDir = config.baseDataDir;
  const editors: ExternalEditorRow[] = [
    {
      id: 'photoshop',
      label: 'Photoshop',
      path: config.photoshopPath,
      description: t('用于图片节点的「在 PS 中打开」'),
      onChoose: () => chooseApplication(
        isMacOS ? t('选择 Photoshop.app') : t('选择 Photoshop.exe'),
        'Photoshop',
        (photoshopPath) => ({ photoshopPath }),
        config.photoshopPath,
      ),
    },
    {
      id: 'premiere',
      label: 'Adobe Premiere Pro',
      path: config.premierePath,
      description: t('用于视频节点的「在 PR 中打开」'),
      onChoose: () => chooseApplication(
        t('选择 Adobe Premiere Pro'),
        'Adobe Premiere Pro',
        (premierePath) => ({ premierePath }),
        config.premierePath,
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <div data-onboarding-target="storage">
        <h3 className="text-sm font-medium text-canvas-text mb-2">{t('文件保存位置')}</h3>
        <div className="bg-canvas-card border border-canvas-border rounded-lg p-2">
          <div className="mb-3">
            <div className="text-xs text-canvas-text-muted mb-1.5">{t('保存根目录')}</div>
            <div className="flex items-center gap-2">
              <div className={`flex-1 min-w-0 text-[11px] break-all rounded-md px-3 py-1.5 border border-canvas-border ${
                baseDataDir
                  ? 'text-canvas-text-secondary font-mono leading-relaxed bg-canvas-surface select-all'
                  : 'text-canvas-text-muted bg-canvas-surface italic'
              }`}>
                {baseDataDir || t('未设置（使用系统默认目录）')}
              </div>
              <AnimatedButton
                type="button"
                className="settings-save-btn shrink-0 text-xs"
                disabled={batchUpgrading}
                onClick={() => chooseDirectory(t('选择文件保存根目录'), (path) => ({ baseDataDir: path }))}
              >
                {baseDataDir ? t('更换') : t('选择文件夹')}
              </AnimatedButton>
            </div>
          </div>

          <div className="text-[11px] text-canvas-text-muted leading-relaxed mb-3 space-y-1">
            <div>
              {t('文件保存为：')}<span className="text-canvas-text-secondary font-mono">{baseDataDir || t('系统目录')}/{'{项目ID}'}/...</span>
            </div>
            <div>
              {t('更改保存根目录仅作为后续默认新建与默认导入的建议位置，不会移动或影响已在任意位置打开的项目。')}
            </div>
          </div>

          <ProjectDirectoryRulesHint className="mb-3" />

          {isTauriEnv() && (
            <div className="mb-3 rounded-md border border-canvas-border bg-canvas-surface px-3 py-2 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-canvas-text">{t('项目文件夹原位升级')}</div>
                  <div className="mt-0.5 text-[11px] text-canvas-text-muted">
                    {batchUpgradeSummary
                      ? t('本次升级 {upgraded} 个，已升级 {already} 个，未完成 {failed} 个。', {
                          upgraded: batchUpgradeSummary.upgraded,
                          already: batchUpgradeSummary.alreadyUpgraded,
                          failed: batchUpgradeSummary.failed.length,
                        })
                      : t('把尚未打开过的旧版桌面项目一次性原位落盘为 project.aicproj + .aicanvas/project.db，不搬移任何目录。')}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  <AnimatedButton
                    type="button"
                    className="settings-save-btn shrink-0 text-xs"
                    disabled={batchUpgrading}
                    onClick={() => runUpgrade('in-place')}
                  >
                    {batchUpgrading ? t('升级中…') : t('一键全部落盘')}
                  </AnimatedButton>
                  <AnimatedButton
                    type="button"
                    className="settings-save-btn shrink-0 text-xs"
                    disabled={batchUpgrading}
                    onClick={() => runUpgrade('move')}
                  >
                    {t('选择新目录并迁出升级')}
                  </AnimatedButton>
                </div>
              </div>
              {upgradeError && <div className="ui-alert ui-alert--danger break-words" role="alert">{upgradeError}</div>}
              {batchUpgradeSummary && batchUpgradeSummary.failedDetails.length > 0 && (
                <div className="rounded border border-canvas-border bg-canvas-bg/50 p-2 text-[11px] leading-relaxed text-canvas-text-secondary space-y-1">
                  {batchUpgradeSummary.hasRestrictedFailure && (
                    <div className="ui-alert ui-alert--warning">
                      {t('目录受限。请点击「选择新目录并迁出升级」，选择可写的普通文件夹，原目录会保留。')}
                    </div>
                  )}
                  {upgradeBatch?.target && (
                    <div>{t('全部升级成功后，保存根目录才会切换到「{name}」。', { name: upgradeBatch.target.displayName })}</div>
                  )}
                  <ul className="max-h-60 overflow-y-auto divide-y divide-canvas-border">
                    {batchUpgradeSummary.failedDetails.map((item) => (
                      <li key={item.projectId} className="flex items-center gap-2 py-1">
                        <div className="min-w-0 flex-1 break-words">
                          <div className="font-medium text-canvas-text">{item.name}</div>
                          <div>{item.reason}</div>
                        </div>
                        <button
                          type="button"
                          className="ui-btn ui-btn--sm shrink-0"
                          aria-label={t('重试升级「{name}」', { name: item.name })}
                          disabled={batchUpgrading}
                          onClick={() => runUpgrade({ retry: item.projectId })}
                        >
                          {t('重试')}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          <div className="space-y-2 py-2 border-y border-canvas-border">
            {[
              { label: t('应用所在目录'), path: appExecutableDir, mayBeUnsupported: true },
              { label: t('默认存储目录'), path: defaultBaseDir, mayBeUnsupported: false },
            ].map(({ label, path, mayBeUnsupported }) => (
              <div className="min-w-0" key={label}>
                <div className="text-xs text-canvas-text-muted mb-0.5">{label}</div>
                <div className={`text-[11px] break-all leading-relaxed select-all ${
                  path ? 'text-canvas-text-secondary font-mono' : 'text-canvas-text-muted italic'
                }`}>
                  {dirLoading
                    ? t('加载中…')
                    : path
                      || (isTauriEnv() && mayBeUnsupported
                        ? t('当前系统暂不支持读取')
                        : t('仅在 Tauri 桌面环境中可用'))}
                </div>
              </div>
            ))}
          </div>

          <div className="pt-2">
            {dirLoading ? (
              <div className="text-xs text-canvas-text-muted">{t('加载中…')}</div>
            ) : projectDir ? (
              <div className="space-y-2">
                <div className="flex items-start gap-2 min-w-0">
                  <svg className="shrink-0 mt-0.5" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                  </svg>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs text-canvas-text-muted mb-0.5">{t('当前项目目录')}</div>
                    <div className="text-[11px] text-canvas-text-secondary break-all font-mono leading-relaxed select-all">{projectDir}</div>
                  </div>
                </div>
                <AnimatedButton
                  type="button"
                  className="settings-save-btn"
                  onClick={async () => {
                    try {
                      const dir = baseDataDir || await getBaseDir();
                      if (dir) await openDirectoryInFileManager(dir);
                    } catch (error) {
                      console.warn('无法打开文件夹:', error);
                    }
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                    <polyline points="15 3 21 3 21 9" />
                    <line x1="10" y1="14" x2="21" y2="3" />
                  </svg>
                  {t('打开文件夹')}
                </AnimatedButton>
              </div>
            ) : (
              <div className="text-xs text-canvas-text-muted">
                {isTauriEnv() ? t('打开任意项目后显示当前项目目录') : t('仅在 Tauri 桌面环境中可用')}
              </div>
            )}
          </div>
        </div>
      </div>

      <div>
        <h3 className="text-sm font-medium text-canvas-text mb-2">{t('外部编辑器')}</h3>
        <div className="bg-canvas-card border border-canvas-border rounded-lg p-2 divide-y divide-canvas-border">
          {editors.map((editor) => (
            <div key={editor.id} className="py-2 first:pt-0 last:pb-0">
              <div className="text-xs text-canvas-text-muted mb-1.5">{editor.label}</div>
              <div className="flex items-center gap-2">
                <div className={`flex-1 min-w-0 text-[11px] break-all leading-relaxed rounded-md px-3 py-1.5 border border-canvas-border ${
                  editor.path
                    ? 'text-canvas-text-secondary font-mono bg-canvas-surface select-all'
                    : 'text-canvas-text-muted bg-canvas-surface italic'
                }`}>
                  {editor.path || t('未设置（自动检测）')}
                </div>
                <AnimatedButton
                  type="button"
                  className="settings-save-btn shrink-0 text-xs"
                  onClick={() => { void editor.onChoose(); }}
                >
                  {editor.path ? t('更换') : t('选择文件')}
                </AnimatedButton>
              </div>
              <p className="text-[11px] text-canvas-text-muted leading-relaxed mt-1.5">
                {editor.description}；{t('手动路径优先，未设置时自动检测常见安装位置')}
              </p>
            </div>
          ))}
          <div className="py-2 first:pt-0 last:pb-0">
            <div className="text-xs text-canvas-text-muted mb-1.5">Blender</div>
            <div className="flex items-center gap-2">
              <div className={`flex-1 min-w-0 text-[11px] break-words leading-relaxed rounded-md px-3 py-1.5 border border-canvas-border bg-canvas-surface ${
                blenderInstallation ? 'text-canvas-text-secondary' : 'text-canvas-text-muted italic'
              }`}>
                {blenderLoading
                  ? t('检测中…')
                  : blenderInstallation
                    ? formatBlenderInstallation(blenderInstallation)
                    : t('未检测到唯一安装，请选择 Blender 应用')}
              </div>
              <AnimatedButton
                type="button"
                className="settings-save-btn shrink-0 text-xs"
                disabled={blenderLoading}
                onClick={() => { void chooseBlender(); }}
              >
                {blenderInstallation ? t('重新选择') : t('选择 Blender')}
              </AnimatedButton>
            </div>
            <p className="text-[11px] text-canvas-text-muted leading-relaxed mt-1.5">
              {t('自动检测常见安装位置；多个版本可手动选择。Windows 选择 blender.exe，macOS 选择 Blender.app。记住本机选择，每次启动前重新校验。')}
            </p>
            {blenderError && (
              <p className="mt-1 text-[11px] leading-relaxed text-red-400" role="alert">
                {blenderInstallationMessages.has(blenderError) ? t(blenderError) : blenderError}
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
