/**
 * pluginManifest — 回归测试：AI Canvas Plugin Manifest Standard。
 */
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { assertPluginCompatibility, PLUGIN_HOST } from '../../../src/services/plugins/pluginHost';
import {
  createInstalledPlugin,
  parsePluginBundle,
} from '../../../src/services/plugins/pluginManifest';

function manifest(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    apiVersion: 1,
    id: 'com.example.text-tools',
    name: '文本工具',
    version: '1.0.0',
    author: 'Example',
    description: '处理文本节点内容',
    category: 'content',
    keywords: ['文本'],
    entry: 'main.js',
    permissions: ['node.read', 'node.write'],
    contributes: {
      nodeTools: [{
        id: 'uppercase',
        title: '转大写',
        placements: ['node-context-menu', 'node-toolbar'],
        icon: 'lucide:case-upper',
        dialog: {
          title: '转大写',
          submitLabel: '转换',
          fields: [{
            id: 'prefix',
            label: '前缀',
            type: 'text',
            defaultValue: '结果：',
          }],
        },
        nodeTypes: ['ai-text', 'source-text'],
        inputFields: ['output'],
        output: { mode: 'update-current', fields: ['output'] },
      }],
    },
    ...overrides,
  });
}

describe('AI Canvas Plugin Manifest Standard', () => {
  it('accepts permission-free protocol-only packages and requires the API 2 capability', () => {
    const contributes = { nodeTools: [], modelProtocols: [{ id: 'responses', name: 'OpenAI Responses', category: 'text', adapter: 'openai-responses' }] };
    const options = { apiVersion: 2, requiredCapabilities: ['model.protocolPresets'], permissions: [], contributes };
    expect(parsePluginBundle(manifest(options), 'definePlugin({ tools: {} });').contributes.modelProtocols).toEqual(contributes.modelProtocols);
    expect(() => parsePluginBundle(manifest({ ...options, requiredCapabilities: [] }), 'source')).toThrow();
    expect(() => parsePluginBundle(manifest({ ...options, apiVersion: 1 }), 'source')).toThrow();
  });
  it.each([
    [{ id: 'same', name: 'a', category: 'text', adapter: 'openai-responses' }, { id: 'same', name: 'b', category: 'text', adapter: 'openai-responses' }],
    [{ id: 'x', name: 'x', category: 'video', adapter: 'openai-responses' }],
    [{ id: 'x', name: 'x', category: 'text', adapter: 'unknown' }],
    [{ id: 'x', name: 'x', category: 'text', adapter: ['openai-responses'] }],
    [{ id: 'x', name: 'x', category: 'text', adapter: 'openai-responses', path: '/responses' }],
    [{ id: 'x', name: 'a\nb', category: 'text', adapter: 'openai-responses' }],
  ])('rejects invalid or self-authorizing protocol contributions %j', (...modelProtocols) => {
    expect(() => parsePluginBundle(manifest({ apiVersion: 2, requiredCapabilities: ['model.protocolPresets'], contributes: { nodeTools: [], modelProtocols } }), 'source')).toThrow();
  });
  it('requires explicit API 2 capability for bounded dependency declarations', () => {
    const dependency = { dependencies: [{ pluginId: 'example.base', minVersion: '1.0.0' }] };
    expect(() => parsePluginBundle(manifest(dependency), 'source')).toThrow('API 2');
    expect(() => parsePluginBundle(manifest({ ...dependency, apiVersion: 2 }), 'source')).toThrow('plugin.dependencies');
    expect(parsePluginBundle(manifest({ ...dependency, apiVersion: 2, requiredCapabilities: ['plugin.dependencies'] }), 'source').dependencies)
      .toEqual(dependency.dependencies);
  });
  it('requires explicit API 2 prompt reference permission and capability', () => {
    const safe = manifest({ apiVersion: 2, permissions: ['node.read', 'node.write', 'prompt.references.read'], requiredCapabilities: ['prompt.mentions'] });
    expect(parsePluginBundle(safe, 'definePlugin({ tools: {} });').permissions).toContain('prompt.references.read');
    expect(() => parsePluginBundle(manifest({ permissions: ['node.read', 'node.write', 'prompt.references.read'] }), 'definePlugin({ tools: {} });')).toThrow('API 2');
    expect(() => parsePluginBundle(manifest({ apiVersion: 2, permissions: ['node.read', 'node.write', 'prompt.references.read'] }), 'definePlugin({ tools: {} });')).toThrow('prompt.mentions');
  });
  function generationManifest(overrides: Record<string, unknown> = {}) {
    return manifest({ apiVersion: 2, requiredCapabilities: ['video.nodeSetGeneration'],
      permissions: ['node.read', 'node.write', 'models.read', 'models.invoke'],
      contributes: { nodeTools: [{ id: 'replica', title: '视频复刻', placements: ['node-context-menu'],
        nodeTypes: ['source-video'], inputFields: ['label'], output: { mode: 'create-node-set', nodeTypes: ['ai-video'], maxNodes: 6, fields: ['label', 'prompt'], generateVideos: true } }] },
      ...overrides,
    });
  }
  it('requires an explicit bounded API 2 video generation contract', () => {
    expect(parsePluginBundle(generationManifest(), 'definePlugin({ tools: {} });').contributes.nodeTools[0].output.generateVideos).toBe(true);
    for (const overrides of [{ apiVersion: 1, requiredCapabilities: undefined }, { requiredCapabilities: [] },
      { permissions: ['node.read', 'node.write', 'models.read'] }, { permissions: ['node.read', 'node.write'] }]) {
      expect(() => parsePluginBundle(generationManifest(overrides), 'definePlugin({ tools: {} });')).toThrow();
    }
    const raw = JSON.parse(generationManifest());
    raw.contributes.nodeTools[0].output.generateVideos = 'true';
    expect(() => parsePluginBundle(JSON.stringify(raw), 'definePlugin({ tools: {} });')).toThrow('布尔值');
    raw.contributes.nodeTools[0].output.generateVideos = true;
    raw.contributes.nodeTools[0].output.nodeTypes = ['ai-text'];
    expect(() => parsePluginBundle(JSON.stringify(raw), 'definePlugin({ tools: {} });')).toThrow('ai-video');
  });
  function pythonManifest(overrides: Record<string, unknown> = {}, execution: unknown = { timeoutSeconds: 120, mediaWorkspace: true }) {
    return manifest({ apiVersion: 2, runtime: 'python', entry: 'main.py',
      requiredCapabilities: ['python.executionTimeout', 'python.mediaWorkspace'],
      permissions: ['node.read', 'node.write', 'files.connected.read', 'files.output.create'],
      contributes: { nodeTools: [{ id: 'replica', title: '视频复刻', placements: ['node-context-menu'],
        nodeTypes: ['source-video'], inputFields: ['label'], resourceAccess: { self: true },
        pythonExecution: execution, output: { mode: 'create-node-set', nodeTypes: ['source-video'], maxNodes: 3, fields: ['label'] } }] },
      ...overrides,
    });
  }

  it('preserves API 2 Python execution declarations only with their required capabilities', () => {
    const parsed = parsePluginBundle(pythonManifest(), 'define_plugin({"tools": {}})');
    expect(parsed.contributes.nodeTools[0].pythonExecution).toEqual({ timeoutSeconds: 120, mediaWorkspace: true });
    expect(parsePluginBundle(pythonManifest({ requiredCapabilities: ['python.executionTimeout'] }, { timeoutSeconds: 30, mediaWorkspace: false }), 'define_plugin({})')
      .contributes.nodeTools[0].pythonExecution).toEqual({ timeoutSeconds: 30, mediaWorkspace: false });
    expect(() => parsePluginBundle(pythonManifest({ requiredCapabilities: ['python.mediaWorkspace'] }), 'define_plugin({})')).toThrow('python.executionTimeout');
    expect(() => parsePluginBundle(pythonManifest({ requiredCapabilities: ['python.executionTimeout'] }), 'define_plugin({})')).toThrow('python.mediaWorkspace');
  });

  it.each([29, 121, 30.5, '120', null])('rejects invalid Python timeout %s', (timeoutSeconds) => {
    expect(() => parsePluginBundle(pythonManifest({}, { timeoutSeconds }), 'define_plugin({})')).toThrow('timeoutSeconds');
  });

  it.each([
    { apiVersion: 1, requiredCapabilities: undefined }, { runtime: 'javascript', entry: 'main.js' },
    { permissions: ['node.read', 'node.write', 'files.connected.read'] },
    { contributes: { nodeTools: [{ id: 'replica', title: '视频复刻', placements: ['node-context-menu'], nodeTypes: ['source-video'], inputFields: ['label'],
      pythonExecution: { mediaWorkspace: true }, output: { mode: 'update-current', fields: ['label'] } }] } },
  ])('rejects Python execution outside its declared authority %j', (override) => {
    expect(() => parsePluginBundle(pythonManifest(override), 'define_plugin({})')).toThrow(/pythonExecution|媒体工作区/);
  });

  it.each([{ mediaWorkspace: 'true' }, { outputDir: '/tmp/arbitrary' }])('rejects unsafe Python execution fields %j', (execution) => {
    expect(() => parsePluginBundle(pythonManifest({}, execution), 'define_plugin({})')).toThrow('pythonExecution');
  });

  it('requires node-set output for a Python media workspace and rejects the declaration on custom nodes', () => {
    const wrongOutput = JSON.parse(pythonManifest());
    wrongOutput.contributes.nodeTools[0].output = { mode: 'update-current', fields: ['label'] };
    expect(() => parsePluginBundle(JSON.stringify(wrongOutput), 'define_plugin({})')).toThrow('create-node-set');
    const customNode = JSON.parse(pythonManifest());
    customNode.contributes.nodes = [{ id: 'custom', title: '自定义', icon: 'lucide:box', inputs: [], outputs: [], fields: [],
      pythonExecution: { timeoutSeconds: 120 } }];
    expect(() => parsePluginBundle(JSON.stringify(customNode), 'define_plugin({})')).toThrow('仅允许节点工具');
  });

  it('checks API 2 compatibility and preserves the declaration in the revision manifest', () => {
    const declaration = { apiVersion: 2, minHostVersion: PLUGIN_HOST.version,
      requiredCapabilities: ['javascript.async', 'invocation.cancel', 'javascript.async'] };
    const parsed = parsePluginBundle(manifest(declaration), 'definePlugin({});');
    expect(parsed).toMatchObject({ ...declaration, requiredCapabilities: ['invocation.cancel', 'javascript.async'] });
    expect(() => parsePluginBundle(manifest({ ...declaration, apiVersion: 1 }), 'definePlugin({});')).toThrow('兼容声明');
    expect(() => assertPluginCompatibility(parsed, { ...PLUGIN_HOST, capabilities: [] })).toThrow('所需能力');
  });

  it.each([
    { minHostVersion: '999.0.0' }, { minHostVersion: '0.9' }, { minHostVersion: '0.09.23' },
    { minHostVersion: '0.9.23-beta' }, { minHostVersion: null },
    { requiredCapabilities: ['unknown.feature'] }, { requiredCapabilities: ['../escape'] },
    { requiredCapabilities: ['javascript.async', 42] }, { requiredCapabilities: null },
  ])('rejects incompatible or malformed host requirements %j', (declaration) => {
    expect(() => parsePluginBundle(manifest({ apiVersion: 2, ...declaration }), 'definePlugin({});')).toThrow();
  });
  it('binds exact HTTPS origins to an explicit network permission', () => {
    const parsed = parsePluginBundle(manifest({
      permissions: ['node.read', 'node.write', 'network.request', 'settings.read', 'settings.write'],
      network: { allowedOrigins: ['https://api.example.com'] },
    }), 'definePlugin({ tools: {} });');
    expect(parsed.network).toEqual({ allowedOrigins: ['https://api.example.com'] });
    expect(parsePluginBundle(manifest(), 'definePlugin({ tools: {} });')).not.toHaveProperty('network');
  });

  it.each([
    { network: { allowedOrigins: ['https://api.example.com'] } },
    { permissions: ['node.write', 'network.request'] },
    ...['http://api.example.com', 'https://127.0.0.1', 'https://[::1]', 'https://localhost', 'https://api.example.com/', 'https://api.example.com:443', 'https://api.example.com:8443', 'https://*.example.com', 'https://api.example.com/items'].map((origin) => ({
      permissions: ['node.read', 'node.write', 'network.request'],
      network: { allowedOrigins: [origin] },
    })),
  ])('rejects missing or overbroad network declarations %j', (override) => {
    expect(() => parsePluginBundle(manifest(override), 'definePlugin({ tools: {} });')).toThrow(/network/);
  });

  it('keeps the documented minimal plugin installable with the v1 parser', () => {
    const guide = readFileSync(new URL('../../../doc/插件开发规范.md', import.meta.url), 'utf8');
    const example = guide.split('## 3. 最小可运行示例')[1]?.split('## 4.')[0] ?? '';
    const manifestSource = /```json\r?\n([\s\S]*?)```/.exec(example)?.[1] ?? '';
    const toolSource = /```javascript\r?\n([\s\S]*?)```/.exec(example)?.[1] ?? '';

    expect(manifestSource).not.toBe('');
    expect(toolSource).not.toBe('');
    // Compile only: documentation is never executed in the test process.
    expect(() => new Script(toolSource)).not.toThrow();
    const parsed = parsePluginBundle(manifestSource, toolSource);
    expect(parsed.apiVersion).toBe(1);
    expect(parsed.contributes.nodeTools[0]?.id).toBe('uppercase-output');
    expect(parsed.permissions).toEqual(['node.read', 'node.write']);
  });

  it('describes what a plugin does and where its tools appear', () => {
    const parsed = parsePluginBundle(manifest(), 'definePlugin({ tools: {} });');

    expect(parsed.runtime).toBe('javascript');
    expect(parsed.entry).toBe('main.js');
    expect(parsed.category).toBe('content');
    expect(parsed.permissions).toEqual(['node.read', 'node.write']);
    expect(parsed.contributes.nodeTools[0]).toMatchObject({
      id: 'uppercase',
      placements: ['node-context-menu', 'node-toolbar'],
      icon: 'lucide:case-upper',
      dialog: expect.objectContaining({
        title: '转大写',
        fields: [expect.objectContaining({ id: 'prefix', type: 'text' })],
      }),
      nodeTypes: ['ai-text', 'source-text'],
      inputFields: ['output'],
      output: { mode: 'update-current', fields: ['output'] },
    });
  });

  it('accepts a bounded v1 node-set output and preserves its whitelist', () => {
    const parsed = parsePluginBundle(manifest({
      permissions: ['node.read', 'node.write', 'files.connected.read', 'files.output.create'],
      contributes: {
        nodeTools: [{
          id: 'frame-review',
          title: '逐帧拉片',
          placements: ['node-context-menu'],
          nodeTypes: ['ai-video', 'source-video'],
          inputFields: ['label'],
          resourceAccess: { self: true },
          output: {
            mode: 'create-node-set',
            nodeTypes: ['ai-image', 'ai-shotlist'],
            maxNodes: 25,
            fields: ['label', 'imageWidth', 'imageHeight', 'frameAnalysis', 'shotlistRows'],
          },
        }],
      },
    }), 'definePlugin({ tools: {} });');

    expect(parsed.contributes.nodeTools[0].output).toEqual({
      mode: 'create-node-set',
      nodeType: undefined,
      nodeTypes: ['ai-image', 'ai-shotlist'],
      maxNodes: 25,
      fields: ['label', 'imageWidth', 'imageHeight', 'frameAnalysis', 'shotlistRows'],
    });
  });

  it('rejects unbounded or malformed v1 node-set output contracts', () => {
    const baseTool = {
      id: 'frame-review',
      title: '逐帧拉片',
      placements: ['node-context-menu'],
      nodeTypes: ['ai-video'],
      inputFields: ['label'],
      output: {
        mode: 'create-node-set',
        nodeTypes: ['ai-image'],
        maxNodes: 25,
        fields: ['label'],
      },
    };
    const parseTool = (output: Record<string, unknown>) => parsePluginBundle(manifest({
      contributes: { nodeTools: [{ ...baseTool, output }] },
    }), 'definePlugin({ tools: {} });');

    expect(() => parseTool({ ...baseTool.output, nodeTypes: undefined })).toThrow('必须声明 nodeTypes');
    expect(() => parseTool({ ...baseTool.output, maxNodes: 26 })).toThrow('1-25');
    expect(() => parseTool({ ...baseTool.output, nodeType: 'ai-image' })).toThrow('不能声明 nodeType');
    expect(() => parseTool({ mode: 'create-node', nodeTypes: ['ai-image'], fields: ['label'] }))
      .toThrow('只有 create-node-set');
  });

  it('limits custom UI to a node-tool surface in Plugin API v1', () => {
    const toolUiManifest = JSON.parse(manifest()) as {
      permissions: string[];
      ui?: Record<string, unknown>;
      contributes: { nodeTools: Array<{ dialog: { ui?: string } }> };
    };
    toolUiManifest.permissions.push('ui.custom');
    toolUiManifest.ui = {
      entry: 'ui.js',
      integrity: `sha256-${'a'.repeat(64)}`,
      exports: { toolDialog: 'ToolDialog' },
    };
    toolUiManifest.contributes.nodeTools[0].dialog.ui = 'toolDialog';

    const parsed = parsePluginBundle(
      JSON.stringify(toolUiManifest),
      'definePlugin({ tools: {} });',
    );
    expect(parsed.contributes.nodeTools[0].dialog?.ui).toBe('toolDialog');
    expect(parsed.contributes.nodeTools[0].dialog?.presentation).toBeUndefined();

    const unusedUiManifest = structuredClone(toolUiManifest);
    delete unusedUiManifest.contributes.nodeTools[0].dialog.ui;
    expect(() => parsePluginBundle(
      JSON.stringify(unusedUiManifest),
      'definePlugin({ tools: {} });',
    )).toThrow('必须被至少一个节点工具 dialog.ui 引用');

    const nodeUiManifest = JSON.parse(manifest({
      contributes: {
        nodeTools: [],
        nodes: [{
          id: 'custom-panel',
          title: '自定义面板',
          icon: 'lucide:box',
          inputs: [],
          outputs: [],
          fields: [],
          ui: 'toolDialog',
        }],
      },
    }));
    expect(() => parsePluginBundle(
      JSON.stringify(nodeUiManifest),
      'definePlugin({ tools: {} });',
    )).toThrow('自定义 UI 仅用于节点工具 dialog.ui');
  });

  it('validates v1 presentation without silently accepting unsupported windows', () => {
    const value = JSON.parse(manifest());
    value.permissions.push('ui.custom');
    value.ui = { entry: 'ui.js', integrity: `sha256-${'a'.repeat(64)}`, exports: { panel: 'Panel' } };
    const dialog = value.contributes.nodeTools[0].dialog;
    dialog.ui = 'panel';
    const parse = () => parsePluginBundle(JSON.stringify(value), 'definePlugin({ tools: {} });');
    for (const presentation of ['modal', 'window']) {
      dialog.presentation = presentation;
      expect(parse().contributes.nodeTools[0].dialog?.presentation).toBe(presentation);
    }
    for (const presentation of ['popup', '', 1, null, {}, true]) {
      dialog.presentation = presentation;
      expect(parse).toThrow('presentation 只允许');
    }
    dialog.presentation = 'window';
    delete dialog.ui;
    expect(parse).toThrow('必须声明自定义 ui');
  });

  it('normalizes GitHub publishing metadata', () => {
    const parsed = parsePluginBundle(manifest({
      repository: 'https://github.com/example/text-tools.git',
      homepage: 'https://example.com/plugins/text-tools',
      license: 'MIT',
    }), 'definePlugin({ tools: {} });');

    expect(parsed.repository).toBe('https://github.com/example/text-tools');
    expect(parsed.homepage).toBe('https://example.com/plugins/text-tools');
    expect(parsed.license).toBe('MIT');
    expect(() => parsePluginBundle(manifest({
      repository: 'https://example.com/example/text-tools',
    }), 'definePlugin({});')).toThrow('github.com');
  });

  it('requires a safe Iconify icon for node toolbar tools', () => {
    const toolbarTool = {
      id: 'toolbar-action',
      title: '工具栏操作',
      placements: ['node-toolbar'],
      nodeTypes: ['ai-text'],
      inputFields: ['output'],
      output: { mode: 'update-current', fields: ['output'] },
    };

    expect(() => parsePluginBundle(manifest({
      contributes: { nodeTools: [toolbarTool] },
    }), 'definePlugin({});')).toThrow('必须配置 icon');

    expect(() => parsePluginBundle(manifest({
      contributes: { nodeTools: [{ ...toolbarTool, icon: 'https://example.com/icon.svg' }] },
    }), 'definePlugin({});')).toThrow('Iconify');

    expect(() => parsePluginBundle(manifest({
      contributes: { nodeTools: [{ ...toolbarTool, icon: 'lucide:wand-sparkles' }] },
    }), 'definePlugin({});')).toThrow('必须配置 dialog');

    const parsed = parsePluginBundle(manifest({
      contributes: { nodeTools: [{
        ...toolbarTool,
        icon: 'lucide:wand-sparkles',
        dialog: { fields: [] },
      }] },
    }), 'definePlugin({});');
    expect(parsed.contributes.nodeTools[0].icon).toBe('lucide:wand-sparkles');
  });

  it('validates declarative dialog fields and select options', () => {
    expect(() => parsePluginBundle(manifest({
      contributes: {
        nodeTools: [{
          id: 'dialog-action',
          title: '弹窗操作',
          placements: ['node-toolbar'],
          icon: 'lucide:sliders-horizontal',
          dialog: {
            fields: [{
              id: 'mode',
              label: '模式',
              type: 'select',
              options: [{ label: '快速', value: 'fast' }],
              defaultValue: 'missing',
            }],
          },
          nodeTypes: ['ai-text'],
          inputFields: ['output'],
          output: { mode: 'update-current', fields: ['output'] },
        }],
      },
    }), 'definePlugin({});')).toThrow('defaultValue 不在选项中');
  });

  it('accepts JavaScript and trusted Python through the v1 contract with matching entries', () => {
    const parsed = parsePluginBundle(manifest({
      runtime: 'python',
      entry: 'main.py',
    }), 'define_plugin({"tools": {}})');

    expect(parsed.apiVersion).toBe(1);
    expect(parsed.runtime).toBe('python');
    expect(parsed.entry).toBe('main.py');

    expect(() => parsePluginBundle(manifest({
      apiVersion: 0,
      runtime: 'python',
      entry: 'main.py',
    }), 'define_plugin({"tools": {}})')).toThrow('apiVersion: 1');
    expect(() => parsePluginBundle(manifest({
      runtime: 'python',
      entry: 'main.js',
    }), 'define_plugin({"tools": {}})')).toThrow('必须与 runtime 匹配');
  });

  it('rejects unknown plugin API and unsupported contribution placement', () => {
    expect(() => parsePluginBundle(manifest({ apiVersion: 0 }), 'definePlugin({});'))
      .toThrow('apiVersion');
    expect(() => parsePluginBundle(manifest({
      contributes: {
        nodeTools: [{
          id: 'panel',
          title: '面板',
          placements: ['main-window'],
          nodeTypes: ['ai-text'],
          inputFields: ['output'],
          output: { mode: 'update-current', fields: ['output'] },
        }],
      },
    }), 'definePlugin({});')).toThrow('入口位置');
  });

  it('accepts v1 custom nodes with model and connected-resource inputs', () => {
    const parsed = parsePluginBundle(manifest({
      permissions: ['node.read', 'node.write', 'models.read', 'models.invoke', 'files.connected.read'],
      contributes: {
        nodeTools: [],
        nodes: [{
          id: 'story-card',
          title: '故事卡片',
          icon: 'lucide:sparkles',
          inputs: [
            { id: 'context', label: '上下文', type: 'text', multiple: true },
            { id: 'source', label: '资料', type: 'resource', accept: ['text/*'] },
          ],
          outputs: [{ id: 'result', label: '结果', type: 'text' }],
          fields: [
            { id: 'prompt', label: '提示词', type: 'textarea', required: true },
            { id: 'model', label: '模型', type: 'model', modelCategories: ['text'] },
          ],
          resourceAccess: { incoming: true, portIds: ['source'] },
        }],
      },
    }), 'definePlugin({ tools: { "story-card": () => ({ data: { outputs: { result: "ok" } } }) } });');

    expect(parsed.apiVersion).toBe(1);
    expect(parsed.contributes.nodeTools).toEqual([]);
    expect(parsed.contributes.nodes?.[0]).toMatchObject({
      id: 'story-card',
      inputs: [
        { id: 'context', type: 'text', multiple: true },
        { id: 'source', type: 'resource', accept: ['text/*'] },
      ],
      outputs: [{ id: 'result', type: 'text' }],
      fields: [
        expect.objectContaining({ id: 'prompt', type: 'textarea' }),
        expect.objectContaining({ id: 'model', modelCategories: ['text'] }),
      ],
      resourceAccess: { incoming: true, portIds: ['source'] },
    });
  });

  it('requires declared capabilities for custom-node model and resource inputs', () => {
    const contributes = {
      nodeTools: [],
      nodes: [{
        id: 'unsafe-node',
        title: '未授权节点',
        icon: 'lucide:box',
        inputs: [{ id: 'source', label: '文件', type: 'resource' }],
        outputs: [],
        fields: [
          { id: 'model', label: '模型', type: 'model' },
        ],
        resourceAccess: { incoming: true, portIds: ['source'] },
      }],
    };
    expect(() => parsePluginBundle(manifest({
      permissions: ['node.read', 'node.write', 'files.connected.read'],
      contributes,
    }), 'definePlugin({});')).toThrow('models.read');

    expect(() => parsePluginBundle(manifest({
      permissions: ['node.read', 'node.write', 'models.read'],
      contributes,
    }), 'definePlugin({});')).toThrow('files.connected.read');
  });

  it('rejects local path exposure and protected output fields', () => {
    expect(() => parsePluginBundle(manifest({
      contributes: {
        nodeTools: [{
          id: 'read-path',
          title: '读取路径',
          placements: ['node-context-menu'],
          nodeTypes: ['ai-image'],
          inputFields: ['filePath'],
          output: { mode: 'update-current', fields: ['output'] },
        }],
      },
    }), 'definePlugin({});')).toThrow('本地字段');

    expect(() => parsePluginBundle(manifest({
      contributes: {
        nodeTools: [{
          id: 'change-type',
          title: '修改类型',
          placements: ['node-context-menu'],
          nodeTypes: ['ai-text'],
          inputFields: ['output'],
          output: { mode: 'update-current', fields: ['type'] },
        }],
      },
    }), 'definePlugin({});')).toThrow('受保护');
  });

  it('preserves enable state and install time when updating a plugin', () => {
    const parsed = parsePluginBundle(manifest(), 'definePlugin({ tools: {} });');
    const first = createInstalledPlugin(parsed, 'first');
    const updated = createInstalledPlugin(
      { ...parsed, version: '1.1.0' },
      'second',
      { ...first, enabled: false },
    );

    expect(updated.enabled).toBe(false);
    expect(updated.installedAt).toBe(first.installedAt);
    expect(updated.source).toBe('second');
  });

  it('accepts model fields in node tool dialogs and gates them on models.read', () => {
    const modelTool = {
      id: 'summarize',
      title: '模型总结',
      placements: ['node-toolbar'],
      icon: 'lucide:sparkles',
      dialog: {
        fields: [{ id: 'model', label: '模型', type: 'model', modelCategories: ['text'] }],
      },
      nodeTypes: ['ai-text'],
      inputFields: ['output'],
      output: { mode: 'create-node', nodeType: 'ai-markdown', fields: ['output'] },
    };
    const parsed = parsePluginBundle(manifest({
      permissions: ['node.read', 'node.write', 'models.read', 'models.invoke'],
      contributes: { nodeTools: [modelTool] },
    }), 'definePlugin({});');

    expect(parsed.contributes.nodeTools[0].dialog?.fields[0]).toMatchObject({
      id: 'model',
      type: 'model',
      modelCategories: ['text'],
    });

    expect(() => parsePluginBundle(manifest({
      permissions: ['node.read', 'node.write'],
      contributes: { nodeTools: [modelTool] },
    }), 'definePlugin({});')).toThrow('models.read');

    expect(() => parsePluginBundle(manifest({
      apiVersion: 0,
      permissions: ['node.read', 'node.write', 'models.read'],
      contributes: { nodeTools: [modelTool] },
    }), 'definePlugin({});')).toThrow('apiVersion: 1');
  });

  it('rejects model categories on non-model dialog fields and unknown categories', () => {
    const baseTool = {
      id: 'summarize',
      title: '模型总结',
      placements: ['node-toolbar'],
      icon: 'lucide:sparkles',
      nodeTypes: ['ai-text'],
      inputFields: ['output'],
      output: { mode: 'update-current', fields: ['output'] },
    };

    expect(() => parsePluginBundle(manifest({
      permissions: ['node.read', 'node.write', 'models.read'],
      contributes: {
        nodeTools: [{
          ...baseTool,
          dialog: {
            fields: [{
              id: 'mode',
              label: '模式',
              type: 'select',
              options: [{ label: '快速', value: 'fast' }],
              modelCategories: ['text'],
            }],
          },
        }],
      },
    }), 'definePlugin({});')).toThrow('只有 model 字段可以配置 modelCategories');

    expect(() => parsePluginBundle(manifest({
      permissions: ['node.read', 'node.write', 'models.read'],
      contributes: {
        nodeTools: [{
          ...baseTool,
          dialog: { fields: [{ id: 'model', label: '模型', type: 'model', modelCategories: ['embedding'] }] },
        }],
      },
    }), 'definePlugin({});')).toThrow('不支持的模型分类');
  });

  it('accepts v1 resource scopes through opaque resource permissions', () => {
    const parsed = parsePluginBundle(manifest({
      apiVersion: 1,
      permissions: [
        'node.read',
        'node.write',
        'files.connected.read',
        'plugin.resources.read',
      ],
      resources: [{
        id: 'prompt-template',
        path: 'resources/prompt.json',
        integrity: `sha256-${'a'.repeat(64)}`,
        mediaType: 'application/json',
        bytes: 128,
      }],
      contributes: {
        nodeTools: [],
        nodes: [{
          id: 'resource-reader',
          title: '资源读取器',
          icon: 'lucide:file-input',
          inputs: [{
            id: 'media',
            label: '媒体',
            type: 'resource',
            accept: ['image/*', 'audio/wav'],
            maxBytes: 10_000_000,
          }],
          outputs: [{ id: 'result', label: '结果', type: 'text' }],
          fields: [],
          resourceAccess: { self: true, incoming: true, portIds: ['media'] },
        }],
      },
    }), 'definePlugin({ tools: {} });');

    expect(parsed.apiVersion).toBe(1);
    expect(parsed.resources?.[0]).toMatchObject({
      id: 'prompt-template',
      path: 'resources/prompt.json',
      mediaType: 'application/json',
      bytes: 128,
    });
    expect(parsed.contributes.nodes?.[0]).toMatchObject({
      resourceAccess: { self: true, incoming: true, portIds: ['media'] },
      inputs: [{ type: 'resource', accept: ['image/*', 'audio/wav'], maxBytes: 10_000_000 }],
    });
    expect(parsed.permissions).toContain('files.connected.read');
    expect(parsed.permissions).not.toContain('files.read');
  });

  it('supports both JavaScript and trusted Python runtimes in API v1', () => {
    const javascript = parsePluginBundle(manifest({ apiVersion: 1 }), 'definePlugin({ tools: {} });');
    const python = parsePluginBundle(manifest({
      apiVersion: 1,
      runtime: 'python',
      entry: 'main.py',
    }), 'define_plugin({"tools": {}})');

    expect(javascript.runtime).toBe('javascript');
    expect(python.runtime).toBe('python');
    expect(() => parsePluginBundle(manifest({
      apiVersion: 1,
      runtime: 'python',
      entry: 'main.js',
    }), 'define_plugin({"tools": {}})')).toThrow('必须与 runtime 匹配');
  });

  it('fails closed for undeclared, unsupported, or unsafe resource access', () => {
    const tool = {
      id: 'read-resource',
      title: '读取资源',
      placements: ['node-context-menu'],
      nodeTypes: ['ai-image'],
      inputFields: ['output'],
      resourceAccess: { self: true, incoming: true },
      output: { mode: 'update-current', fields: ['output'] },
    };

    expect(() => parsePluginBundle(manifest({
      apiVersion: 1,
      permissions: ['node.read', 'node.write'],
      contributes: { nodeTools: [tool] },
    }), 'definePlugin({});')).toThrow('files.connected.read');

    expect(() => parsePluginBundle(manifest({
      apiVersion: 0,
      permissions: ['node.read', 'node.write', 'files.connected.read'],
      contributes: { nodeTools: [tool] },
    }), 'definePlugin({});')).toThrow('apiVersion: 1');

    expect(() => parsePluginBundle(manifest({
      apiVersion: 1,
      permissions: ['node.write', 'plugin.resources.read'],
      resources: [{
        id: 'escape',
        path: '../secret.txt',
        integrity: 'a'.repeat(64),
        mediaType: 'text/plain',
        bytes: 5,
      }],
      contributes: { nodeTools: [] },
    }), 'definePlugin({});')).toThrow('安全的包内相对路径');
  });

  it('rejects resource port filters that do not reference a declared input', () => {
    expect(() => parsePluginBundle(manifest({
      apiVersion: 1,
      permissions: ['node.read', 'node.write', 'files.connected.read'],
      contributes: {
        nodeTools: [],
        nodes: [{
          id: 'resource-reader',
          title: '资源读取器',
          icon: 'lucide:file-input',
          inputs: [{ id: 'media', label: '媒体', type: 'resource' }],
          outputs: [],
          fields: [],
          resourceAccess: { incoming: true, portIds: ['missing'] },
        }],
      },
    }), 'definePlugin({});')).toThrow('未声明的输入端口');
  });
});
