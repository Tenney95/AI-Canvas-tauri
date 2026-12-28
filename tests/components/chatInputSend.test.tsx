import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import ChatInput from '../../src/components/chat/ChatInput';

vi.mock('@iconify/react', () => ({
  Icon: ({ className, icon }: { className?: string; icon: string }) => (
    <svg data-icon={icon} className={className}><path /></svg>
  ),
}));

describe('助手输入区发送按钮', () => {
  it.each([
    { active: false, label: '发送消息', icon: 'lucide:arrow-up' },
    { active: true, label: '将消息加入队列', icon: 'mdi:playlist-plus' },
  ])('$label 的图标不夺取鼠标按下事件，失焦重绘时仍可点中按钮', ({ active, label, icon }) => {
    const html = renderToStaticMarkup(<ChatInput
      appearanceMode="light" onAssistantModelChange={vi.fn()} hasActiveTask={active}
      mediaModelOptions={[]} mediaModelAvailability={{}} mediaModels={[]}
      inputValue="测试消息" onInputChange={vi.fn()} onSend={vi.fn()}
    />);
    const button = html.match(/<button\b[^>]*chat-panel-send-btn[^>]*>.*?<\/button>/s)?.[0];
    expect(button).toContain(`aria-label="${label}"`);
    expect(button).toContain(`data-icon="${icon}"`);
    expect(button).toMatch(/<svg\b[^>]*class="[^"]*\bpointer-events-none\b/);
  });
});
