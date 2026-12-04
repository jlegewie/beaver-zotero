/**
 * `edit_note` anchors that name a list item. The note editor stores a list item
 * holding one paragraph without that paragraph, with its newlines around the
 * text (`<li>\nItem\n</li>`); that is also how `read_note` shows it. A model
 * may instead write the item compactly (`<li>Item</li>`) or with its paragraph
 * (`<li><p>Item</p></li>`). All three name the same item, and an insert next to
 * it lands outside the item, as a sibling, never inside its text.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: { getSession: vi.fn() } } }));
vi.mock('../../../src/utils/zoteroUtils', () => ({
    createCitationHTML: vi.fn(() => ''),
    getZoteroUserIdentifier: vi.fn(() => ({ localUserKey: 'test' })),
}));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { normalizeNoteHtml, simplifyNoteHtml } from '../../../src/utils/noteHtmlSimplifier';
import {
    applyResolvedEdits,
    resolveBatchEdits,
    type BatchEditSpec,
    type ResolveBatchContext,
} from '../../../src/utils/editNoteBatchCore';

function context(html: string): ResolveBatchContext {
    const strippedHtml = normalizeNoteHtml(`<div data-schema-version="9">${html}</div>`);
    const { simplified, metadata } = simplifyNoteHtml(strippedHtml, 1);
    return {
        strippedHtml, simplified, metadata,
        externalRefContext: { externalRefs: {}, externalItemMapping: {} },
        pageLabels: {}, appendPoint: 0, mode: 'validate',
    };
}

const body = (html: string) => html.replace(/^<div data-schema-version="9">|<\/div>$/g, '').replace(/\n/g, '');

/**
 * Validate an edit, execute it with the normalized strings validation returns
 * (as the action does after approval), and save the result in the note schema.
 */
function roundTrip(html: string, oldString: string, newString: string, operation: BatchEditSpec['operation']) {
    const ctx = context(html);
    const validated = resolveBatchEdits(ctx, [{ index: 0, oldString, newString, operation }]);
    if (validated.failures.length) return { failure: validated.failures[0].errorCode };
    const target = validated.resolved[0];
    const executed = resolveBatchEdits({ ...ctx, mode: 'execute' }, [{
        index: 0, operation,
        oldString: target.normalizedOldString!,
        newString: target.normalizedNewString!,
        targetBeforeContext: target.targetBeforeContext,
        targetAfterContext: target.targetAfterContext,
    }]);
    expect(executed.failures).toEqual([]);
    expect(executed.resolved[0].applyOps).toEqual(target.applyOps);
    return {
        strategy: target.strategy,
        html: body(normalizeNoteHtml(applyResolvedEdits(ctx.strippedHtml, executed.resolved).newStrippedHtml)),
    };
}

const LIST = '<h2>Key points</h2><ul><li>Recruitment exceeded the target.</li><li>Costs stayed within budget.</li></ul>';

