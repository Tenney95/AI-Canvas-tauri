/** 仅接收宿主发送的任务计数，不接收或保存文件路径。 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isTauriEnv } from './core';

export interface FileJob {
  id: string;
  kind: 'pack' | 'unpack' | 'lookup' | 'trash' | 'copy' | 'scan';
  phase: 'queued' | 'paused' | 'running' | 'committing' | 'stopping' | 'checking' | 'review' | 'done' | 'finished';
  sequence: number;
  bytes: number;
  items: number;
}

export type JobAction = 'cancel' | 'pause' | 'resume' | 'ack';

export function controlFileJob(action: JobAction, id: string) {
  return invoke<FileJob[]>('control_file_job', { action, id });
}

export function observeFileJobs(receive: (row: FileJob) => void, failed: () => void) {
  if (!isTauriEnv()) return;
  const seen = new Map<string, number>();
  let alive = true;
  const stops: Array<() => void> = [];
  const accept = (job: FileJob) => {
    if (!alive || !job || typeof job.id !== 'string' || !/^[a-f0-9]{32}$/.test(job.id)
      || !['pack', 'unpack', 'lookup', 'trash', 'copy', 'scan'].includes(job.kind)
      || !['queued', 'paused', 'running', 'committing', 'stopping', 'checking', 'finished', 'done', 'review'].includes(job.phase)
      || ![job.bytes, job.items, job.sequence].every((value) => Number.isSafeInteger(value) && value >= 0)
      || (seen.get(job.id) ?? -1) >= job.sequence) return;
    seen.set(job.id, job.sequence);
    if (seen.size > 512) seen.delete(seen.keys().next().value!);
    receive(job);
  };
  void listen<FileJob>('file-job-state', ({ payload }) => accept(payload)).then(async (stop) => {
    if (!alive) { stop(); return; }
    stops.push(stop);
    const pending = await invoke<FileJob[]>('control_file_job', { action: 'review' });
    pending.forEach(accept);
  }).catch(() => { if (alive) failed(); });
  return () => { alive = false; stops.forEach((stop) => stop()); };
}
