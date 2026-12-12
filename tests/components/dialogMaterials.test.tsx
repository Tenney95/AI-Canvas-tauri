import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ModalOverlay from '../../src/components/shared/ModalOverlay';
import StyleGuideDialogs from '../../src/components/styleGuide/StyleGuideDialogs';

vi.mock('react-dom', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-dom')>(),
  createPortal: (children: ReactNode) => children,
}));

describe('dialog materials', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('previews compact and regular dialogs without separate glass variants', () => {
    vi.stubGlobal('document', { body: {} });
    const html = renderToStaticMarkup(<StyleGuideDialogs />);
    for (const label of ['普通弹窗', '表单弹窗', '小弹窗', '确认弹窗', '长内容弹窗']) {
      expect(html).toContain(`>${label}</button>`);
    }
    expect(html).not.toContain('磨砂');
    expect(html).not.toContain('role="dialog"');
  });

  it.each([
    { className: '', backdropBlur: true },
    { className: 'max-w-xl', backdropBlur: false },
    { className: 'ui-dialog-surface max-w-xl', backdropBlur: true },
  ])('uses the common surface for "$className" with backdrop blur $backdropBlur', ({ className, backdropBlur }) => {
    vi.stubGlobal('document', { body: {} });
    const html = renderToStaticMarkup(
      <ModalOverlay isOpen onClose={vi.fn()} ariaLabel="example" className={className} backdropBlur={backdropBlur}>
        <div>content</div>
      </ModalOverlay>,
    );
    expect(html.includes('appearance-modal-backdrop')).toBe(backdropBlur);
    const panel = html.match(/<div[^>]+role="dialog"[^>]*>/)?.[0];
    expect(panel).toContain('aria-modal="true"');
    expect(panel).toContain('ui-dialog-surface');
    expect(panel).not.toMatch(/ui-dialog-(glass|split)/);
    if (className) expect(panel).toContain('max-w-xl');
  });
});
