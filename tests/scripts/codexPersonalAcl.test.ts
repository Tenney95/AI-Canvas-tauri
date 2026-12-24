import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { executeCodexAppServer } from '../../src/services/chat/externalAgents/codexAppServerAdapter';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, Channel: class {} }));
vi.mock('../../src/services/chat/externalAgents/externalAgentRegistry', () => ({
  getExternalAgentStatus: async () => ({ available: true, executionFingerprint: 'a'.repeat(64), models: [{ id: 'm' }] }),
}));

const root = new URL('../../src-tauri/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const run = () => executeCodexAppServer({
  providerId: 'codex-app-server', invocationId: 'opaque', directChat: true, chatSessionId: 'first',
  projectId: 'p', conversationId: 'c', taskId: 't', stageId: 'chat', runRevision: 1,
  modelId: 'm', expectedFingerprint: 'a'.repeat(64), systemPrompt: '', userPrompt: 'hi',
  maxOutputChars: 2000, signal: new AbortController().signal,
});

describe('Codex personal connection boundaries', () => {
  it('restricts account operations to the existing main capability and protects chat history on startup', () => {
    const permissions = readdirSync(new URL('permissions/', root)).filter((name) =>
      name.endsWith('.toml') && read('permissions/' + name).includes('"codex_runtime_account"'));
    expect(permissions).toEqual(['external-agent.toml']);
    const acl = read('permissions/external-agent.toml');
    for (const group of ['commands.allow', 'commands.deny']) {
      const block = acl.match(new RegExp(`^${group.replace('.', '\\.')}\\s*=\\s*\\[([\\s\\S]*?)\\]`, 'm'))?.[1];
      expect(block).toContain('"codex_runtime_account"');
    }
    const lib = read('src/lib.rs');
    expect(lib).toContain('codex_runtime::codex_runtime_account,');
    expect(lib).toContain('codex_runtime::protect_private_dir(_app.handle())');
    const runtime = read('src/agent/codex_runtime.rs');
    expect(runtime).toMatch(/fn codex_runtime_account[^{]+\{\s*caller\(&webview\)\?/);
    expect(runtime).toMatch(/asset_protocol_scope\(\)\.forbid_directory\(&root,\s*true\)/);
  });

  it('surfaces a rejected refresh without sending a second turn', async () => {
    invoke.mockReset().mockRejectedValueOnce('CODEX_OAUTH_EXPIRED')
      .mockResolvedValueOnce({ invocationId: 'opaque', status: 'unknown', errorCode: 'CODEX_RESULT_UNKNOWN' });
    await expect(run()).rejects.toMatchObject({ code: 'CODEX_OAUTH_EXPIRED', knownNotStarted: true });
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['codex_runtime_start', 'codex_runtime_collect']);
  });

  it('rejects completed receipts for a different invocation', async () => {
    invoke.mockReset().mockRejectedValueOnce(new Error('closed')).mockResolvedValueOnce({
      invocationId: 'other', status: 'completed', result: { text: 'other reply', usageKnown: false },
    });
    await expect(run()).rejects.toMatchObject({ code: 'CODEX_RESULT_UNKNOWN', knownNotStarted: false });
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});
