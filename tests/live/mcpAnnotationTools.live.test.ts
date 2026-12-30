/** Exercise the actual JSON-RPC endpoint with the MCP server and write tools enabled. */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isZoteroAvailable, skipIfNoZotero } from '../helpers/zoteroAvailability';
import { SMALL_PDF, NON_PDF, NO_TEXT_PDF, IMAGE, TEXT_ATTACHMENT } from '../helpers/fixtures';
import { post } from '../helpers/zoteroHttpClient';
import { setExcludedLibraries, resetExcludedLibraries } from '../helpers/cacheInspector';

let available = false;
let createdIds: string[] = [];
let fixtureIds: string[] = [];
const attachmentId = `${SMALL_PDF.library_id}-${SMALL_PDF.zotero_key}`;
const tag = `mcp-annotation-test-${Date.now()}`;

async function rpc(method: string, params?: any): Promise<any> {
    const response = await post<any>('/beaver/mcp', { jsonrpc: '2.0', id: 1, method, params }, { timeout: 120000 });
    expect(response.error).toBeUndefined();
    return response.result;
}
async function call(name: string, args: any = {}, allowError = false): Promise<any> {
    const result = await rpc('tools/call', { name, arguments: args });
    let data: any;
    try { data = JSON.parse(result.content[0].text); } catch { data = null; }
    for (const annotation of data?.created ?? []) createdIds.push(annotation.annotation_id);
    if (!allowError) expect(result.isError, result.content?.[0]?.text).not.toBe(true);
    return allowError ? { result, data } : data;
}

beforeAll(async () => { available = await isZoteroAvailable(); });
beforeEach(ctx => { skipIfNoZotero(ctx, available); createdIds = []; fixtureIds = []; });
afterEach(async () => {
    try {
        if (createdIds.length) await post('/beaver/delete-items', { item_ids: createdIds });
    } finally {
        if (fixtureIds.length) await post('/beaver/delete-items', { item_ids: fixtureIds });
    }
});

describe('MCP library and annotation tools', () => {
    it('discovers all four tools with correct read/write hints', async () => {
        const { tools } = await rpc('tools/list');
        for (const name of ['list_libraries', 'find_annotations', 'create_highlight_annotations', 'create_note_annotations']) {
            const tool = tools.find((entry: any) => entry.name === name);
            expect(tool, `${name} must be enabled in this Zotero instance`).toBeDefined();
            expect(tool.annotations.readOnlyHint).toBe(!name.startsWith('create_'));
        }
    });

    it('lists usable library identities and permissions', async () => {
        const result = await call('list_libraries');
        expect(result.total_count).toBe(result.libraries.length);
        expect(result.libraries.find((library: any) => library.library_ref === 'u')).toMatchObject({ read_only: false, is_group: false });
        expect(result.libraries.every((library: any) => Number.isInteger(library.item_count))).toBe(true);
    });

    it('finds no annotations for a unique unused tag', async () => {
        const result = await call('find_annotations', { tag });
        expect(result).toMatchObject({ annotations: [], total_count: 0, has_more: false, next_offset: null });
    });

    for (const type of ['highlight', 'note']) {
        it(`creates a ${type} using extracted PDF geometry and finds its persisted content`, async () => {
            const document = await call('read_attachment', { attachment_id: attachmentId, start_page: 1, end_page: 1, include_annotation_locations: true });
            const passage = document.pages[0].passages.find((item: any) => item.text?.trim());
            expect(passage).toBeDefined();
            const item = type === 'highlight'
                ? { text: passage.text, page_locations: passage.page_locations, comment: 'MCP live highlight', color: 'blue' }
                : { note_position: passage.note_position, comment: 'MCP live sticky note', color: 'green' };
            const result = await call(`create_${type}_annotations`, { attachment_id: attachmentId, items: [item], tags: [tag] });
            expect(result).toMatchObject({ total_created: 1, total_failed: 0 });
            expect(result.created[0].annotation_id).toMatch(/^u-/);
            const found = await call('find_annotations', { attachment_id: attachmentId, tag, annotation_type: type });
            expect(found.total_count).toBe(1);
            expect(found.annotations[0]).toMatchObject({ annotation_id: result.created[0].annotation_id, comment: item.comment, annotation_type: type, tags: [tag] });
            if (type === 'highlight') expect(found.annotations[0].text).toBe(passage.text);
            expect(found.annotations[0].page).toBe(1);
        }, 120000);
    }

    it('returns successful writes alongside out-of-range page failures', async () => {
        const position = { page_index: 0, x: 100, y: 100, side: 'right', coord_origin: 't' };
        const { result, data } = await call('create_note_annotations', { attachment_id: attachmentId, tags: [tag], items: [
            { comment: 'Valid page', note_position: position },
            { comment: 'Invalid page', note_position: { ...position, page_index: 999999 } },
        ] }, true);
        expect(result.isError).toBe(true);
        expect(data).toMatchObject({ total_created: 1, total_failed: 1 });
        expect(data.failed[0].index).toBe(1);
        expect((await call('find_annotations', { tag })).total_count).toBe(1);
    }, 120000);

    it('rejects PDF notes without a PDF position instead of silently placing them on page one', async () => {
        const { result } = await call('create_note_annotations', { attachment_id: attachmentId, items: [{ comment: 'Invalid locator', anchor_id: 'p1' }] }, true);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('note_position');
    });
});


