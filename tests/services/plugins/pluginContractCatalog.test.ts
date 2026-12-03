import { describe, expect, it } from 'vitest';
import { inspectPluginContract, PLUGIN_INSPECT_SCHEMA } from '../../../src/services/plugins/pluginContractCatalog';
import { PLUGIN_HOST } from '../../../src/services/plugins/pluginHost';
import type { InstalledPlugin } from '../../../src/types/plugin';

function installedPlugin(id: string): InstalledPlugin {
  return { id, enabled: true, installedAt: 1, updatedAt: 1, source: '',
    manifest: { apiVersion: 2, id, name: id, version: '1.0.0', category: 'utility', entry: 'main.js',
      runtime: 'javascript', permissions: [], contributes: { nodeTools: [] } } };
}

describe('public plugin contracts', () => {
  it('omits corrupted protocol metadata instead of reflecting arbitrary installed fields', () => {
    const plugin = installedPlugin('example.protocol');
    plugin.manifest.contributes.modelProtocols = [
      { id: 'responses', name: 'Responses', category: 'text', adapter: 'private-secret' as never },
    ];
    const result = inspectPluginContract({ section: 'plugins' }, [plugin]);
    expect(result.entries[0].contract.modelProtocols).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('private-secret');
  });
  it('publishes bounded native protocol preset contract without arbitrary request codecs', () => {
    const entry = inspectPluginContract({ section: 'manifest', query: 'modelProtocols' }).entries[0];
    expect(entry.contract).toMatchObject({ apiVersion: 2, capability: 'model.protocolPresets', maxItems: 16, category: ['text'] });
    expect(entry.contract.adapters).toContain('openai-responses');
    expect(JSON.stringify(entry.contract)).not.toContain('apiKey');
  });
  it('exposes supported capabilities without claiming granted authority', () => {
    const result = inspectPluginContract({ section: 'host' });
    expect(result.entries[0].contract.capabilities).toEqual(PLUGIN_HOST.capabilities);
    expect(result.entries[0].summary).toContain('不代表');
    expect(result.hostVersion).toBe(PLUGIN_HOST.version);
  });
  it('keeps complete JSON entries under budget and stable pagination', () => {
    const first = inspectPluginContract({ section: 'sdk', limit: 2 });
    const next = inspectPluginContract({ section: 'sdk', limit: 2, offset: first.nextOffset });
    expect(first.hasMore).toBe(true);
    expect(next.entries[0].id).not.toBe(first.entries[0].id);
    expect(new TextEncoder().encode(JSON.stringify(first.entries)).length).toBeLessThanOrEqual(16384);
    expect(inspectPluginContract({ query: 'video.replicaJob.start' }).entries[0].contract.fields).toContain('controls');
  });
  it('reads static sections independently of installed plugins and isolates returned schemas', () => {
    const unread = new Proxy<InstalledPlugin[]>([], { get() { throw new Error('unexpected installed plugin access'); } });
    const query = { section: 'sdk' as const, query: 'network.request' };
    const effect = inspectPluginContract(query, unread).entries.find((entry) => entry.id === 'network.request')!;
    (effect.contract.fields as string[]).push('changed');
    expect(inspectPluginContract(query, unread).entries.find((entry) => entry.id === effect.id)!.contract.fields)
      .not.toContain('changed');
  });
  it('reads only the requested plugin summaries when browsing, and searches their public fields', () => {
    const first = installedPlugin('plugin.first');
    const second = installedPlugin('plugin.second');
    second.manifest.contributes.modelProtocols = [
      { id: 'catalog-sample', name: 'Sample', category: 'text', adapter: 'anthropic-compatible' },
    ];
    const offPage = { ...first, get manifest(): InstalledPlugin['manifest'] { throw new Error('unexpected off-page manifest access'); } };
    const page = inspectPluginContract({ section: 'plugins', offset: 1, limit: 1 }, [offPage, second]);
    expect(page.entries.map((entry) => entry.id)).toEqual([second.id]);
    expect(page.total).toBe(2);
    const found = inspectPluginContract({ section: 'plugins', query: 'ANTHROPIC-COMPATIBLE' }, [first, second]);
    expect(found.entries.map((entry) => entry.id)).toEqual([second.id]);
  });
  it('paginates across the public and installed catalogs up to the final valid cursor', () => {
    const plugins = Array.from({ length: 513 }, (_, index) => installedPlugin(`plugin.${index}`));
    const publicCount = inspectPluginContract().total;
    const publicTail = inspectPluginContract({ offset: publicCount - 1 }).entries[0];
    const mixed = inspectPluginContract({ offset: publicCount - 1, limit: 2 }, plugins);
    expect(mixed.entries.map((entry) => entry.id)).toEqual([publicTail.id, plugins[0].id]);
    expect(mixed.total).toBe(publicCount + 512);
    const penultimate = inspectPluginContract({ offset: mixed.total - 2, limit: 1 }, plugins);
    expect(penultimate.hasMore).toBe(true);
    const last = inspectPluginContract({ offset: penultimate.nextOffset }, plugins);
    expect(last.entries.map((entry) => entry.id)).toEqual([plugins[511].id]);
    expect(last.hasMore).toBe(false);
    expect(last.nextOffset).toBe(PLUGIN_INSPECT_SCHEMA.properties.offset.maximum);
    expect(inspectPluginContract({ offset: last.nextOffset }, plugins).entries).toEqual([]);
    expect(() => inspectPluginContract({ offset: last.nextOffset + 1 }, plugins)).toThrow();
  });
  it('rejects object paths and invalid pagination rather than reflecting internal objects', () => {
    expect(() => inspectPluginContract({ section: 'config.providers' as never })).toThrow();
    expect(() => inspectPluginContract({ limit: 9 })).toThrow();
    expect(inspectPluginContract({ query: 'apiKey' }).entries).toEqual([]);
    expect(inspectPluginContract({ section: 'ui' }).entries[0].contract.uiKit).toContain('未注入');
  });
});
