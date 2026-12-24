import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import TeamExecutionPicker from '../../src/components/shared/agentTeams/TeamExecutionPicker';
import ChatInput from '../../src/components/chat/ChatInput';
import { CODEX_EXTERNAL_CAPABILITIES } from '../../src/services/chat/externalAgents/externalAgentRegistry';
import { createDefaultTeamProfile, normalizeExecutionSelection } from '../../src/services/chat/teams/teamProfileService';

// 服务端渲染没有 document.body。与 agentTeamControls 一致，关闭的团队配置弹窗不进快照。
vi.mock('../../src/components/shared/ModalOverlay', () => ({ default: () => null }));

describe('Codex 助手执行入口', () => {
  it('输入区隐藏 ChatGPT 套餐和用量行，保留密钥计费提示与模型选择', () => {
    const executionFingerprint = 'f'.repeat(64);
    const value = normalizeExecutionSelection({ kind: 'codex', modelId: 'codex-local', executionFingerprint });
    const render = (authMode: 'chatgpt' | 'apiKey') => renderToStaticMarkup(<ChatInput executionSelection={value}
      codexProvider={{ id: 'codex-app-server', name: 'Codex', executionFingerprint, authMode, available: true,
        models: [{ id: 'codex-local', name: 'Codex Local' }], capabilities: CODEX_EXTERNAL_CAPABILITIES }}
      appearanceMode="light" onAssistantModelChange={vi.fn()} hasActiveTask onInterject={vi.fn()}
      mediaModelOptions={[]} mediaModelAvailability={{}} mediaModels={[]}
      inputValue="hello" onInputChange={vi.fn()} onSend={vi.fn()} onAuthorizeLocalFiles={vi.fn()} />);
    const html = render('chatgpt');
    expect(html).not.toContain('使用 ChatGPT 套餐');
    expect(html).not.toContain('管理用量');
    expect(html).not.toContain('role="status"');
    expect(html).toContain('Codex Local');
    expect(html).not.toMatch(/添加图片或文本附件|引用画布节点或媒体模型|调整当前任务|按 API 用量计费/);
    const api = render('apiKey');
    expect(api).toContain('按 API 用量计费');
    expect(api).not.toContain('管理用量');
  });

  it('顶部仅保留智能调度与团队，Codex 由输入区统一切换，工作台不新增执行方式', () => {
    const props = { onChange: vi.fn(), profile: createDefaultTeamProfile(), onProfileChange: vi.fn() };
    const value = normalizeExecutionSelection({ kind: 'codex', modelId: 'model-a', executionFingerprint: 'b'.repeat(64) });
    const html = renderToStaticMarkup(<TeamExecutionPicker {...props} controls="execution" value={value} />);
    expect(html).not.toContain('Codex');
    expect(html.match(/aria-pressed=/g)).toHaveLength(2);
    expect(html).toContain('智能调度');
    expect(html).toContain('团队');
    const workbench = renderToStaticMarkup(<TeamExecutionPicker {...props} value={{ kind: 'single' }} />);
    expect(workbench).not.toContain('Codex');
  });

  it('保留可恢复的会话选择，损坏绑定要求重新选择，不降级或保留多余字段', () => {
    const value = { kind: 'codex', modelId: 'gpt-model', executionFingerprint: 'a'.repeat(64) };
    expect(normalizeExecutionSelection({ ...value, token: 'not-allowed' })).toEqual(value);
    expect(normalizeExecutionSelection({ ...value, executionFingerprint: 'invalid' })).toEqual({
      kind: 'codex', modelId: '', executionFingerprint: '',
    });
  });
});
