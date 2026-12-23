/**
 * nativeAppCommandAcl — 回归测试：native application command ACL configuration。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface Capability {
  identifier: string;
  windows?: string[];
  webviews?: string[];
  local?: boolean;
  remote?: { urls: string[] };
  permissions: Array<string | { identifier: string }>;
}

const capabilitiesDirectory = new URL('../../src-tauri/capabilities/', import.meta.url);
const capabilities = readdirSync(capabilitiesDirectory)
  .filter((name) => name.endsWith('.json'))
  .map((name) => JSON.parse(
    readFileSync(new URL(name, capabilitiesDirectory), 'utf8'),
  ) as Capability);
const firstPartyPermission = 'allow-first-party-app-commands';
const permissionId = (entry: Capability['permissions'][number]) => (
  typeof entry === 'string' ? entry : entry.identifier
);

describe('native application command ACL configuration', () => {
  it('limits Sculta to the local main window in both ACL and command checks', () => {
    const granted = capabilities.filter((cap) => cap.permissions.map(permissionId).includes('allow-director-sculta'));
    expect(granted).toHaveLength(1);
    expect(granted[0]).toMatchObject({ local: true, windows: ['main'], permissions: ['allow-director-sculta'] });
    expect(granted[0].webviews).toBeUndefined();
    expect(granted[0].remote).toBeUndefined();
    const directory = new URL('../../src-tauri/permissions/', import.meta.url);
    expect(readdirSync(directory).filter((file) => file.endsWith('.toml')
      && readFileSync(new URL(file, directory), 'utf8').includes('"director_sculta"'))).toEqual(['director-sculta.toml']);
    const source = readFileSync(new URL('../../src-tauri/src/director/blender_runtime/sculta.rs', import.meta.url), 'utf8');
    expect(source).toContain('ensure_trusted_caller(&webview)?');
    expect(source).toContain('webview.label() != "main"');
  });

  it('restricts file job control to the local main window with a native origin check', () => {
    const granted = capabilities.filter((cap) => cap.permissions.map(permissionId).includes('allow-file-job-control'));
    expect(granted).toHaveLength(1);
    expect(granted[0]).toMatchObject({
      identifier: 'file-job-control', local: true, windows: ['main'], permissions: ['allow-file-job-control'],
    });
    expect(granted[0].webviews).toBeUndefined();
    expect(granted[0].remote).toBeUndefined();
    const directory = new URL('../../src-tauri/permissions/', import.meta.url);
    const allowed = readdirSync(directory).filter((name) => name.endsWith('.toml')
      && readFileSync(new URL(name, directory), 'utf8').includes('"control_file_job"'));
    expect(allowed).toEqual(['file-job-control.toml']);
    const guard = readFileSync(new URL('../../src-tauri/src/file_job/control.rs', import.meta.url), 'utf8');
    expect(guard).toContain('ensure_trusted_caller(&webview)?');
    expect(guard).toContain('webview.label() != "main"');
  });

  it('preserves the existing first-party window grants without remote or wildcard scope', () => {
    const capability = capabilities.find((entry) => entry.identifier === 'default');
    expect(capability).toBeDefined();
    expect(capability?.windows).toEqual([
      'main', 'asset-search', 'chat-assistant', 'video-editor', 'style-guide',
    ]);
    expect(capability?.permissions.map(permissionId)).toContain(firstPartyPermission);
    expect(capability?.webviews).toBeUndefined();
    expect(capability?.remote).toBeUndefined();
    expect(capability?.local).not.toBe(false);
  });

  it('does not grant the first-party command set to another capability', () => {
    expect(capabilities
      .filter((entry) => entry.permissions.some((permission) => permissionId(permission) === firstPartyPermission))
      .map((entry) => entry.identifier)).toEqual(['default']);
  });

  it('gives native plugin webviews only the dedicated session bridge', () => {
    const capability = capabilities.find((entry) => entry.identifier === 'plugin-ui-window');
    expect(capability?.webviews).toEqual(['plugin-window-*']);
    expect(capability?.windows).toBeUndefined();
    expect(capability?.remote).toBeUndefined();
    expect(capability?.local).not.toBe(false);
    expect(capability?.permissions).toEqual(['allow-plugin-ui-window-request']);
    for (const other of capabilities.filter((entry) => entry !== capability)) {
      expect([...(other.windows ?? []), ...(other.webviews ?? [])]).not.toContain('*');
      expect([...(other.windows ?? []), ...(other.webviews ?? [])].some((label) => label.startsWith('plugin-window'))).toBe(false);
    }
    const bridgePermission = readFileSync(new URL('../../src-tauri/permissions/plugin-ui-window.toml', import.meta.url), 'utf8');
    expect(bridgePermission).toMatch(/commands\.allow\s*=\s*\["plugin_ui_window_request"\]/u);
    const firstParty = readFileSync(new URL('../../src-tauri/permissions/allow-first-party-app-commands.toml', import.meta.url), 'utf8');
    expect(firstParty).not.toContain('"plugin_ui_window_request"');
    for (const command of ['open_plugin_ui_window', 'close_plugin_ui_window', 'respond_plugin_ui_window_request']) {
      expect(firstParty).toContain(`"${command}"`);
      expect(bridgePermission).not.toContain(`"${command}"`);
    }
  });

  it('limits external Codex commands to the local main window and checks their native caller', () => {
    const capability = capabilities.find((entry) => entry.identifier === 'external-agent');
    expect(capability?.windows).toEqual(['main']);
    expect(capability?.webviews).toBeUndefined();
    expect(capability?.remote).toBeUndefined();
    expect(capability?.local).toBe(true);
    expect(capability?.permissions).toEqual(['allow-external-agent-commands']);
    const permission = readFileSync(new URL('../../src-tauri/permissions/external-agent.toml', import.meta.url), 'utf8');
    const firstParty = readFileSync(new URL('../../src-tauri/permissions/allow-first-party-app-commands.toml', import.meta.url), 'utf8');
    for (const suffix of ['status', 'register', 'configure', 'remove', 'start', 'cancel', 'collect']) {
      const command = `codex_runtime_${suffix}`;
      expect(permission).toContain(`"${command}"`);
      expect(firstParty).not.toContain(`"${command}"`);
    }
    const runtime = readFileSync(new URL('../../src-tauri/src/agent/codex_runtime.rs', import.meta.url), 'utf8');
    expect(runtime).toContain('ensure_trusted_caller(webview)');
    expect(runtime).toContain('webview.label() != "main"');
  });

  it('limits folder-backed project store commands to the local main window and checks their native caller', () => {
    const granted = capabilities.filter((cap) => cap.permissions.map(permissionId).includes('allow-project-store'));
    expect(granted).toHaveLength(1);
    expect(granted[0]).toMatchObject({
      identifier: 'project-store',
      local: true,
      windows: ['main'],
      permissions: ['allow-project-store'],
    });
    expect(granted[0].webviews).toBeUndefined();
    expect(granted[0].remote).toBeUndefined();
    const permission = readFileSync(new URL('../../src-tauri/permissions/project-store.toml', import.meta.url), 'utf8');
    const firstParty = readFileSync(new URL('../../src-tauri/permissions/allow-first-party-app-commands.toml', import.meta.url), 'utf8');
    for (const command of [
      'project_store_list',
      'project_store_probe_roots',
      'project_store_pick_directory',
      'project_store_pick_file',
      'project_store_inspect_candidate',
      'project_store_create',
      'project_store_register_open',
      'project_store_close',
      'project_store_unregister',
      'project_store_relocate',
      'project_store_read',
      'project_store_commit',
      'project_store_recover_backup',
      'project_store_write_cover',
      'project_store_read_cover',
    ]) {
      expect(permission).toContain(`"${command}"`);
      expect(firstParty).not.toContain(`"${command}"`);
    }
    const source = readFileSync(new URL('../../src-tauri/src/files/project_store/mod.rs', import.meta.url), 'utf8');
    expect(source).toContain('ensure_trusted_caller(webview)');
    expect(source).toContain('webview.label() != "main"');
  });
});
