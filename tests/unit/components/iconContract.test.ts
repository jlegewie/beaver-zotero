import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as sharedIcons from '@beaver/agent-ui/icons';

/**
 * Callers size, colour and label icons through props, so an icon that drops
 * them renders at its built-in size and colour. Every exported icon is checked,
 * including ones added later.
 */
const icons = Object.entries(sharedIcons).filter(
    // `Icon` wraps another icon and `Spinner` takes only size, class and style.
    ([name]) => /Icon$/.test(name) && name !== 'Icon',
) as [string, React.ComponentType<React.SVGProps<SVGSVGElement>>][];

describe('shared icons', () => {
    afterEach(() => { vi.restoreAllMocks(); });

    it('finds the icon set', () => { expect(icons.length).toBeGreaterThan(80); });

    it.each(icons)('%s forwards props and draws in the text colour', (_name, IconComponent) => {
        const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
        const html = renderToStaticMarkup(React.createElement(IconComponent, { className: 'probe-class', 'aria-label': 'probe-label' }));
        const root = html.slice(0, html.indexOf('>') + 1);
        expect(root).toContain('probe-class');
        expect(root).toContain('probe-label');
        expect(html).toContain('currentColor');
        // React names misspelled SVG attributes (stroke-width, fill-rule) here.
        expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([]);
    });
});