describe('edit_note insert next to a list item', () => {
    const anchors = [
        ['compact', '<li>Costs stayed within budget.</li>'],
        ['as read_note shows it', '<li>\nCosts stayed within budget.\n</li>'],
        ['with its paragraph', '<li><p>Costs stayed within budget.</p></li>'],
        ['with spaces at its edges', '<li> Costs stayed within budget. </li>'],
    ] as const;

    it.each(anchors)('inserts after a %s anchor, as a new item', (_case, anchor) => {
        const { html } = roundTrip(LIST, anchor, '<li>Data were shared.</li>', 'insert_after');
        expect(html).toBe('<h2>Key points</h2><ul><li>Recruitment exceeded the target.</li>'
            + '<li>Costs stayed within budget.</li><li>Data were shared.</li></ul>');
    });

    it.each(anchors)('inserts before a %s anchor, as a new item', (_case, anchor) => {
        const { html } = roundTrip(LIST, anchor, '<li>Data were shared.</li>', 'insert_before');
        expect(html).toBe('<h2>Key points</h2><ul><li>Recruitment exceeded the target.</li>'
            + '<li>Data were shared.</li><li>Costs stayed within budget.</li></ul>');
    });

    it('matches a short item without the whitespace floors', () => {
        const result = roundTrip('<ul><li>A</li><li>B</li></ul>', '<li>B</li>', '<li>C</li>', 'insert_after');
        expect(result).toEqual({ strategy: 'whitespace_relaxed', html: '<ul><li>A</li><li>B</li><li>C</li></ul>' });
    });

    it.each([
        ['a paragraph', '<p>Data were shared.</p>'],
        ['plain text', 'Data were shared.'],
        ['display math', '<p>$x$</p>'],
        ['a nested list', '<ul><li>Data were shared.</li></ul>'],
    ])('refuses %s inserted beside an item, which the editor would turn into an item', (_case, payload) => {
        for (const anchor of ['<li>Costs stayed within budget.</li>', '<li>\nCosts stayed within budget.\n</li>']) {
            for (const operation of ['insert_after', 'insert_before'] as const) {
                expect(roundTrip(LIST, anchor, payload, operation).failure).toBe('invalid_new_string');
            }
        }
    });

    it.each([
        ['insert_after', '<li>\nCosts stayed within budget.\n</li>\n'],
        ['insert_before', '\n<li>\nCosts stayed within budget.\n</li>'],
    ] as const)('%s refuses a paragraph beside an item anchored with its separator newline', (operation, anchor) => {
        expect(roundTrip(LIST, anchor, '<p>Aside.</p>', operation).failure).toBe('invalid_new_string');
    });

    it.each([
        ['insert_after', 'end of the list (`</ul>` or `</ol>`)'],
        ['insert_before', 'start of the list (`<ul>` or `<ol>`)'],
    ] as const)('%s refusal points the model at the matching end of the list', (operation, hint) => {
        const validated = resolveBatchEdits(context(LIST), [{
            index: 0, oldString: '<li>Costs stayed within budget.</li>', newString: '<p>Aside.</p>', operation,
        }]);
        expect(validated.failures[0].error).toContain(hint);
    });

    it('refuses content between new items', () => {
        expect(roundTrip(LIST, '<li>Costs stayed within budget.</li>', '<li>One.</li><p>Aside.</p><li>Two.</li>', 'insert_after').failure)
            .toBe('invalid_new_string');
    });

    it('refuses an item left open, which the next item would close before the content after it', () => {
        for (const operation of ['insert_after', 'insert_before'] as const) {
            expect(roundTrip(LIST, '<li>Costs stayed within budget.</li>',
                '<li>One.<li>Two.</li><p>Aside.</p><li>Three.</li></li>', operation).failure).toBe('invalid_new_string');
        }
    });

    it('accepts a new item that holds a nested list', () => {
        const { html } = roundTrip(LIST, '<li>Costs stayed within budget.</li>', '<li>Parent<ul><li>Child.</li></ul></li>', 'insert_after');
        expect(html).toContain('<li>Costs stayed within budget.</li><li><p>Parent</p><ul><li>Child.</li></ul></li></ul>');
    });

    it('accepts several new items, and an item written with its paragraph', () => {
        const { html } = roundTrip(LIST, '<li>Costs stayed within budget.</li>',
            '\n<li>Data were shared.</li><li><p>Funding was renewed.</p></li>\n', 'insert_after');
        expect(html).toContain('<li>Costs stayed within budget.</li><li>Data were shared.</li><li>Funding was renewed.</li></ul>');
    });

    it('still inserts a paragraph after the list when the anchor is the list end', () => {
        const { html } = roundTrip(LIST, '<li>Costs stayed within budget.</li></ul>', '<p>After.</p>', 'insert_after');
        expect(html).toContain('<li>Costs stayed within budget.</li></ul><p>After.</p>');
    });

    it('does not repeat an anchor the model copied into new_string', () => {
        const { html } = roundTrip(LIST, '<li>Costs stayed within budget.</li>',
            '<li>Costs stayed within budget.</li><li>Data were shared.</li>', 'insert_after');
        expect(html).toBe('<h2>Key points</h2><ul><li>Recruitment exceeded the target.</li>'
            + '<li>Costs stayed within budget.</li><li>Data were shared.</li></ul>');
    });

    it('matches an item with inline markup', () => {
        const note = '<ul><li><strong>Costs</strong> stayed within budget.</li><li>Other.</li></ul>';
        const { html } = roundTrip(note, '<li><strong>Costs</strong> stayed within budget.</li>', '<li>New.</li>', 'insert_after');
        expect(html).toBe('<ul><li><strong>Costs</strong> stayed within budget.</li><li>New.</li><li>Other.</li></ul>');
    });

    it('keeps the direction of a directed list', () => {
        const note = '<ul dir="rtl"><li>مورد اول</li><li>مورد دوم</li></ul><p dir="rtl">پایان</p>';
        for (const anchor of ['<li>مورد دوم</li>', '<li><p dir="rtl">مورد دوم</p></li>']) {
            const { html } = roundTrip(note, anchor, '<li>مورد سوم</li>', 'insert_after');
            expect(html).toBe('<ul dir="rtl"><li>مورد اول</li><li>مورد دوم</li><li>مورد سوم</li></ul><p dir="rtl">پایان</p>');
        }
    });

    it('matches an anchor that names the directed list with its direction', () => {
        const note = '<ul dir="rtl"><li>مورد اول</li><li>مورد دوم</li></ul>';
        const { html } = roundTrip(note, note, '<p dir="rtl">پایان</p>', 'insert_after');
        expect(html).toBe(`${note}<p dir="rtl">پایان</p>`);
    });

    it('inserts into a nested list after the nested item', () => {
        const note = '<ul><li>Parent<ul><li>Child item.</li></ul></li><li>Sibling.</li></ul>';
        const { html } = roundTrip(note, '<li>Child item.</li>', '<li>Second child.</li>', 'insert_after');
        expect(html).toBe('<ul><li><p>Parent</p><ul><li>Child item.</li><li>Second child.</li></ul></li><li>Sibling.</li></ul>');
    });

    it('does not take an item with a nested list for an anchor naming its text alone', () => {
        const note = '<ul><li>Parent<ul><li>Child item.</li></ul></li></ul>';
        expect(roundTrip(note, '<li>Parent</li>', '<li>New.</li>', 'insert_after').failure).toBe('old_string_not_found');
    });

    it('inserts after a list item of an ordered list followed by a paragraph', () => {
        const note = '<ol><li>First step.</li><li>Second step.</li></ol><p>After the list.</p>';
        const { html } = roundTrip(note, '<li>Second step.</li>', '<li>Third step.</li>', 'insert_after');
        expect(html).toBe('<ol><li>First step.</li><li>Second step.</li><li>Third step.</li></ol><p>After the list.</p>');
    });

    it('refuses an item that occurs twice instead of picking one', () => {
        const note = '<ul><li>Same item.</li></ul><p>Between.</p><ul><li>Same item.</li></ul>';
        expect(roundTrip(note, '<li>Same item.</li>', '<li>New.</li>', 'insert_after').failure).toBeDefined();
    });

    it('does not split an item for an anchor that names only part of it', () => {
        for (const operation of ['insert_after', 'insert_before'] as const) {
            const result = roundTrip('<ul><li>Example item.</li><li>Other.</li></ul>', '<li>Example', '<li>New.</li>', operation);
            expect(result.failure).toBe('old_string_not_found');
        }
    });

    it.each([
        ['insert_after', '<li>\nCosts stayed within budget.\n</li><li>Data were shared.</li>'],
        ['insert_before', '<li>Data were shared.</li><li>\nCosts stayed within budget.\n</li>'],
    ] as const)('%s does not repeat an anchor copied as read_note shows it', (operation, newString) => {
        const { html } = roundTrip(LIST, '<li>Costs stayed within budget.</li>', newString, operation);
        expect(html.match(/Costs stayed within budget\./g)).toHaveLength(1);
        expect(html).toContain('Data were shared.');
    });

    it('does not relax prose spacing in a compact item', () => {
        const note = '<ul><li>根据实际情况&nbsp;Data was corrected.</li><li>Other.</li></ul>';
        expect(roundTrip(note, '<li>根据实际情况Data was corrected.</li>', '<li>New.</li>', 'insert_after').failure)
            .toBe('old_string_not_found');
    });

    it('does not treat a non-breaking space at an item edge as formatting', () => {
        const note = '<ul><li>&nbsp;Indented item.</li></ul>';
        expect(roundTrip(note, '<li>Indented item.</li>', '<li>New.</li>', 'insert_after').failure).toBe('old_string_not_found');
    });
});

describe('edit_note replacing list items written compactly', () => {
    it('replaces several items at once', () => {
        const { html } = roundTrip(LIST,
            '<li>Recruitment exceeded the target.</li><li>Costs stayed within budget.</li>',
            '<li>Recruitment met the target.</li>', 'str_replace');
        expect(html).toBe('<h2>Key points</h2><ul><li>Recruitment met the target.</li></ul>');
    });

    it('replaces a single item as before', () => {
        const { html } = roundTrip(LIST, '<li>Costs stayed within budget.</li>', '<li>Costs ran 5% over.</li>', 'str_replace');
        expect(html).toBe('<h2>Key points</h2><ul><li>Recruitment exceeded the target.</li><li>Costs ran 5% over.</li></ul>');
    });
});
