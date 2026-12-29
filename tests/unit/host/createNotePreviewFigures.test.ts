import React from 'react';
import { createStore, Provider } from 'jotai';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CreateNotePreview } from '../../../react/host/zotero/components/CreateNotePreview';

const figure = {
    view_type: 'figure', figure_id: 'fig-7K2PQ', label: 'Figure 2', caption: 'Fig. 2. Yield by site.',
    library_id: 1, zotero_key: 'ABCD2345', page_number: 4,
    box: { left: 0, top: 0, right: 1, bottom: 1 }, width: 600, height: 400,
};

// React warns about layout effects in a static render, which measure nothing here.
beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

const preview = (props: { figures?: unknown; resultData?: Record<string, unknown> }) => renderToStaticMarkup(React.createElement(
    Provider, { store: createStore() },
    React.createElement(CreateNotePreview, { content: 'Text\n\n<figure id="fig-7K2PQ"/>', ...props }),
));

it('shows the figures a stored proposal carries, without the tool results of the chat', () => {
    expect(preview({ figures: [figure] })).toContain('Yield by site.');
    expect(preview({})).not.toContain('figure');
});

it('says which figures the saved note lacks, and leaves out what only the agent is told', () => {
    const missing = 'Figure 2 could not be saved in the note.';
    const html = preview({ figures: [figure], resultData: { warning: `parent_id was a collection. ${missing}`, missing_figures: [missing] } });
    expect(html.split(missing)).toHaveLength(2);
    expect(html).not.toContain('parent_id');
    expect(preview({ figures: [figure], resultData: { warning: 'parent_id was a collection.' } })).not.toMatch(/role="status"|parent_id/);
});
