import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { AnnotationResultRow, type AnnotationRowVariant } from '../../../react/components/agentRuns/toolResultViews/AnnotationResultRow';

vi.mock('../../../react/components/agentRuns/AnnotationTooltip', () => ({
    AnnotationTooltip: ({ children, pageDisplay }: { children: React.ReactNode; pageDisplay: string }) =>
        React.createElement('div', { title: pageDisplay }, children),
    getAnnotationTooltipIcon: vi.fn(),
    getAnnotationTypeLabel: vi.fn(),
}));

function renderRow(variant: AnnotationRowVariant, legacyLabel?: string, printedLabel?: string) {
    return renderToStaticMarkup(React.createElement(AnnotationResultRow, {
        row: {
            kind: 'annotation', library_id: 1, zotero_key: 'ANNOT123', text: 'Excerpt',
            source_display_name: 'Long source name '.repeat(8).trim(),
            ...(legacyLabel ? { page_number: 4, page_label: legacyLabel, printed_page_label: printedLabel }
                : { page_label: 'Appendix'.repeat(15) }),
        },
        variant, isHovered: false, onMouseEnter: vi.fn(), onMouseLeave: vi.fn(),
    }));
}

it.each(['compact', 'with-parent'] as const)('keeps the physical page visible in the %s row', variant => {
    const hint = 'Supporting information supplemental appendix';
    const html = renderRow(variant, hint);
    expect(html).toContain('title="PDF p. 4"');
    const text = html.replace(/<[^>]+>/g, '');
    expect(text).not.toContain(hint);
    expect(text).toMatch(/PDF p\. 4$/);
    expect(renderRow(variant, 'iv').replace(/<[^>]+>/g, '')).toMatch(/PDF p\. 4$/);
    expect(renderRow(variant, hint, '4').replace(/<[^>]+>/g, '')).toMatch(/p\. 4$/);
});

it.each(['compact', 'with-parent'] as const)('bounds a legacy %s badge and keeps the full tooltip', variant => {
    const html = renderRow(variant);
    expect(html).toContain(`title="Page ${'Appendix'.repeat(15)}"`);
    expect(html).toContain('truncate" style="max-width:50%"');
    expect(html).toContain(variant === 'compact' ? 'Excerpt' : 'Long source name');
});
