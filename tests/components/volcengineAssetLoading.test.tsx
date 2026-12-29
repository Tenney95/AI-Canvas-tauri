import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../../src/store/useAppStore';
import type { VolcengineAsset, VolcengineAssetLibraryConfig } from '../../src/types/volcengineAssetLibrary';
import type { AssetLibraryRequestOptions, VolcenginePage } from '../../src/services/ai/providers/volcengineAssetLibrary';
import VolcengineAssetLibraryPanel from '../../src/components/volcengine/VolcengineAssetLibraryPanel';
import VolcengineAssetPickerDialog from '../../src/components/volcengine/VolcengineAssetPickerDialog';
import { createHostRenderer, node, nodes, text, type HostNode } from './reactHostRenderer';

const driver = vi.hoisted(() => ({
  state: {} as AppState, groups: vi.fn(), assets: vi.fn(), count: vi.fn(), confirm: vi.fn(), secret: vi.fn(),
}));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: <T,>(selector: (state: AppState) => T) => selector(driver.state),
}));
vi.mock('../../src/services/providerSecretService', () => ({ readAppSecret: driver.secret }));
vi.mock('../../src/services/ai/providers/volcengineAssetLibrary', () => ({
  listAssetGroups: driver.groups, listAssets: driver.assets,
}));
vi.mock('../../src/services/ai/providers/volcengineAssetUpload', () => ({ createVolcengineAssetViaTos: vi.fn() }));
vi.mock('../../src/services/fs/core', () => ({ isTauriEnv: () => true, getAssetUrlFromPath: vi.fn() }));
vi.mock('@iconify/react', () => ({ Icon: 'asset-icon' }));
vi.mock('../../src/components/shared/Select', () => ({ default: 'asset-select' }));
vi.mock('../../src/components/shared/ModalOverlay', () => ({ default: 'asset-modal' }));
vi.mock('../../src/components/shared/PopupCloseButton', () => ({ default: 'asset-close' }));
vi.mock('../../src/components/shared/ViewportImage', () => ({ default: 'asset-image' }));
vi.mock('../../src/components/shared/VideoThumbnail', () => ({ default: 'asset-video' }));
vi.mock('../../src/i18n', () => {
  const t = (key: string, vars?: Record<string, string | number>) => Object.entries(vars ?? {})
    .reduce((s, [k, v]) => s.replaceAll('{' + k + '}', String(v)), key);
  return { useT: () => t, t };
});

