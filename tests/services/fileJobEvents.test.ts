/** 旧事件与冷启动重发均不能让已结束的文件任务重新出现。 */
import { expect, it, vi } from 'vitest';
import { controlFileJob, observeFileJobs } from '../../src/services/fs/fileJobEvents';

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  stop: vi.fn(),
  invoke: vi.fn(),
}));
vi.mock('../../src/services/fs/core', () => ({ isTauriEnv: () => true }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (event: string, handler: (event: { payload: unknown }) => void) => {
    mocks.listeners.set(event, handler);
    return mocks.stop;
  },
}));

it('ignores invalid, late or duplicated updates and releases listeners after disposal', async () => {
  const receive = vi.fn();
  const failed = vi.fn();
  let resolve!: (rows: unknown[]) => void;
  mocks.invoke.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  const dispose = observeFileJobs(receive, failed);
  await Promise.resolve();
  expect(mocks.invoke).toHaveBeenCalledWith('control_file_job', { action: 'review' });
  const update = mocks.listeners.get('file-job-state')!;
  const job = { id: '3'.repeat(32), kind: 'trash', items: 0, bytes: 0, phase: 'running', sequence: 1 };
  update({ payload: { ...job, kind: '__proto__' } });
  update({ payload: { ...job, bytes: 'bad' } });
  update({ payload: job });
  update({ payload: { ...job, phase: 'done', sequence: 3 } });
  update({ payload: { ...job, sequence: 2 } });
  const old = { ...job, id: '4'.repeat(32), phase: 'review', sequence: 0 };
  resolve([{ ...job, phase: 'review', sequence: 0 }, old, old]);
  await Promise.resolve();
  expect(receive.mock.calls.map(([row]) => row.phase)).toEqual(['running', 'done', 'review']);
  expect(failed).not.toHaveBeenCalled();
  dispose?.();
  update({ payload: { ...job, sequence: 4 } });
  expect(receive).toHaveBeenCalledTimes(3);
  await Promise.resolve();
  expect(mocks.stop).toHaveBeenCalledOnce();
});

it('sends controls by opaque ID without paths or project details', async () => {
  const id = 'a'.repeat(32);
  for (const action of ['pause', 'resume', 'cancel', 'ack'] as const) {
    mocks.invoke.mockResolvedValueOnce([]);
    await controlFileJob(action, id);
    expect(mocks.invoke).toHaveBeenLastCalledWith('control_file_job', { action, id });
  }
});