describe('MCP excluded-library boundary', () => {
    it('hides excluded libraries and rejects annotation reads and both writes', async () => {
        try {
            expect((await setExcludedLibraries([SMALL_PDF.library_id])).ok).toBe(true);
            const libraries = await call('list_libraries');
            expect(libraries.libraries.some((library: any) => library.library_id === SMALL_PDF.library_id)).toBe(false);
            const search = await call('find_annotations', { library: SMALL_PDF.library_id, tag }, true);
            expect(search.result.isError).toBe(true);
            for (const name of ['create_highlight_annotations', 'create_note_annotations']) {
                const item = name === 'create_highlight_annotations'
                    ? { text: 'Excluded source', page_locations: [{ page_idx: 0, boxes: [{ l: 10, t: 20, r: 80, b: 30, coord_origin: 't' }] }] }
                    : { comment: 'Excluded note', note_position: { page_index: 0, x: 100, y: 100, side: 'right', coord_origin: 't' } };
                const response = await call(name, { attachment_id: attachmentId, items: [item], tags: [tag] }, true);
                expect(response.result.isError).toBe(true);
                expect(response.result.content[0].text).toMatch(/excluded|not searchable/i);
            }
        } finally {
            await resetExcludedLibraries();
        }
        expect((await call('find_annotations', { tag })).total_count).toBe(0);
    });
});


describe('MCP EPUB and snapshot annotations', () => {
    for (const kind of ['epub', 'snapshot'] as const) {
        for (const type of ['highlight', 'note']) {
            it(`creates and reads back a ${kind} ${type} using returned locators`, async () => {
                let attachment_id = `${NON_PDF.library_id}-${NON_PDF.zotero_key}`;
                if (kind === 'snapshot') {
                    const fixture = await post<any>('/beaver/test/create-report', { libraryID: SMALL_PDF.library_id, spec: {
                        title: 'MCP annotation test', sections: [{ heading: 'Passage', blocks: [{ type: 'paragraph', text: 'This temporary local HTML snapshot contains a source passage for verifying that MCP annotations can be created and read back.' }] }],
                    } });
                    expect(fixture.ok, fixture.error).toBe(true);
                    attachment_id = `${fixture.report.libraryID}-${fixture.report.key}`;
                    fixtureIds.push(attachment_id);
                }
                const document = await call('read_attachment', { attachment_id, include_annotation_locations: true, include_sentence_ids: true });
                expect(document.content_kind).toBe(kind);
                const passage = document.passages.find((entry: any) => entry.text.length > 60);
                expect(passage).toBeDefined();
                const { sentence_id, page, page_label, section, ...geometry } = passage;
                expect(sentence_id).toBeTruthy();
                const created = await call(`create_${type}_annotations`, { attachment_id, tags: [tag], items: [{ ...geometry, comment: 'MCP DOM annotation' }] });
                expect(created).toMatchObject({ total_created: 1, total_failed: 0 });
                const found = await call('find_annotations', { attachment_id, tag, annotation_type: type });
                expect(found.total_count).toBe(1);
                expect(found.annotations[0]).toMatchObject({ annotation_id: created.created[0].annotation_id, comment: 'MCP DOM annotation' });
                const byId = await call(`create_${type}_annotations`, { attachment_id, tags: [tag],
                    items: [{ loc: sentence_id, comment: 'MCP sentence annotation' }] });
                expect(byId).toMatchObject({ total_created: 1, total_failed: 0 });
            }, 120000);
        }
    }
});