type Surface = '侧栏' | '弹窗';
const renderer = createHostRenderer();
let root: ReturnType<typeof renderer.createRoot>;
let container: HostNode;
function page(name: string, totalCount = 1): VolcenginePage<VolcengineAsset> {
  return { totalCount, items: [{ id: name, name, status: 'Active', assetType: 'Image', groupId: 'group' }] };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
  driver.secret.mockResolvedValue('fixture');
  driver.groups.mockResolvedValue({ items: [{ id: 'group', name: '素材组甲' }] });
  driver.assets.mockResolvedValue(page('初始素材', 44));
  container = node('root');
  root = renderer.createRoot(container);
});
afterEach(async () => {
  await act(async () => { renderer.updateContainer(null, root, null); });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
}
async function render(surface: Surface, library: Partial<VolcengineAssetLibraryConfig> = {}, open = true, id = 'volcengine') {
  const provider = { name: '方舟', catalogId: 'volcengine', apiKey: '', assetLibrary: { enabled: true, projectName: '甲', ...library } };
  driver.state = { config: { providers: { [id]: provider } } } as unknown as AppState;
  await act(async () => {
    renderer.updateContainer(surface === '侧栏'
      ? <VolcengineAssetLibraryPanel onCountChange={driver.count} />
      : <VolcengineAssetPickerDialog isOpen={open} selectedAssetIds={[]} onClose={() => {}} onConfirm={driver.confirm} />,
    root, null);
  });
  await flush();
}
async function search(value: string) {
  const field = nodes(container).find((n) => n.type === 'input' && String(n.props.placeholder).includes('搜索'))!;
  await act(async () => { (field.props.onChange as (e: unknown) => void)({ target: { value } }); });
  await flush();
}
function refresh() {
  return nodes(container).find((item) => item.type === 'button' && nodes(item).some((n) => n.props.icon === 'mdi:refresh'))!;
}
function pendingList() {
  let finish!: (data: VolcenginePage<VolcengineAsset>) => void;
  let fail!: (error: Error) => void;
  driver.assets.mockImplementationOnce(() => new Promise<VolcenginePage<VolcengineAsset>>((resolve, reject) => {
    finish = resolve; fail = reject;
  }));
  return {
    success: () => act(async () => { finish(page('过期素材', 81)); }),
    failure: () => act(async () => { fail(new Error('过期异常')); }),
  };
}
function signal() {
  const request = driver.assets.mock.lastCall![0] as AssetLibraryRequestOptions;
  expect(driver.groups.mock.lastCall![0].signal).toBe(request.signal);
  return request.signal;
}

describe.each(['侧栏', '弹窗'] as const)('方舟素材%s', (surface) => {
  it.each(['success', 'failure'] as const)('旧搜索迟到的 %s 不得覆盖新结果和计数', async (outcome) => {
    await render(surface);
    const old = pendingList();
    await search('旧');
    const first = signal();
    driver.assets.mockResolvedValueOnce(page('最新素材'));
    await search('新');
    await old[outcome]();
    expect(text(container)).toContain('最新素材');
    expect(text(container)).not.toMatch(/过期素材|过期异常/);
    expect(first?.aborted).toBe(true);
    expect(refresh().props.disabled).toBe(false);
    if (surface === '侧栏') expect(driver.count).toHaveBeenLastCalledWith(1);
    else expect(text(container)).toContain('第 1 / 1 页');
  });

  it('旧请求结束不会提前解除忙碌，当前请求失败仍显示错误', async () => {
    await render(surface);
    const stale = pendingList();
    await search('先');
    const active = pendingList();
    await search('后');
    await stale.success();
    expect(refresh().props.disabled).toBe(true);
    expect(text(container)).not.toContain('过期素材');
    await active.failure();
    expect(refresh().props.disabled).toBe(false);
    expect(text(container)).toContain('过期异常');
  });

  it('停用时取消列表，重新启用后只显示新库结果', async () => {
    await render(surface);
    const pending = pendingList();
    await search('禁用前');
    const first = signal();
    await render(surface, { enabled: false });
    await pending.success();
    expect(first?.aborted).toBe(true);
    if (surface === '侧栏') expect(driver.count).toHaveBeenLastCalledWith(0);
    expect(text(container)).not.toContain('过期素材');
    driver.assets.mockResolvedValueOnce(page('重新启用'));
    await render(surface);
    expect(text(container)).toContain('重新启用');
  });

  it('刷新后卸载组件时取消分组和素材查询', async () => {
    await render(surface);
    const pending = pendingList();
    await act(async () => { (refresh().props.onClick as () => void)(); });
    const first = signal();
    await act(async () => { renderer.updateContainer(null, root, null); });
    expect(first?.aborted).toBe(true);
    await pending.failure();
  });
});

function button(label: string) {
  return nodes(container).find((n) => n.type === 'button' && text(n).includes(label))!;
}
async function click(label: string) {
  const target = button(label);
  expect(target.props.disabled).not.toBe(true);
  await act(async () => { (target.props.onClick as () => void)(); });
  await flush();
}
function group() {
  return nodes(container).find((n) => n.type === 'asset-select')!;
}
async function selectGroupAndAsset() {
  await render('弹窗');
  await act(async () => { (group().props.onChange as (id: string) => void)('group'); });
  await flush();
  await click('初始素材');
  expect(button('添加所选素材').props.disabled).toBe(false);
}

describe('方舟选择弹窗按库隔离', () => {
  it.each([
    ['项目', { projectName: '乙' }],
    ['区域', { region: 'qa-east' }],
    ['地址', { apiBaseUrl: 'https://assets.example' }],
    ['访问凭据', { accessKeyIdRef: 'secret:other-access' }],
    ['私密凭据', { secretAccessKeyRef: 'secret:other-secret' }],
    ['停用', { enabled: false }],
    ['连接', {}],
  ] as const)('切换%s后清空旧选择与分组，即使新库有同名素材也要重选', async (reason, library) => {
    await selectGroupAndAsset();
    const prior = driver.assets.mock.calls.length;
    await render('弹窗', library, true, reason === '连接' ? 'other' : 'volcengine');
    expect(button('添加所选素材').props.disabled).toBe(true);
    expect(group().props.value).toBe('');
    expect(driver.confirm).not.toHaveBeenCalled();
    if (reason !== '停用') {
      const calls = driver.assets.mock.calls.slice(prior);
      expect(calls).toHaveLength(1);
      expect(calls[0][1]).toBeUndefined();
    }
  });

  it('等新凭据读取后才查询，不使用上一库的凭据', async () => {
    await selectGroupAndAsset();
    const prior = driver.assets.mock.calls.length;
    let resolve!: (key: string) => void;
    driver.secret.mockImplementationOnce(() => new Promise<string>((done) => { resolve = done; }));
    await render('弹窗', { projectName: '乙', accessKeyIdRef: 'secret:new' });
    expect(driver.assets).toHaveBeenCalledTimes(prior);
    expect(button('添加所选素材').props.disabled).toBe(true);
    expect(text(container)).not.toContain('初始素材');
    await act(async () => { resolve('updated'); });
    await flush();
    expect(driver.assets.mock.lastCall![0]).toMatchObject({ accessKeyId: 'updated', projectName: '乙' });
  });

  it('同库翻页和搜索后仍可确定原来的选择，空白项目名等价于默认项目', async () => {
    await render('弹窗', { projectName: '  ' });
    await click('初始素材');
    driver.assets.mockResolvedValue(page('另一素材', 44));
    await click('下一页');
    expect(driver.assets.mock.lastCall![3]).toBe(2);
    await search('另一');
    await render('弹窗', { projectName: 'default', region: 'cn-beijing' });
    await click('添加所选素材');
    expect(driver.confirm).toHaveBeenCalledWith([expect.objectContaining({ asset: expect.objectContaining({ id: '初始素材' }) })]);
  });
});