describe('MCP document and library reads', () => {
    it('uses a ranked range for both annotations and a round-tripped note citation', async () => {
        const attachment_id = SMALL_PDF.zotero_key;
        const doc = await call('read_attachment', { attachment_id, include_sentence_ids: true, max_chars: 1 });
        expect(doc.next_page).toBe(2);
        const sentence = doc.pages[0].passages.find((p: any) => p.sentence_id);
        const search = await call('find_in_attachments', { attachment_ids: [attachment_id, 'ZZZZZZZZ'], query: 'the' });
        expect(search.results[1].error).toBeTruthy();
        const hit = search.results[0].passages.find((p: any) => p.sentence_ids?.length > 1);
        expect(hit).toBeDefined();
        const mixed = await call('create_highlight_annotations', { attachment_id, tags: [tag],
            items: [{ loc: 's9999.1' }, { loc: hit.loc }] }, true);
        expect(mixed.data).toMatchObject({ total_created: 1, total_failed: 1, failed: [{ index: 0 }] });
        const sticky = await call('create_note_annotations', { attachment_id, tags: [tag],
            items: [{ loc: sentence.sentence_id, comment: 'MCP sentence anchor' }] });
        expect(sticky.total_created).toBe(1);
        const found = await call('find_annotations', { attachment_id, tag });
        expect(found.annotations.find((a: any) => a.annotation_type === 'highlight').text).toBe(hit.text);
        const note = await call('create_note', { title: 'MCP range test',
            content: `Evidence <citation id="${doc.attachment_id}" loc="${hit.loc}"/>` });
        fixtureIds.push(note.note_id);
        expect((await call('read_note', { note_id: note.note_id })).content).toContain(`loc="${hit.loc}"`);
    }, 120000);

    it('pages through text, searches an EPUB and renders a scan and an image', async () => {
        const attachment_id = TEXT_ATTACHMENT.zotero_key;
        const text = await call('read_attachment', { attachment_id, max_chars: 1 });
        expect(text.next_line).toBe(2);
        expect((await call('read_attachment', { attachment_id, start_line: 2, end_line: 2 })).end_line).toBe(2);
        const search = await call('find_in_attachments', { attachment_ids: [attachment_id, NON_PDF.zotero_key], query: 'the' });
        expect(search.results[0].passages[0].start_line).toBeGreaterThan(0);
        expect(search.results[1].passages[0].loc).toMatch(/^s/);
        for (const file of [NO_TEXT_PDF, IMAGE]) {
            const result = await rpc('tools/call', { name: 'view_attachment', arguments: { attachment_id: file.zotero_key } });
            expect(result.content[1]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
            expect(result.content[1].data.length).toBeGreaterThan(100);
        }
    }, 120000);

    it('distinguishes a stored table from files across discovery, details and errors', async () => {
        const title = 'MCP table ' + Date.now();
        const created = await post<any>('/beaver/test/table-create', { title, variant: 'extraction', limit: 2 });
        expect(created.ok, created.error).toBe(true);
        const item_id = 'u-' + created.key;
        fixtureIds.push(item_id);
        const table = { item_id, item_type: 'table', is_table: true };
        const conditions = [{ field: 'title', operator: 'contains', value: title }];
        for (const row of [
            (await call('list_items', { item_category: 'table', tag: 'beaver-table', sort_by: 'dateAdded' })).items.find((i: any) => i.item_id === item_id),
            (await call('search_by_conditions', { conditions, item_category: 'all' })).items[0],
            (await call('get_item_details', { item_ids: [item_id] })).items[0],
        ]) {
            expect(row).toMatchObject(table);
            expect(row).not.toHaveProperty('status');
        }
        expect((await call('search_by_conditions', { conditions, item_category: 'attachment' })).total_count).toBe(0);
        const page = await call('read_table', { item_id, limit: 1 });
        expect(page).toMatchObject({ ...table, next_offset: 1 });
        expect(page.rows).toHaveLength(1);
        expect((await call('read_table', { item_id, offset: 1, include_evidence: true })).rows.length).toBeGreaterThan(0);
        for (const name of ['view_attachment', 'read_attachment', 'find_annotations']) {
            const { result } = await call(name, { attachment_id: item_id }, true);
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('read_table');
            expect(result.content[0].text).toContain(item_id);
        }
    }, 120000);

    it('enforces exclusions for each read tool', async () => {
        try {
            await setExcludedLibraries([1]);
            for (const [name, args] of [
                ['search_by_conditions', { library: 'u', conditions: [{ field: 'unfiled', operator: 'true' }] }],
                ['find_duplicates', { library: 'u' }],
                ['view_attachment', { attachment_id: attachmentId }],
                ['find_in_attachments', { attachment_ids: [attachmentId], query: 'test' }],
                ['read_table', { item_id: attachmentId }],
                ['read_note', { note_id: attachmentId }],
            ] as const) {
                const { result } = await call(name, args, true);
                expect(result.isError, name).toBe(true);
                expect(result.content[0].text).toMatch(/excluded|not searchable/i);
            }
            const context = await call('get_context');
            expect(context.libraries ?? []).not.toContain('u');
            expect(JSON.stringify(context)).not.toContain('"u-');
        } finally { await resetExcludedLibraries(); }
    });
});

it('applies the category outside OR and preserves attachment IDs on regular rows', async () => {
    const result = await call('search_by_conditions', {
        conditions: ['missing-title-' + Date.now(), 'second-missing-title-' + Date.now()].map(value => ({ field: 'title', operator: 'is', value })),
        join_mode: 'any', item_category: 'regular',
    });
    expect(result.total_count).toBe(0);
    const records = await call('list_items', { include_attachments: true, limit: 10 });
    expect(records.items.length).toBeGreaterThan(0);
    for (const row of records.items) {
        expect(Array.isArray(row.attachment_ids)).toBe(true);
        for (const id of row.attachment_ids) expect(id).toMatch(/^u-[A-Z0-9]{8}$/);
    }
});

it('retrieves duplicate differences and the recommendation on each page', async () => {
    const first = await call('find_duplicates', { limit: 1 });
    if (!first.groups.length) {
        expect(first.total_count).toBe(0);
        return;
    }
    const group = first.groups[0];
    expect(group.members.map((m: any) => m.item_id)).toContain(group.recommended_master_item_id);
    expect(Array.isArray(group.differing_fields)).toBe(true);
    if (first.has_more) {
        const next = await call('find_duplicates', { limit: 1, offset: first.next_offset, snapshot_id: first.snapshot_id });
        expect(next.groups[0].group_id).not.toBe(group.group_id);
    }
});

it('handles missing dates and distinguishes applied negations from invalid filters', async () => {
    const missing = (field: string) => call('search_by_conditions', { conditions: [{ field, operator: 'is', value: '' }], limit: 1 });
    expect((await missing('date')).total_count).toBe((await missing('year')).total_count);
    const phrase = { field: 'title', operator: 'doesNotContain', value: 'missing phrase ' + Date.now() };
    const page = await call('search_by_conditions', { conditions: [phrase], limit: 1 });
    expect(page.note).toBeTruthy();
    expect(page.items[0]).toMatchObject({ date_modified: expect.any(String), date_added: expect.any(String) });
    const { result } = await call('search_by_conditions', {
        conditions: [phrase, { field: 'unfiled', operator: 'true' }], join_mode: 'any',
    }, true);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('join_mode');
});

it('keeps regular item filters when an itemType condition is present', async () => {
    const conditions = [{ field: 'itemType', operator: 'isNot', value: 'book' }];
    const regular = await call('search_by_conditions', { conditions, limit: 100 });
    const explicit = await call('search_by_conditions', { conditions, item_category: 'regular' });
    expect(regular.total_count).toBe(explicit.total_count);
    expect(regular.items.length).toBeGreaterThan(0);
    for (const row of regular.items) expect(['book', 'attachment', 'table', 'note']).not.toContain(row.item_type);
    const { result } = await call('read_note', { note_id: attachmentId }, true);
    expect(result.content[0].text).toContain('read_attachment');
});
