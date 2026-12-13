import { installMutationInstance } from '../../helpers/mutationInstance';
/**
 * Tests for the full apply-undo-apply-undo roundtrip of edit_note actions.
 *
 * These tests call the REAL executeEditNoteAction and undoEditNoteAction
 * functions with real simplifier/expander logic (not mocked).
 *
 * ProseMirror normalization is simulated between apply and undo by mutating
 * what the mock item's getNote() returns — replicating what happens when
 * a note is open in the editor and PM re-saves after item.saveTx().
 *
 * Tests prefixed with "FAILS:" are expected to fail and document
 * known limitations (e.g., replace_all with PM normalization).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// =============================================================================
// Module Mocks (must be before imports)
// =============================================================================

// The save-stabilization and editor-refresh loops poll with real delays; the
// note HTML here changes synchronously, so the waits only cost wall time.
vi.mock('../../../src/utils/systemTimers', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../src/utils/systemTimers')>()),
    systemDelay: () => Promise.resolve(),
}));

vi.mock('../../../src/utils/zoteroUtils', () => ({
    createCitationHTML: vi.fn(
        (item: any, page?: string) => {
            const citationData = {
                citationItems: [{
                    uris: [`http://zotero.org/users/1/items/${item.key}`],
                    itemData: {
                        id: `http://zotero.org/users/1/items/${item.key}`,
                        type: 'article-journal',
                        author: [{ family: 'Mock', given: 'Author' }],
                        issued: { 'date-parts': [['2024']] },
                    },
                    ...(page ? { locator: page, label: 'page' } : {}),
                }],
                properties: {},
            };
            return `<span class="citation" data-citation="${encodeURIComponent(JSON.stringify(citationData))}"><span class="citation-item">Mock Author, 2024${page ? ', p. ' + page : ''}</span></span>`;
        }
    ),
    getZoteroUserIdentifier: vi.fn(() => ({ userID: undefined, localUserKey: 'test-user' })),
}));

vi.mock('@beaver/agent-core/platform/logger', () => ({
    logger: vi.fn(),
}));

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({
    supabase: { auth: { getSession: vi.fn() } },
}));

vi.mock('../../../react/utils/sourceUtils', () => ({
    clearNoteEditorSelection: vi.fn(),
}));

// Mock the store and agentActionsService used by scheduleUndoDataRefresh
vi.mock('../../../react/store', () => ({
    store: { get: vi.fn(() => null), set: vi.fn(), sub: vi.fn() },
}));

vi.mock('../../../react/atoms/threads', () => ({
    currentThreadIdAtom: Symbol('currentThreadIdAtom'),
}));

vi.mock('../../../react/agents/agentActions', () => ({
    AgentAction: class {},
    updateAgentActionsAtom: Symbol('updateAgentActionsAtom'),
}));

vi.mock('@beaver/agent-core/transport/clients/agentActionsService', () => ({
    agentActionsService: {
        updateAction: vi.fn().mockResolvedValue(undefined),
    },
}));

// =============================================================================
// Imports (real simplifier functions — NOT mocked)
// =============================================================================

import {
    simplifyNoteHtml,
    invalidateSimplificationCache,
    normalizeNoteHtml,
} from '../../../src/utils/noteHtmlSimplifier';
import {
    stripDataCitationItems,
    rebuildDataCitationItems,
} from '../../../src/utils/noteWrapper';
import {
    executeEditNoteAction,
    executeEditNoteOrBatchAction,
    undoEditNoteAction,
    undoEditNoteOrBatchAction,
} from '../../../react/utils/editNoteActions';
import type { AgentAction } from '../../../react/agents/agentActions';
import { store } from '../../../react/store';
import { searchableLibraryIdsAtom } from '../../../react/atoms/profile';
import type { EditNoteResultData } from '@beaver/agent-core/types/agentActions/editNote';

// =============================================================================
// Helpers
// =============================================================================

/** Build a minimal Zotero note wrapper */
function wrap(inner: string, extraAttrs = ''): string {
    return `<div data-schema-version="9"${extraAttrs}>${inner}</div>`;
}

/** Build a raw citation span (without inline itemData, like schema v2+) */
function rawCitation(key: string, libraryID = 1, page = '', label = 'Author, 2024'): string {
    const citationData = {
        citationItems: [{
            uris: [`http://zotero.org/users/${libraryID}/items/${key}`],
            ...(page ? { locator: page } : {}),
        }],
    };
    return `<span class="citation" data-citation="${encodeURIComponent(JSON.stringify(citationData))}"><span class="citation-item">${label}</span></span>`;
}

/**
 * Simulate ProseMirror normalization on a note HTML string.
 *
 * Applies the key transforms documented in zotero-notes.md:
 * - <b> → <strong>, <i> → <em>
 * - <s>/<del>/<strike> → <span style="text-decoration: line-through;">
 * - <a> gets rel="noopener noreferrer nofollow"
 * - \n inserted before/after block elements
 * - Single-<p> in <li> unwrapped
 * - NFC normalization
 */
function simulatePMNormalization(html: string): string {
    let result = html;

    // Tag conversions
    result = result.replace(/<b>([\s\S]*?)<\/b>/g, '<strong>$1</strong>');
    result = result.replace(/<i>([\s\S]*?)<\/i>/g, '<em>$1</em>');
    result = result.replace(/<s>([\s\S]*?)<\/s>/g, '<span style="text-decoration: line-through;">$1</span>');
    result = result.replace(/<del>([\s\S]*?)<\/del>/g, '<span style="text-decoration: line-through;">$1</span>');
    result = result.replace(/<strike>([\s\S]*?)<\/strike>/g, '<span style="text-decoration: line-through;">$1</span>');

    // Inline style normalization: PM converts CSS font-weight/font-style
    // on elements to semantic wrappers (<strong>, <em>)
    // Combined color + bold (both orderings)
    result = result.replace(
        /<p style="color:\s*([^;]+);\s*font-weight:\s*bold;?">([\s\S]*?)<\/p>/g,
        '<p><strong><span style="color: $1;">$2</span></strong></p>');
    result = result.replace(
        /<p style="font-weight:\s*bold;\s*color:\s*([^;"]+);?">([\s\S]*?)<\/p>/g,
        '<p><strong><span style="color: $1;">$2</span></strong></p>');
    // Just bold on paragraph
    result = result.replace(
        /<p style="font-weight:\s*bold;?">([\s\S]*?)<\/p>/g,
        '<p><strong>$1</strong></p>');
    // Just italic on paragraph
    result = result.replace(
        /<p style="font-style:\s*italic;?">([\s\S]*?)<\/p>/g,
        '<p><em>$1</em></p>');

    // Add rel to links that don't have it
    result = result.replace(/<a\s+href="([^"]*)"(?![^>]*rel=)/g,
        '<a href="$1" rel="noopener noreferrer nofollow"');

    // Newline insertion: \n after text blocks (h1-h6, p, pre)
    result = result.replace(/(<\/(?:h[1-6]|p|pre)>)(?!\n)/g, '$1\n');

    // Newline inside + after structural blocks
    result = result.replace(/(<(?:ul|ol|li|blockquote|table|tr|td|th|thead|tbody|tfoot)(?:\s[^>]*)?>)(?!\n)/g, '$1\n');
    result = result.replace(/(<\/(?:ul|ol|li|blockquote|table|tr|td|th|thead|tbody|tfoot)>)(?!\n)/g, '$1\n');

    // Unwrap single-<p> in <li>: <li>\n<p>text</p>\n</li> → <li>\ntext\n</li>
    result = result.replace(/<li>\n?<p>([\s\S]*?)<\/p>\n?<\/li>/g, '<li>\n$1\n</li>');

    // HTML entity decoding: PM decodes numeric entities (&#x27; → ', &#39; → ')
    // and named entities (&apos; → ', &quot; → ") within text content.
    // Only decode inside text (not inside tags or attributes).
    result = result.replace(/>([^<]+)</g, (_, text) => {
        const decoded = text
            .replace(/&#x([0-9a-fA-F]+);/g, (_: string, hex: string) => String.fromCharCode(parseInt(hex, 16)))
            .replace(/&#(\d+);/g, (_: string, dec: string) => String.fromCharCode(parseInt(dec, 10)))
            .replace(/&apos;/g, "'")
            .replace(/&quot;/g, '"');
        return '>' + decoded + '<';
    });

    // NFC normalization
    result = result.normalize('NFC');

    return result;
}

/**
 * Create a mock Zotero note item that tracks setNote/saveTx calls.
 * `currentHtml` is mutated by setNote so getNote returns the latest value.
 */
function createMockNoteItem(initialHtml: string, libraryID = 1, key = 'TESTKEY') {
    let currentHtml = initialHtml;

    const item = {
        id: 42,
        key,
        libraryID,
        isNote: vi.fn(() => true),
        isRegularItem: vi.fn(() => false),
        isAttachment: vi.fn(() => false),
        loadDataType: vi.fn().mockResolvedValue(undefined),
        getNote: vi.fn(() => currentHtml),
        setNote: vi.fn((html: string) => { currentHtml = html; return true; }),
        saveTx: vi.fn().mockResolvedValue(undefined),
        getField: vi.fn(() => ''),
        // Allow tests to directly set what getNote returns (simulating PM re-save)
        _setHtml: (html: string) => { currentHtml = html; },
        _getHtml: () => currentHtml,
    };

    return item;
}

/**
 * Build an AgentAction object for executeEditNoteAction / undoEditNoteAction.
 */
function makeAction(
    libraryId: number,
    zoteroKey: string,
    oldString: string,
    newString: string,
    operation: 'str_replace' | 'str_replace_all' | 'append' | 'rewrite' | 'insert_after' | 'insert_before' = 'str_replace',
    resultData?: EditNoteResultData,
): AgentAction {
    return {
        id: 'test-action-' + Math.random().toString(36).slice(2),
        tool_call_id: 'tc-1',
        run_id: 'run-1',
        action_type: 'edit_note',
        status: resultData ? 'applied' : 'pending',
        proposed_data: {
            library_id: libraryId,
            zotero_key: zoteroKey,
            old_string: oldString,
            new_string: newString,
            operation,
        },
        result_data: resultData,
        created_at: new Date().toISOString(),
    } as AgentAction;
}

// =============================================================================
// Setup
// =============================================================================

beforeEach(() => {
    vi.clearAllMocks();

    (globalThis as any).Zotero = {
        ...(globalThis as any).Zotero,
        Items: {
            getByLibraryAndKey: vi.fn((libId: number, key: string) => ({
                id: `${libId}-${key}`,
                key,
                libraryID: libId,
                getField: vi.fn(() => 'Mock Title'),
                isAttachment: vi.fn(() => false),
                isRegularItem: vi.fn(() => true),
                getAttachments: vi.fn(() => []),
            })),
            getByLibraryAndKeyAsync: vi.fn(),
        },
        URI: {
            getURIItem: vi.fn(),
            getURIItemLibraryKey: vi.fn((uri: string) => {
                const m = uri.match(/\/items\/([A-Z0-9]+)$/i);
                return m ? { libraryID: 1, key: m[1] } : false;
            }),
        },
        Utilities: {
            Item: {
                itemToCSLJSON: vi.fn((item: any) => ({
                    id: item.key,
                    type: 'article-journal',
                    author: [{ family: 'Author', given: 'Test' }],
                    issued: { 'date-parts': [['2024']] },
                })),
            },
        },
        EditorInstanceUtilities: {
            formatCitation: vi.fn((citation: any) => {
                return '(' + citation.citationItems.map((ci: any) => {
                    const author = ci.itemData?.author?.[0]?.family || '';
                    const year = ci.itemData?.issued?.['date-parts']?.[0]?.[0] || '';
                    const page = ci.locator ? `, p. ${ci.locator}` : '';
                    return `<span class="citation-item">${author}${year ? ', ' + year : ''}${page}</span>`;
                }).join('; ') + ')';
            }),
        },
        Notes: {
            _editorInstances: [],
        },
        Beaver: {
            documentCache: null,
        },
    };

    invalidateSimplificationCache('1-TESTKEY');

    installMutationInstance();
});

// =============================================================================
// Fixtures
// =============================================================================

/**
 * Fixtures use PM-canonical HTML (with \n between blocks, <li> unwrapped, etc.)
 * because in production getLatestNoteHtml reads from the editor which returns
 * PM-normalized HTML. Context anchors captured at apply time are from this
 * PM-normalized HTML, and PM normalization is idempotent, so they survive re-saves.
 */
const PLAIN_NOTE = wrap(
    '<h1>Test Note</h1>\n'
    + '<p>First paragraph with some text.</p>\n'
    + '<p>Second paragraph with more text.</p>\n'
    + '<p>Third paragraph to provide context.</p>\n'
);

const NOTE_WITH_CITATION = wrap(
    '<p>According to the study '
    + rawCitation('CITE1', 1, '42', 'Smith, 2024, p. 42')
    + ', the results are significant.</p>\n'
    + '<p>Further analysis reveals important patterns.</p>\n'
);

const NOTE_MULTI_CITE = wrap(
    '<p>Introduction text ' + rawCitation('SAMEK', 1, '1', 'Doe, 2023, p. 1') + '.</p>\n'
    + '<p>Methodology section ' + rawCitation('SAMEK', 1, '5', 'Doe, 2023, p. 5') + '.</p>\n'
    + '<p>Results discussion ' + rawCitation('SAMEK', 1, '10', 'Doe, 2023, p. 10') + '.</p>\n'
);

const NOTE_WITH_LIST = wrap(
    '<h1>Notes</h1>\n'
    + '<ul>\n<li>\nFirst item\n</li>\n<li>\nSecond item\n</li>\n<li>\nThird item\n</li>\n</ul>\n'
    + '<p>After the list.</p>\n'
);


// =============================================================================
// Test Harness
// =============================================================================

/**
 * Execute an edit via the real executeEditNoteAction, optionally with
 * a mock editor that simulates ProseMirror normalization.
 *
 * When `applyPMNormalization` is true, sets up a mock editor whose
 * getDataSync returns PM-normalized HTML. This causes the inline
 * waitForPMNormalization (inside executeEditNoteAction) to detect
 * the change and update undo_new_html before the result is returned —
 * exactly like the production path.
 */
async function applyEdit(opts: {
    noteHtml: string;
    oldString: string;
    newString: string;
    operation?: 'str_replace' | 'str_replace_all' | 'append' | 'rewrite' | 'insert_after' | 'insert_before';
    applyPMNormalization?: boolean;
}): Promise<{
    item: ReturnType<typeof createMockNoteItem>;
    result: EditNoteResultData;
    action: AgentAction;
    currentStripped: string;
}> {
    const item = createMockNoteItem(opts.noteHtml);
    const action = makeAction(1, 'TESTKEY', opts.oldString, opts.newString, opts.operation);

    // Set up mock editor BEFORE execute so waitForPMNormalization
    // can read PM-normalized HTML via getLatestNoteHtml during polling
    if (opts.applyPMNormalization) {
        setupPMNormalizingEditor(item);
    }

    resolveNoteAsync(item);

    const result = await executeEditNoteAction(action);

    // After execute, update the item to reflect what PM would have saved
    // (for subsequent reads by undoEditNoteAction)
    if (opts.applyPMNormalization) {
        item._setHtml(simulatePMNormalization(item._getHtml()));
    }

    action.status = 'applied';
    action.result_data = result;

    invalidateSimplificationCache('1-TESTKEY');

    return {
        item,
        result,
        action,
        currentStripped: stripDataCitationItems(item._getHtml()),
    };
}

/**
 * Resolve the note by its key; other keys (cited items) fall through to the
 * synchronous lookup mock, as in Zotero where both lookups see the same items.
 */
function resolveNoteAsync(item: ReturnType<typeof createMockNoteItem>): void {
    (Zotero.Items.getByLibraryAndKeyAsync as any).mockImplementation(async (libraryID: number, key: string) =>
        (key === item.key ? item : Zotero.Items.getByLibraryAndKey(libraryID, key)));
}

/**
 * The note an apply-then-undo restores: applies write the note as the editor
 * serializes it (`normalizeNoteHtml`), so undo returns the normalized original.
 */
function normalizedStripped(noteHtml: string): string {
    return stripDataCitationItems(normalizeNoteHtml(noteHtml));
}

/**
 * Undo an edit via the real undoEditNoteAction.
 */
async function undoEdit(
    item: ReturnType<typeof createMockNoteItem>,
    action: AgentAction,
    applyPMNormalization = false,
): Promise<string> {
    // Wire mock so undoEditNoteAction can find the item
    resolveNoteAsync(item);

    await undoEditNoteAction(action);

    if (applyPMNormalization) {
        const savedHtml = item._getHtml();
        item._setHtml(simulatePMNormalization(savedHtml));
    }

    invalidateSimplificationCache('1-TESTKEY');
    return stripDataCitationItems(item._getHtml());
}


/**
 * Set up a mock editor instance that simulates ProseMirror normalization.
 *
 * getLatestNoteHtml reads from the editor via getDataSync(). This mock
 * returns PM-normalized HTML so that waitForPMNormalization (which
 * runs inline inside executeEditNoteAction) detects the change and updates
 * undo_new_html before the result is returned.
 *
 * The mock reads item.getNote() (the pre-PM HTML saved by setNote) and
 * applies simulatePMNormalization on the fly — matching what the real
 * ProseMirror editor does after receiving the Notifier event.
 */
function setupPMNormalizingEditor(item: ReturnType<typeof createMockNoteItem>): void {
    (Zotero as any).Notes._editorInstances = [{
        _item: { id: item.id },
        _iframeWindow: {
            frameElement: { isConnected: true },
            wrappedJSObject: {
                getDataSync: () => ({
                    html: simulatePMNormalization(item.getNote()),
                }),
            },
        },
    }];
}


// =============================================================================
// Section 1: Apply-Undo Roundtrip WITHOUT PM Normalization
// =============================================================================

describe('apply-undo roundtrip (no PM normalization)', () => {
    it('simple text replacement: undo restores original', async () => {
        const { item, action } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: 'First paragraph with some text',
            newString: 'First paragraph with modified text',
        });
        expect(item._getHtml()).toContain('modified text');

        const restored = await undoEdit(item, action);
        expect(restored).toBe(stripDataCitationItems(PLAIN_NOTE));
    });

    it('deletion: undo re-inserts deleted text', async () => {
        const { item, action } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: '<p>Second paragraph with more text.</p>',
            newString: '',
        });
        expect(item._getHtml()).not.toContain('Second paragraph');

        const restored = await undoEdit(item, action);
        expect(restored).toBe(stripDataCitationItems(PLAIN_NOTE));
    });

    it('text replacement near citation: undo restores original', async () => {
        const { item, action } = await applyEdit({
            noteHtml: NOTE_WITH_CITATION,
            oldString: 'the results are significant',
            newString: 'the findings are notable',
        });

        const restored = await undoEdit(item, action);
        expect(restored).toBe(normalizedStripped(NOTE_WITH_CITATION));
    });

    it('append at end of note via last paragraph anchor: undo restores original', async () => {
        // The correct pattern: agent anchors on the last content element
        // instead of the wrapper </div> (which is stripped from simplified output).
        const { item, action } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: '<p>Third paragraph to provide context.</p>',
            newString: '<p>Third paragraph to provide context.</p>\n<p>Appended at the end.</p>',
        });
        expect(item._getHtml()).toContain('Appended at the end');

        const restored = await undoEdit(item, action);
        expect(restored).toBe(stripDataCitationItems(PLAIN_NOTE));
    });

    it('append at end of note via </div> replacement: undo restores original (legacy)', async () => {
        // Legacy scenario: if agent somehow sends </div> as old_string,
        // execution still works since executeEditNoteAction operates on full HTML.
        const { item, action } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: '</div>',
            newString: '<p>This is a test addition at the end of the note.</p></div>',
        });
        expect(item._getHtml()).toContain('test addition at the end');

        const restored = await undoEdit(item, action);
        expect(restored).toBe(stripDataCitationItems(PLAIN_NOTE));
    });

    it('replace_all: undo restores all occurrences', async () => {
        const note = wrap(
            '<p>The word test appears here.</p>'
            + '<p>Another test in this paragraph.</p>'
            + '<p>Final test paragraph.</p>'
        );
        const { item, action } = await applyEdit({
            noteHtml: note,
            oldString: 'test',
            newString: 'exam',
            operation: 'str_replace_all',
        });
        expect(item._getHtml()).not.toContain('test');

        const restored = await undoEdit(item, action);
        expect(restored).toBe(normalizedStripped(note));
    });
});


// =============================================================================
// Section 2: Apply-Undo with PM Normalization + Inline Undo Data Refresh
//
// These test the production code path: executeEditNoteAction runs
// waitForPMNormalization inline, which polls getLatestNoteHtml
// (reading from a mock editor that returns PM-normalized HTML),
// detects the change, and updates undo_new_html before returning.
// Then undoEditNoteAction succeeds with the corrected data.
// =============================================================================

describe('apply-undo with PM normalization + inline refresh', () => {
    it('bold tag: undo_new_html updated to <strong>, undo restores original', async () => {
        const { item, action, result } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: 'First paragraph with some text',
            newString: 'First paragraph with <b>bold</b> text',
            applyPMNormalization: true,
        });

        expect(result.undo_new_html).toContain('<strong>bold</strong>');
        expect(result.undo_new_html).not.toContain('<b>');

        await undoEdit(item, action);
        expect(stripDataCitationItems(item._getHtml())).toContain('First paragraph with some text');
        expect(stripDataCitationItems(item._getHtml())).not.toContain('bold</');
    });

    it('italic tag: undo_new_html updated after PM <i> → <em>', async () => {
        const { item, action, result } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: 'Second paragraph with more text',
            newString: 'Second paragraph with <i>emphasized</i> text',
            applyPMNormalization: true,
        });

        expect(result.undo_new_html).toContain('<em>');
        await undoEdit(item, action);
        expect(stripDataCitationItems(item._getHtml())).toContain('Second paragraph with more text');
    });

    it('strikethrough: undo_new_html updated after PM <s> → span', async () => {
        const { item, action, result } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: 'some text',
            newString: '<s>struck</s> text',
            applyPMNormalization: true,
        });

        expect(result.undo_new_html).toContain('text-decoration: line-through');
        await undoEdit(item, action);
        expect(stripDataCitationItems(item._getHtml())).toContain('some text');
    });

    it('link: undo_new_html updated after PM adds rel attribute', async () => {
        const { item, action, result } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: 'some text',
            newString: '<a href="http://example.com">a link</a>',
            applyPMNormalization: true,
        });

        expect(result.undo_new_html).toContain('rel=');
        await undoEdit(item, action);
        expect(stripDataCitationItems(item._getHtml())).toContain('some text');
    });

    it('multi-block insertion: undo_new_html updated after PM adds newlines', async () => {
        const { item, action } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: '<p>Second paragraph with more text.</p>\n',
            newString: '<p>Replaced paragraph.</p><p>Additional paragraph.</p>',
            applyPMNormalization: true,
        });

        await undoEdit(item, action);
        const restored = stripDataCitationItems(item._getHtml());
        expect(restored).toContain('Second paragraph with more text');
        expect(restored).not.toContain('Replaced paragraph');
    });

    it('list item: undo_new_html updated after PM normalizes bold in <li>', async () => {
        const { item, action, result } = await applyEdit({
            noteHtml: NOTE_WITH_LIST,
            oldString: 'Third item',
            newString: 'Third item and <b>extra bold</b> content',
            applyPMNormalization: true,
        });

        expect(result.undo_new_html).toContain('<strong>');
        await undoEdit(item, action);
        expect(stripDataCitationItems(item._getHtml())).toContain('Third item');
        expect(stripDataCitationItems(item._getHtml())).not.toContain('extra bold');
    });

    it('full apply-undo-apply-undo cycle with PM normalization', async () => {
        // First apply
        const { item, action: action1 } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: 'First paragraph with some text',
            newString: 'First paragraph with <b>bold</b> text',
            applyPMNormalization: true,
        });

        // Undo
        await undoEdit(item, action1);
        expect(stripDataCitationItems(item._getHtml())).toContain('First paragraph with some text');

        // Re-apply on the same item
        setupPMNormalizingEditor(item);
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);
        const action2 = makeAction(1, 'TESTKEY',
            'First paragraph with some text',
            'First paragraph with <b>bold</b> text'
        );
        const result2 = await executeEditNoteAction(action2);
        item._setHtml(simulatePMNormalization(item._getHtml()));
        action2.status = 'applied';
        action2.result_data = result2;
        invalidateSimplificationCache('1-TESTKEY');

        // Re-undo
        await undoEdit(item, action2);
        expect(stripDataCitationItems(item._getHtml())).toContain('First paragraph with some text');
    });

    it('no-op refresh when PM does not change HTML (plain text edit)', async () => {
        const { result } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: 'some text',
            newString: 'changed text',
            applyPMNormalization: true,
        });

        // Plain text → PM normalization is a no-op → undo_new_html unchanged
        expect(result.undo_new_html).toBe('changed text');
    });
});


// =============================================================================
// Section 3: Apply-Undo Roundtrip WITH PM Normalization (via applyEdit)
//
// These also exercise the inline refresh but use applyEdit directly
// (same production path as Section 2, different edit scenarios).
// =============================================================================

describe('apply-undo roundtrip (with PM normalization)', () => {
    it('simple text change — PM adds newlines between blocks', async () => {
        const { item, action } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: '<p>First paragraph with some text.</p>',
            newString: '<p>First paragraph with some text.</p><p>Inserted paragraph.</p>',
            applyPMNormalization: true,
        });
        expect(item._getHtml()).toContain('Inserted paragraph');

        const restored = await undoEdit(item, action);
        expect(restored).toContain('First paragraph with some text.');
        expect(restored).not.toContain('Inserted paragraph');
    });

    it('bold tag converted — PM converts <b> to <strong>', async () => {
        const { item, action } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: 'First paragraph with some text',
            newString: 'First paragraph with <b>bold</b> text',
            applyPMNormalization: true,
        });
        expect(item._getHtml()).toContain('<strong>bold</strong>');

        const restored = await undoEdit(item, action);
        expect(restored).toContain('First paragraph with some text');
        expect(restored).not.toContain('bold</');
    });

    it('italic tag converted — PM converts <i> to <em>', async () => {
        const { item, action } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: 'Second paragraph with more text',
            newString: 'Second paragraph with <i>emphasized</i> text',
            applyPMNormalization: true,
        });
        expect(item._getHtml()).toContain('<em>emphasized</em>');

        const restored = await undoEdit(item, action);
        expect(restored).toContain('Second paragraph with more text');
    });

    it('strikethrough tag converted — PM converts <s> to span', async () => {
        const { item, action } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: 'some text',
            newString: '<s>struck</s> text',
            applyPMNormalization: true,
        });
        expect(item._getHtml()).toContain('text-decoration: line-through');

        const restored = await undoEdit(item, action);
        expect(restored).toContain('some text');
    });

    it('link gets rel attribute — PM adds rel to <a>', async () => {
        const { item, action } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: 'some text',
            newString: '<a href="http://example.com">a link</a>',
            applyPMNormalization: true,
        });
        expect(item._getHtml()).toContain('rel="noopener noreferrer nofollow"');

        const restored = await undoEdit(item, action);
        expect(restored).toContain('some text');
    });

    it('list item unwrapping — PM unwraps single-<p> in <li>', async () => {
        const { item, action } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: '<p>Second paragraph with more text.</p>',
            newString: '<ul><li><p>New list item</p></li></ul>',
            applyPMNormalization: true,
        });
        // PM unwraps <li><p>text</p></li>
        expect(item._getHtml()).not.toContain('<li><p>');

        const restored = await undoEdit(item, action);
        expect(restored).toContain('Second paragraph with more text');
    });

    it('append at end via last paragraph anchor — PM normalization', async () => {
        // Correct pattern: agent anchors on last content element.
        // The wrapper </div> becomes part of undo_after_context, not undo_new_html.
        const { item, action } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: '<p>Third paragraph to provide context.</p>',
            newString: '<p>Third paragraph to provide context.</p>\n<p>Appended text.</p>',
            applyPMNormalization: true,
        });
        expect(item._getHtml()).toContain('Appended text');

        const restored = await undoEdit(item, action, true);
        expect(restored).toContain('Third paragraph to provide context');
        expect(restored).not.toContain('Appended text');
    });

    it('append at end via last paragraph anchor — stale undo (PM missed)', async () => {
        // Content-based anchor + editor not active (waitForPMNormalization is no-op).
        // The undo_after_context contains </div> as a stable anchor.
        const { item, action, result } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: '<p>Third paragraph to provide context.</p>',
            newString: '<p>Third paragraph to provide context.</p>\n<p>Stale test.</p>',
            applyPMNormalization: true,
        });
        expect(item._getHtml()).toContain('Stale test');

        // Revert undo_new_html to pre-PM version (simulating editor not active)
        result.undo_new_html = '<p>Third paragraph to provide context.</p>\n<p>Stale test.</p>';
        action.result_data = result;

        const restored = await undoEdit(item, action, true);
        expect(restored).toContain('Third paragraph to provide context');
        expect(restored).not.toContain('Stale test');
    });

    it('append at end of note via </div> — PM adds newline before closing tag (legacy)', async () => {
        const { item, action, result } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: '</div>',
            newString: '<p>This is a test addition at the end of the note.</p></div>',
            applyPMNormalization: true,
        });
        expect(item._getHtml()).toContain('test addition at the end');

        // PM inserts \n after </p>, so undo_new_html should be updated
        expect(result.undo_new_html).toContain('</p>\n</div>');

        const restored = await undoEdit(item, action, true);
        expect(restored).toContain('Third paragraph to provide context');
        expect(restored).not.toContain('test addition at the end');
    });

    it('append at end of note via </div> — stale undo_new_html (PM missed, legacy)', async () => {
        // Simulate the case where waitForPMNormalization did NOT update
        // undo_new_html (PM was too slow). The undo should still succeed
        // via fuzzy matching with whitespace-normalized comparison.
        const { item, action, result } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: '</div>',
            newString: '<p>Test end append.</p></div>',
            applyPMNormalization: true,
        });
        expect(item._getHtml()).toContain('Test end append');

        // Deliberately revert undo_new_html to the pre-PM version
        // (simulating what happens when waitForPMNormalization times out)
        result.undo_new_html = '<p>Test end append.</p></div>';
        action.result_data = result;

        const restored = await undoEdit(item, action, true);
        expect(restored).toContain('Third paragraph to provide context');
        expect(restored).not.toContain('Test end append');
    });
});


// =============================================================================
// Section 3: Full Apply-Undo-Apply-Undo Cycle
// =============================================================================

describe('full apply-undo-apply-undo cycle (no PM normalization)', () => {
    it('simple text edit survives full cycle', async () => {
        const original = PLAIN_NOTE;
        const oldStr = 'First paragraph with some text';
        const newStr = 'First paragraph with changed text';

        // Apply
        const { item, action: action1 } = await applyEdit({
            noteHtml: original, oldString: oldStr, newString: newStr,
        });
        expect(item._getHtml()).toContain('changed text');

        // Undo
        await undoEdit(item, action1);
        expect(stripDataCitationItems(item._getHtml())).toBe(stripDataCitationItems(original));

        // Re-apply
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);
        const action2 = makeAction(1, 'TESTKEY', oldStr, newStr);
        const result2 = await executeEditNoteAction(action2);
        action2.status = 'applied';
        action2.result_data = result2;
        invalidateSimplificationCache('1-TESTKEY');
        expect(item._getHtml()).toContain('changed text');

        // Re-undo
        await undoEdit(item, action2);
        expect(stripDataCitationItems(item._getHtml())).toBe(stripDataCitationItems(original));
    });

    it('deletion survives full cycle', async () => {
        const original = PLAIN_NOTE;
        const oldStr = '<p>Second paragraph with more text.</p>';
        const newStr = '';

        // Apply
        const { item, action: action1 } = await applyEdit({
            noteHtml: original, oldString: oldStr, newString: newStr,
        });
        expect(item._getHtml()).not.toContain('Second paragraph');

        // Undo
        await undoEdit(item, action1);
        expect(stripDataCitationItems(item._getHtml())).toBe(stripDataCitationItems(original));

        // Re-apply
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);
        const action2 = makeAction(1, 'TESTKEY', oldStr, newStr);
        const result2 = await executeEditNoteAction(action2);
        action2.status = 'applied';
        action2.result_data = result2;
        invalidateSimplificationCache('1-TESTKEY');

        // Re-undo
        await undoEdit(item, action2);
        expect(stripDataCitationItems(item._getHtml())).toBe(stripDataCitationItems(original));
    });
});

describe('full apply-undo-apply-undo cycle (with PM normalization)', () => {
    it('text edit with PM normalization between each step', async () => {
        const original = PLAIN_NOTE;
        const oldStr = 'First paragraph with some text';
        const newStr = 'First paragraph with <b>bold</b> text';

        // Apply + PM normalize
        const { item, action: action1 } = await applyEdit({
            noteHtml: original, oldString: oldStr, newString: newStr,
            applyPMNormalization: true,
        });

        // Undo + PM normalize
        const restored = await undoEdit(item, action1, true);
        expect(restored).toContain('First paragraph with some text');

        // Re-apply + PM normalize
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);
        const action2 = makeAction(1, 'TESTKEY', oldStr, newStr);
        const result2 = await executeEditNoteAction(action2);
        item._setHtml(simulatePMNormalization(item._getHtml()));
        action2.status = 'applied';
        action2.result_data = result2;
        invalidateSimplificationCache('1-TESTKEY');

        // Re-undo
        const restored2 = await undoEdit(item, action2, true);
        expect(restored2).toContain('First paragraph with some text');
    });

    it('multi-block insertion with PM normalization', async () => {
        const { item, action } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: '<p>Second paragraph with more text.</p>',
            newString: '<p>Replaced paragraph.</p><p>Additional paragraph.</p>',
            applyPMNormalization: true,
        });
        expect(item._getHtml()).toContain('Replaced paragraph');

        const restored = await undoEdit(item, action);
        expect(restored).toContain('Second paragraph with more text');
        expect(restored).not.toContain('Replaced paragraph');
    });
});


// =============================================================================
// Section 4: replace_all with PM Normalization
// =============================================================================

describe('replace_all undo with PM normalization', () => {
    it('FAILS: replace_all — PM normalizes each occurrence', async () => {
        const note = wrap(
            '<p>The word test appears here.</p>'
            + '<p>Another test in this paragraph.</p>'
        );

        const { item, action } = await applyEdit({
            noteHtml: note,
            oldString: 'test',
            newString: '<b>exam</b>',
            operation: 'str_replace_all',
            applyPMNormalization: true,
        });
        expect(item._getHtml()).toContain('<strong>exam</strong>');

        // Known limitation: replace_all with PM normalization breaks undo
        // because PM restructures each occurrence independently and the
        // undo data cannot locate the original occurrences.
        await expect(undoEdit(item, action)).rejects.toThrow(
            'Cannot undo: the note has been modified since this edit was applied'
        );
    });

    it('replace_all without PM normalization works', async () => {
        const note = wrap(
            '<p>Replace this word.</p>'
            + '<p>And this word too.</p>'
        );
        const { item, action } = await applyEdit({
            noteHtml: note, oldString: 'word', newString: 'term', operation: 'str_replace_all',
        });
        expect(item._getHtml()).not.toContain('word');

        const restored = await undoEdit(item, action);
        expect(restored).toBe(normalizedStripped(note));
    });
});


// =============================================================================
// Section 5: Citation-Specific Undo Edge Cases
// =============================================================================

describe('citation-related undo edge cases', () => {
    it('undo text edit near citation (no PM normalization)', async () => {
        const { item, action } = await applyEdit({
            noteHtml: NOTE_WITH_CITATION,
            oldString: 'the results are significant',
            newString: 'the findings are remarkable',
        });

        const restored = await undoEdit(item, action);
        expect(restored).toBe(normalizedStripped(NOTE_WITH_CITATION));
    });

    it('undo edit between two citations to same item', async () => {
        const { item, action } = await applyEdit({
            noteHtml: NOTE_MULTI_CITE,
            oldString: 'Methodology section',
            newString: 'Methods overview',
        });

        const restored = await undoEdit(item, action);
        expect(restored).toBe(normalizedStripped(NOTE_MULTI_CITE));
    });

    it('insert new citation then undo with PM normalization', async () => {
        const { simplified } = simplifyNoteHtml(NOTE_WITH_CITATION, 1);
        const refMatch = simplified.match(/ref="(c_CITE1_0)"/);
        expect(refMatch).toBeTruthy();

        const oldStr = 'the results are significant';
        const newStr = 'the results are significant <citation id="1-NEWCITE" label="NewRef, 2025"/>';

        const { item, action } = await applyEdit({
            noteHtml: NOTE_WITH_CITATION,
            oldString: oldStr,
            newString: newStr,
            applyPMNormalization: true,
        });

        const restored = await undoEdit(item, action);
        expect(restored).toContain('the results are significant');
        expect(restored).not.toContain('NEWCITE');
    });
});


// =============================================================================
// Section 6: Deletion Undo with PM Normalization
// =============================================================================

describe('deletion undo with PM normalization', () => {
    it('delete paragraph — context anchors survive when note is PM-canonical', async () => {
        const { item, action } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: '<p>Second paragraph with more text.</p>',
            newString: '',
            applyPMNormalization: true,
        });
        expect(item._getHtml()).not.toContain('Second paragraph');

        const restored = await undoEdit(item, action);
        expect(restored).toContain('Second paragraph with more text');
    });

    it('delete text near citation — context anchors survive PM', async () => {
        const { item, action } = await applyEdit({
            noteHtml: NOTE_WITH_CITATION,
            oldString: ', the results are significant',
            newString: '',
            applyPMNormalization: true,
        });

        const restored = await undoEdit(item, action);
        expect(restored).toContain('the results are significant');
    });
});


// =============================================================================
// Section 7: "Already Undone" Detection
// =============================================================================

describe('already-undone detection', () => {
    it('detects already-undone state correctly', async () => {
        const { item, action } = await applyEdit({
            noteHtml: PLAIN_NOTE,
            oldString: 'First paragraph with some text',
            newString: 'First paragraph with changed text',
        });

        // Undo
        await undoEdit(item, action);
        const afterFirstUndo = item._getHtml();

        // Try to undo again — should be a no-op
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);
        await undoEditNoteAction(action);
        expect(item._getHtml()).toBe(afterFirstUndo);
    });
});


// =============================================================================
// Section 8: Multiple Edits on Same Note
// =============================================================================

describe('multiple edits on same note', () => {
    it('two non-overlapping edits: undo second, then first', async () => {
        const original = PLAIN_NOTE;

        // Edit 1
        const { item, action: action1 } = await applyEdit({
            noteHtml: original,
            oldString: 'First paragraph with some text',
            newString: 'First paragraph with ALPHA text',
        });

        // Edit 2 on the already-edited note
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);
        const action2 = makeAction(1, 'TESTKEY',
            'Third paragraph to provide context',
            'Third paragraph with BETA context'
        );
        const result2 = await executeEditNoteAction(action2);
        action2.status = 'applied';
        action2.result_data = result2;
        invalidateSimplificationCache('1-TESTKEY');

        expect(item._getHtml()).toContain('ALPHA');
        expect(item._getHtml()).toContain('BETA');

        // Undo edit 2
        await undoEdit(item, action2);
        expect(stripDataCitationItems(item._getHtml())).toContain('ALPHA');
        expect(stripDataCitationItems(item._getHtml())).not.toContain('BETA');

        // Undo edit 1
        await undoEdit(item, action1);
        expect(stripDataCitationItems(item._getHtml())).toBe(stripDataCitationItems(original));
    });

    it('two non-overlapping edits: undo first, then second (out of order)', async () => {
        const original = PLAIN_NOTE;

        // Edit 1
        const { item, action: action1 } = await applyEdit({
            noteHtml: original,
            oldString: 'First paragraph with some text',
            newString: 'First paragraph with ALPHA text',
        });

        // Edit 2
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);
        const action2 = makeAction(1, 'TESTKEY',
            'Third paragraph to provide context',
            'Third paragraph with BETA context'
        );
        const result2 = await executeEditNoteAction(action2);
        action2.status = 'applied';
        action2.result_data = result2;
        invalidateSimplificationCache('1-TESTKEY');

        // Undo edit 1 FIRST (out of order)
        await undoEdit(item, action1);
        expect(stripDataCitationItems(item._getHtml())).not.toContain('ALPHA');
        expect(stripDataCitationItems(item._getHtml())).toContain('BETA');

        // Undo edit 2
        await undoEdit(item, action2);
        expect(stripDataCitationItems(item._getHtml())).toBe(stripDataCitationItems(original));
    });

    it('two edits with PM normalization — undo out of order', async () => {
        const original = PLAIN_NOTE;

        // Edit 1: insert bold text (non-canonical <b>)
        const { item, action: action1 } = await applyEdit({
            noteHtml: original,
            oldString: 'First paragraph with some text',
            newString: 'First paragraph with <b>ALPHA</b> text',
            applyPMNormalization: true,
        });

        // Edit 2: change third paragraph (plain text, no PM change)
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);
        const action2 = makeAction(1, 'TESTKEY',
            'Third paragraph to provide context',
            'Third paragraph with BETA context'
        );
        const result2 = await executeEditNoteAction(action2);
        action2.status = 'applied';
        action2.result_data = result2;
        invalidateSimplificationCache('1-TESTKEY');

        // Undo edit 1 (out of order) — undo_new_html has <b> but note has <strong>
        await undoEdit(item, action1);
        expect(stripDataCitationItems(item._getHtml())).toContain('First paragraph with some text');
        expect(stripDataCitationItems(item._getHtml())).toContain('BETA');
    });
});


// =============================================================================
// Section 9: Whitespace and Special Characters
// =============================================================================

describe('whitespace and special character edge cases', () => {
    it('edit with HTML entities in text', async () => {
        const note = wrap('<p>Smith &amp; Jones (2024) found that x &lt; y.</p>');
        const { item, action } = await applyEdit({
            noteHtml: note,
            oldString: 'Smith &amp; Jones (2024)',
            newString: 'Smith &amp; Wesson (2024)',
        });

        const restored = await undoEdit(item, action);
        expect(restored).toBe(normalizedStripped(note));
    });

    it('undo works when PM decodes HTML entities (&#x27; → apostrophe)', async () => {
        // Reproduces the bug: note contains &#x27; which PM decodes to literal '
        // Edit is applied while the editor is NOT open (entities preserved in HTML),
        // then PM normalizes the note afterward, decoding entities.
        const note = wrap(
            '<p>Sayeh Dashti&#x27;s memoir <em>You Belong</em> recounts her story.</p>'
        );
        const { item, action } = await applyEdit({
            noteHtml: note,
            oldString: 'Sayeh Dashti&#x27;s memoir',
            newString: 'Sayeh Dashti&#x27;s MEMOIR',
            // No PM normalization during apply — editor is closed
        });

        // The apply writes the note as the editor serializes it, so the entity is decoded
        expect(item._getHtml()).toContain("Sayeh Dashti's MEMOIR");

        // Now simulate PM normalizing the note (editor opens, or Notifier fires)
        item._setHtml(simulatePMNormalization(item._getHtml()));
        expect(item._getHtml()).toContain("Sayeh Dashti's MEMOIR");
        expect(item._getHtml()).not.toContain('&#x27;');

        // Undo should work despite entity mismatch between stored undo data and note
        invalidateSimplificationCache('1-TESTKEY');
        const restored = await undoEdit(item, action);
        expect(restored).toContain("Dashti's memoir");
        expect(restored).not.toContain('MEMOIR');
    });

    it('re-apply works after undo when PM decoded entities', async () => {
        // Full roundtrip: apply → PM normalizes → undo → re-apply
        // Re-apply fails if old_string has &#x27; but note now has ' (decoded by PM)
        const note = wrap(
            '<p>Sayeh Dashti&#x27;s memoir <em>You Belong</em> recounts her story.</p>'
        );
        const { item, action } = await applyEdit({
            noteHtml: note,
            oldString: 'Sayeh Dashti&#x27;s memoir',
            newString: 'Sayeh Dashti&#x27;s MEMOIR',
        });

        // Simulate PM normalizing the note
        item._setHtml(simulatePMNormalization(item._getHtml()));
        invalidateSimplificationCache('1-TESTKEY');

        // Undo
        await undoEdit(item, action);
        expect(item._getHtml()).toContain("Dashti's memoir");

        // Re-apply: action still has &#x27; in proposed_data, but note has '
        action.status = 'pending';
        action.result_data = undefined;
        invalidateSimplificationCache('1-TESTKEY');
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);

        const result2 = await executeEditNoteAction(action);
        expect(result2.occurrences_replaced).toBe(1);
        expect(item._getHtml()).toContain("Dashti's MEMOIR");
    });

    it('entity decode does not corrupt structural entities (&lt; &gt; &amp;)', async () => {
        // Note contains &#x27; (decoded by PM) and &lt;b&gt; (preserved by PM)
        const note = wrap(
            '<p>Dashti&#x27;s note says &lt;b&gt;bold&lt;/b&gt; is important.</p>'
        );
        const { item, action } = await applyEdit({
            noteHtml: note,
            oldString: 'Dashti&#x27;s note says &lt;b&gt;bold&lt;/b&gt; is important',
            newString: 'Dashti&#x27;s note says &lt;b&gt;BOLD&lt;/b&gt; is important',
        });

        // PM normalizes &#x27; → ' but keeps &lt;/&gt; intact
        item._setHtml(simulatePMNormalization(item._getHtml()));
        expect(item._getHtml()).toContain("Dashti's");
        expect(item._getHtml()).toContain('&lt;b&gt;BOLD&lt;/b&gt;');

        // Re-apply after undo should not corrupt &lt; into actual <b> tags
        invalidateSimplificationCache('1-TESTKEY');
        await undoEdit(item, action);
        expect(item._getHtml()).toContain('&lt;b&gt;bold&lt;/b&gt;');

        action.status = 'pending';
        action.result_data = undefined;
        invalidateSimplificationCache('1-TESTKEY');
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);

        const result2 = await executeEditNoteAction(action);
        expect(result2.occurrences_replaced).toBe(1);
        // Structural entities must be preserved, not decoded to actual markup
        expect(item._getHtml()).toContain('&lt;b&gt;BOLD&lt;/b&gt;');
        expect(item._getHtml()).not.toMatch(/<b>BOLD<\/b>/);
    });

    it('apply works when model uses literal apostrophe but note has &#x27; (reverse direction)', async () => {
        // The model was instructed to use literal ' but the note has &#x27;
        const note = wrap(
            '<p>Sayeh Dashti&#x27;s memoir <em>You Belong</em> recounts her story.</p>'
        );
        const { item, action } = await applyEdit({
            noteHtml: note,
            // Model uses literal ' — doesn't match &#x27; without the encode fallback
            oldString: "Sayeh Dashti's memoir",
            newString: "Sayeh Dashti's MEMOIR",
        });

        // Edit should succeed via encodeTextEntities fallback
        expect(item._getHtml()).toContain('MEMOIR');
        expect(item._getHtml()).not.toContain('memoir');
    });

    it('apply works with decimal entity &#39; (non-canonical form)', async () => {
        // Imported HTML may use &#39; instead of &#x27;
        const note = wrap(
            '<p>Sayeh Dashti&#39;s memoir <em>You Belong</em> recounts her story.</p>'
        );
        const { item } = await applyEdit({
            noteHtml: note,
            oldString: "Sayeh Dashti's memoir",
            newString: "Sayeh Dashti's MEMOIR",
        });
        expect(item._getHtml()).toContain('MEMOIR');
    });

    it('apply works with named entity &apos; (non-canonical form)', async () => {
        const note = wrap(
            '<p>Sayeh Dashti&apos;s memoir recounts her story.</p>'
        );
        const { item } = await applyEdit({
            noteHtml: note,
            oldString: "Sayeh Dashti's memoir",
            newString: "Sayeh Dashti's MEMOIR",
        });
        expect(item._getHtml()).toContain('MEMOIR');
    });

    it('edit with unicode characters', async () => {
        const note = wrap('<p>Résumé of François and naïve coöperation.</p>');
        const { item, action } = await applyEdit({
            noteHtml: note,
            oldString: 'François',
            newString: 'Jean-François',
        });

        const restored = await undoEdit(item, action);
        expect(restored).toBe(normalizedStripped(note));
    });
});


// =============================================================================
// Section 10: List-Specific Edge Cases
// =============================================================================

describe('list editing edge cases', () => {
    it('edit list item text (no PM normalization)', async () => {
        const { item, action } = await applyEdit({
            noteHtml: NOTE_WITH_LIST,
            oldString: 'Second item',
            newString: 'Modified item',
        });

        const restored = await undoEdit(item, action);
        expect(restored).toBe(stripDataCitationItems(NOTE_WITH_LIST));
    });

    it('add list item with bold — PM converts <b> to <strong>', async () => {
        const { item, action } = await applyEdit({
            noteHtml: NOTE_WITH_LIST,
            oldString: 'Third item',
            newString: 'Third item and <b>new</b> content',
            applyPMNormalization: true,
        });
        expect(item._getHtml()).toContain('<strong>new</strong>');

        const restored = await undoEdit(item, action);
        expect(restored).not.toContain('new content');
    });

    it.each([
        ['insert_after', '<li>\nSecond item\n</li><li>New item</li>'],
        ['insert_before', '<li>New item</li><li>\nSecond item\n</li>'],
    ] as const)('%s next to a compactly written item adds an item and undoes exactly', async (operation, applied) => {
        const { item, action } = await applyEdit({
            noteHtml: NOTE_WITH_LIST,
            oldString: '<li>Second item</li>',
            newString: '<li>New item</li>',
            operation,
        });
        expect(item._getHtml()).toContain(applied);

        const restored = await undoEdit(item, action);
        expect(restored).toBe(stripDataCitationItems(NOTE_WITH_LIST));
    });

    it('a batch with a deletion and an insert next to a compactly written item undoes exactly', async () => {
        Zotero.Libraries.get = vi.fn(() => ({ editable: true })) as any;
        const item = createMockNoteItem(NOTE_WITH_LIST);
        resolveNoteAsync(item);
        const action = makeAction(1, 'TESTKEY', '', '');
        action.action_type = 'edit_note_batch';
        action.proposed_data = {
            library_id: 1, zotero_key: 'TESTKEY',
            edits: [
                { index: 0, operation: 'str_replace', old_string: '<p>After the list.</p>', new_string: '' },
                { index: 1, operation: 'insert_after', old_string: '<li>Third item</li>', new_string: '<li>Fourth item</li>' },
            ],
        } as any;
        action.result_data = await executeEditNoteOrBatchAction(action);
        action.status = 'applied';
        expect(item._getHtml()).toContain('<li>\nThird item\n</li><li>Fourth item</li>');
        expect(item._getHtml()).not.toContain('After the list.');

        invalidateSimplificationCache('1-TESTKEY');
        await undoEditNoteOrBatchAction(action);
        expect(stripDataCitationItems(item._getHtml())).toBe(stripDataCitationItems(NOTE_WITH_LIST));
    });
});


// =============================================================================
// Section 11: Page Locator Normalization in Apply-Undo Cycle
// =============================================================================

describe('page ranges in apply-undo cycle', () => {
    it('insert new citation with page range: apply + undo restores original', async () => {
        const { item, action } = await applyEdit({
            noteHtml: NOTE_WITH_CITATION,
            oldString: 'the results are significant',
            newString: 'the results are significant <citation id="1-RANGECIT" loc="page50-55"/>',
        });

        const { createCitationHTML } = await import('../../../src/utils/zoteroUtils');
        expect(createCitationHTML).toHaveBeenCalledWith(
            expect.objectContaining({ key: 'RANGECIT' }),
            '50-55',
            undefined,
            { v: 1, loc: 'page50-55' },
        );
        expect(item._getHtml()).toContain('RANGECIT');

        // Undo should restore the original
        const restored = await undoEdit(item, action);
        expect(restored).toBe(normalizedStripped(NOTE_WITH_CITATION));
        expect(restored).not.toContain('RANGECIT');
    });

    it('insert new citation with comma-separated pages: apply + undo restores original', async () => {
        const { item, action } = await applyEdit({
            noteHtml: NOTE_WITH_CITATION,
            oldString: 'Further analysis reveals important patterns',
            newString: 'Further analysis reveals important patterns <citation id="1-COMMACIT" loc="page222, 237-238"/>',
        });

        const { createCitationHTML } = await import('../../../src/utils/zoteroUtils');
        expect(createCitationHTML).toHaveBeenCalledWith(
            expect.objectContaining({ key: 'COMMACIT' }),
            '222, 237-238',
            undefined,
            { v: 1, loc: 'page222, 237-238' },
        );

        const restored = await undoEdit(item, action);
        expect(restored).toBe(normalizedStripped(NOTE_WITH_CITATION));
    });

    it('full apply-undo-apply-undo cycle with page-range citation', async () => {
        const original = NOTE_WITH_CITATION;
        const oldStr = 'the results are significant';
        const newStr = 'the results are significant <citation id="1-CYCLEREF" loc="page241-243"/>';

        // Apply
        const { item, action: action1 } = await applyEdit({
            noteHtml: original, oldString: oldStr, newString: newStr,
        });
        expect(item._getHtml()).toContain('CYCLEREF');

        // Undo
        await undoEdit(item, action1);
        expect(stripDataCitationItems(item._getHtml())).toBe(normalizedStripped(original));
        expect(item._getHtml()).not.toContain('CYCLEREF');

        // Re-apply
        const afterFirstUndo = item._getHtml();
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);
        const action2 = makeAction(1, 'TESTKEY', oldStr, newStr);
        const result2 = await executeEditNoteAction(action2);
        action2.status = 'applied';
        action2.result_data = result2;
        invalidateSimplificationCache('1-TESTKEY');
        expect(item._getHtml()).toContain('CYCLEREF');

        // Re-undo
        await undoEdit(item, action2);
        expect(stripDataCitationItems(item._getHtml())).toBe(normalizedStripped(afterFirstUndo));
    });

    it('existing citation page changed to range: range kept, apply + undo works', async () => {
        // Pre-normalize the note through ProseMirror so that item.getNote()
        // returns PM-canonical HTML, matching what simplifyNoteHtml produces
        // internally (normalizeNoteHtml is called inside simplifyNoteHtml).
        const pmNote = normalizeNoteHtml(NOTE_WITH_CITATION);

        // Note has a citation with loc="page42"
        const { simplified } = simplifyNoteHtml(pmNote, 1);
        const citTag = simplified.match(/<citation [^/]*ref="c_CITE1_0"[^/]*\/>/)?.[0];
        expect(citTag).toBeTruthy();
        expect(citTag).toContain('loc="page42"');

        // LLM changes page to a range
        const modifiedTag = citTag!.replace('loc="page42"', 'loc="page42-48"');
        const oldStr = citTag!;
        const newStr = modifiedTag;

        const { item, action } = await applyEdit({
            noteHtml: pmNote, oldString: oldStr, newString: newStr,
        });

        const { createCitationHTML } = await import('../../../src/utils/zoteroUtils');
        expect(createCitationHTML).toHaveBeenCalledWith(
            expect.objectContaining({ key: 'CITE1' }),
            '42-48',
            undefined,
            undefined,
        );

        // Undo should restore the PM-canonical version of the original note
        const restored = await undoEdit(item, action);
        expect(restored).toBe(stripDataCitationItems(pmNote));
    });
});


// =============================================================================
// Section 12: Stale Undo Data — Server-Side Handler Bug Scenario
//
// Before the fix, the server-side handler did not call waitForPMNormalization,
// so undo_new_html stored the pre-PM HTML. When ProseMirror restructured the
// HTML (e.g., inline styles → semantic elements), undo would fail because
// the stored undo_new_html didn't match the actual note content.
//
// These tests demonstrate that:
// - Without PM refresh, undo fails (the bug)
// - With PM refresh, undo succeeds (the fix)
// =============================================================================

describe('stale undo data (server-side handler bug scenario)', () => {
    it('undo succeeds with stale undo data via text-content fallback when PM converts <b> to <strong>', async () => {
        const note = wrap(
            '<p>Some existing text.</p>\n'
            + '<p>More text here.</p>\n'
        );

        // Apply edit WITHOUT PM normalization during execute — simulates
        // case where waitForPMNormalization missed the change
        const { item, action } = await applyEdit({
            noteHtml: note,
            oldString: 'More text here.',
            newString: '<b>Important:</b> Modified text.',
            applyPMNormalization: false,
        });

        // undo_new_html has pre-PM format (with <b>)
        expect(action.result_data!.undo_new_html).toContain('<b>');
        expect(action.result_data!.undo_new_html).not.toContain('<strong>');

        // Manually apply PM normalization (as if PM processed the note after save)
        item._setHtml(simulatePMNormalization(item._getHtml()));
        invalidateSimplificationCache('1-TESTKEY');

        // Undo succeeds via text-content fallback: PM changed <b> to <strong>
        // but the visible text is the same, so context anchors are trusted.
        const restored = await undoEdit(item, action);
        expect(restored).toContain('More text here.');
        expect(restored).not.toContain('Important');
    });

    it('undo succeeds with PM-refreshed undo data (the fix)', async () => {
        const note = wrap(
            '<p>Some existing text.</p>\n'
            + '<p>More text here.</p>\n'
        );

        // Same edit but WITH PM normalization during execute — simulates
        // fixed server-side handler that calls waitForPMNormalization
        const { item, action, result } = await applyEdit({
            noteHtml: note,
            oldString: 'More text here.',
            newString: '<b>Important:</b> Modified text.',
            applyPMNormalization: true,
        });

        // undo_new_html was updated to PM-normalized format
        expect(result.undo_new_html).toContain('<strong>');
        expect(result.undo_new_html).not.toContain('<b>');

        // Undo should succeed
        const restored = await undoEdit(item, action);
        expect(restored).toContain('More text here.');
        expect(restored).not.toContain('Modified text');
    });

    it('inline style "font-weight: bold" → PM converts to <strong> wrapper', async () => {
        const note = wrap(
            '<p>Existing content.</p>\n'
            + '<p>Final paragraph.</p>\n'
        );

        // Without PM refresh: stale undo data, but text-content fallback handles it
        const { item: item1, action: action1 } = await applyEdit({
            noteHtml: note,
            oldString: 'Final paragraph.',
            newString: '<p style="font-weight: bold;">Bold via style.</p>',
            applyPMNormalization: false,
        });
        item1._setHtml(simulatePMNormalization(item1._getHtml()));
        invalidateSimplificationCache('1-TESTKEY');
        const restored1 = await undoEdit(item1, action1);
        expect(restored1).toContain('Final paragraph.');

        // With PM refresh: undo also succeeds (via exact match)
        const { item: item2, action: action2, result } = await applyEdit({
            noteHtml: note,
            oldString: 'Final paragraph.',
            newString: '<p style="font-weight: bold;">Bold via style.</p>',
            applyPMNormalization: true,
        });
        expect(result.undo_new_html).toContain('<strong>');
        expect(result.undo_new_html).not.toContain('font-weight');

        const restored = await undoEdit(item2, action2);
        expect(restored).toContain('Final paragraph.');
    });

    it('exact bug report: color+bold style at end of note → PM restructures', async () => {
        // Reproduces the exact pattern from the bug report:
        // <p style="color: blue; font-weight: bold;">[text]</p>
        // → PM converts to <p><strong><span style="color: blue;">[text]</span></strong></p>
        const note = wrap(
            '<p>Some content.</p>\n'
            + '<p><strong>Note:</strong> Important info.</p>\n'
        );

        // Without PM refresh: stale undo data, but text-content fallback handles it
        const { item: item1, action: action1 } = await applyEdit({
            noteHtml: note,
            oldString: '</div>',
            newString: '<p style="color: blue; font-weight: bold;">[Test Edit #3]</p>\n</div>',
            applyPMNormalization: false,
        });
        // undo_new_html still has the inline style
        expect(action1.result_data!.undo_new_html).toContain('style="color: blue; font-weight: bold;"');

        item1._setHtml(simulatePMNormalization(item1._getHtml()));
        invalidateSimplificationCache('1-TESTKEY');
        const restored1 = await undoEdit(item1, action1);
        expect(restored1).toContain('Some content.');
        expect(restored1).not.toContain('Test Edit #3');

        // With PM refresh: undo data is updated → undo also succeeds
        const { item: item2, action: action2, result } = await applyEdit({
            noteHtml: note,
            oldString: '</div>',
            newString: '<p style="color: blue; font-weight: bold;">[Test Edit #3]</p>\n</div>',
            applyPMNormalization: true,
        });

        // undo_new_html should now have PM-normalized structure
        expect(result.undo_new_html).toContain('<strong>');
        expect(result.undo_new_html).toContain('style="color: blue;"');
        expect(result.undo_new_html).not.toContain('style="color: blue; font-weight: bold;"');

        const restored = await undoEdit(item2, action2);
        expect(restored).not.toContain('Test Edit');
        expect(restored).toBe(stripDataCitationItems(note));
    });

    it('multiple sequential edits: each undo works with PM refresh', async () => {
        // Simulates multiple edits in one agent run — each with PM refresh
        const note = wrap(
            '<p>First paragraph.</p>\n'
            + '<p>Second paragraph.</p>\n'
        );

        // Edit 1: simple text change
        const { item, action: action1, result: result1 } = await applyEdit({
            noteHtml: note,
            oldString: 'First paragraph.',
            newString: 'First paragraph. <i>Added italic.</i>',
            applyPMNormalization: true,
        });
        expect(result1.undo_new_html).toContain('<em>');

        // Edit 2: add styled paragraph at end (like the bug report)
        const action2 = makeAction(1, 'TESTKEY', '</div>',
            '<p style="color: blue; font-weight: bold;">[New paragraph]</p>\n</div>');
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);
        // Set up PM editor for this edit too
        setupPMNormalizingEditor(item);
        const result2 = await executeEditNoteAction(action2);
        item._setHtml(simulatePMNormalization(item._getHtml()));
        action2.status = 'applied';
        action2.result_data = result2;
        invalidateSimplificationCache('1-TESTKEY');

        expect(result2.undo_new_html).toContain('<strong>');

        // Undo edit 2 first
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);
        await undoEditNoteAction(action2);
        invalidateSimplificationCache('1-TESTKEY');

        // Note should still have edit 1's changes
        expect(item._getHtml()).toContain('<em>');
        expect(item._getHtml()).not.toContain('New paragraph');

        // Undo edit 1
        await undoEdit(item, action1);
        expect(stripDataCitationItems(item._getHtml())).toBe(stripDataCitationItems(note));
    });
});


// =============================================================================
// Section: Text-Content Fallback for PM Structural Changes
// =============================================================================

describe('text-content fallback for PM structural changes', () => {
    it('undo succeeds when PM restructures inline styles to semantic wrappers', async () => {
        // PM converts <p style="font-weight: bold; color: blue;">text</p>
        // into <p><strong><span style="color: blue;">text</span></strong></p>
        // The text content is the same but HTML structure is completely different.
        const note = wrap(
            '<h1>Title</h1>\n'
            + '<p>Some paragraph.</p>\n'
        );

        const { item, action } = await applyEdit({
            noteHtml: note,
            oldString: '<p>Some paragraph.</p>',
            newString: '<p>Some paragraph.</p>\n<p style="font-weight: bold; color: blue;">Styled addition</p>',
            applyPMNormalization: false,
        });

        // Simulate PM normalization (restructures style to semantic tags)
        item._setHtml(simulatePMNormalization(item._getHtml()));
        invalidateSimplificationCache('1-TESTKEY');

        // The undo_new_html still has the inline style version
        expect(action.result_data!.undo_new_html).toContain('font-weight: bold');

        // Undo succeeds via text-content fallback
        const restored = await undoEdit(item, action);
        expect(restored).toContain('Some paragraph.');
        expect(restored).not.toContain('Styled addition');
    });

    it('undo still fails when text content genuinely differs (manual edit)', async () => {
        const note = wrap(
            '<p>Original paragraph.</p>\n'
            + '<p>Second paragraph.</p>\n'
        );

        const { item, action } = await applyEdit({
            noteHtml: note,
            oldString: 'Second paragraph.',
            newString: 'Modified text here.',
            applyPMNormalization: false,
        });

        // Simulate user manually editing the note (different text content)
        item._setHtml(item._getHtml().replace('Modified text here.', 'User changed this completely.'));
        invalidateSimplificationCache('1-TESTKEY');

        // Undo should fail — text content is genuinely different
        await expect(undoEdit(item, action)).rejects.toThrow('Cannot undo');
    });

    it('text-content fallback requires context anchors (not just raw anchors)', async () => {
        const note = wrap(
            '<p>First section.</p>\n'
            + '<p>Unique context before the edit.</p>\n'
            + '<p>Target text.</p>\n'
            + '<p>Unique context after the edit.</p>\n'
        );

        const { item, action } = await applyEdit({
            noteHtml: note,
            oldString: 'Target text.',
            newString: '<b>Target text.</b>',
            applyPMNormalization: false,
        });

        // PM converts <b> to <strong> — same text, different structure
        item._setHtml(simulatePMNormalization(item._getHtml()));
        invalidateSimplificationCache('1-TESTKEY');

        // Context anchors are present → text-content fallback works
        expect(action.result_data!.undo_before_context).toBeTruthy();
        expect(action.result_data!.undo_after_context).toBeTruthy();

        const restored = await undoEdit(item, action);
        expect(restored).toContain('Target text.');
        expect(restored).not.toContain('<strong>');
    });
});


// =============================================================================
// Section 13: Undo-All with Repeating Context Anchors (Regression)
//
// When a note has many sibling <li> elements with identical citation suffixes,
// the 200-char undo_before_context is non-unique — it matches at the end of
// every <li>. Before the fix, waitForPMNormalization used findRangeByContexts
// (which returned the first match), causing undo_new_html to be overwritten
// with a huge chunk spanning many unrelated elements. Then undo replaced that
// entire chunk with the original single-element undo_old_html, silently
// deleting everything in between.
// =============================================================================

describe('undo-all with repeating context anchors (regression)', () => {
    // Build a note with 6 list items, each ending with the same citation span.
    // This mirrors the production bug scenario.
    const CITE_KEY = 'CITEKEY';
    const cite = rawCitation(CITE_KEY, 1, '1', 'Author, 2024, p. 1');

    const NOTE_WITH_REPEATING_CITATIONS = wrap(
        '<h2>Findings</h2>\n'
        + '<ol>\n'
        + '<li>\n<strong>Item 1</strong>: Description one. ' + cite + '\n</li>\n'
        + '<li>\n<strong>Item 2</strong>: Description two. ' + cite + '\n</li>\n'
        + '<li>\n<strong>Item 3</strong>: Description three. ' + cite + '\n</li>\n'
        + '<li>\n<strong>Item 4</strong>: Description four with extra text that will be shortened. ' + cite + '\n</li>\n'
        + '<li>\n<strong>Item 5</strong>: Description five with extra text that will be shortened. ' + cite + '\n</li>\n'
        + '<li>\n<strong>Item 6</strong>: Description six. ' + cite + '\n</li>\n'
        + '</ol>\n'
    );

    it('two sequential edits + undo-all preserves all unrelated items (with PM normalization)', async () => {
        // Edit 1: Shorten item 4
        const edit1 = await applyEdit({
            noteHtml: NOTE_WITH_REPEATING_CITATIONS,
            oldString: '<strong>Item 4</strong>: Description four with extra text that will be shortened.',
            newString: '<strong>Item 4</strong>: Description four shortened.',
            applyPMNormalization: true,
        });

        // The note after edit 1 should have all 6 items, with item 4 shortened
        expect(edit1.currentStripped).toContain('Item 1');
        expect(edit1.currentStripped).toContain('Item 3');
        expect(edit1.currentStripped).toContain('Item 4');
        expect(edit1.currentStripped).toContain('Description four shortened.');
        expect(edit1.currentStripped).toContain('Item 6');

        // Critical: undo_new_html should be just the single edited <li>, NOT
        // a huge chunk spanning multiple items. Before the fix, ambiguous context
        // anchors caused this to be overwritten with items 2-4 or similar.
        const undoNewLen1 = (edit1.result as EditNoteResultData).undo_new_html!.length;
        const undoOldLen1 = (edit1.result as EditNoteResultData).undo_old_html!.length;
        expect(undoNewLen1).toBeLessThan(undoOldLen1 * 3);

        // Edit 2: Shorten item 5 (applied on top of edit 1)
        // Need to update the item reference for the next edit
        const noteAfterEdit1 = edit1.item._getHtml();
        invalidateSimplificationCache('1-TESTKEY');

        const edit2 = await applyEdit({
            noteHtml: noteAfterEdit1,
            oldString: '<strong>Item 5</strong>: Description five with extra text that will be shortened.',
            newString: '<strong>Item 5</strong>: Description five shortened.',
            applyPMNormalization: true,
        });

        expect(edit2.currentStripped).toContain('Item 1');
        expect(edit2.currentStripped).toContain('Item 3');
        expect(edit2.currentStripped).toContain('Description four shortened.');
        expect(edit2.currentStripped).toContain('Description five shortened.');
        expect(edit2.currentStripped).toContain('Item 6');

        const undoNewLen2 = (edit2.result as EditNoteResultData).undo_new_html!.length;
        const undoOldLen2 = (edit2.result as EditNoteResultData).undo_old_html!.length;
        expect(undoNewLen2).toBeLessThan(undoOldLen2 * 3);

        // Undo edit 2 first (reverse order, like "Undo All" does)
        const item = edit2.item;
        const afterUndo2 = await undoEdit(item, edit2.action, true);

        // After undoing edit 2: items 1-6 all present, item 5 restored, item 4 still shortened
        expect(afterUndo2).toContain('Item 1');
        expect(afterUndo2).toContain('Item 2');
        expect(afterUndo2).toContain('Item 3');
        expect(afterUndo2).toContain('Description four shortened.');
        expect(afterUndo2).toContain('Description five with extra text that will be shortened.');
        expect(afterUndo2).toContain('Item 6');

        // Undo edit 1 (second undo)
        const afterUndo1 = await undoEdit(item, edit1.action, true);

        // After undoing both edits: all items restored to original
        expect(afterUndo1).toContain('Item 1');
        expect(afterUndo1).toContain('Item 2');
        expect(afterUndo1).toContain('Item 3');
        expect(afterUndo1).toContain('Description four with extra text that will be shortened.');
        expect(afterUndo1).toContain('Description five with extra text that will be shortened.');
        expect(afterUndo1).toContain('Item 6');
    });
});


// =============================================================================
// Section 15: PM Whitespace/Indentation Changes (Regression)
// =============================================================================

describe('PM whitespace indentation changes (regression)', () => {
    // Reproduces the bug where PM reformats a compact note with indentation,
    // causing undo to silently skip because:
    // 1) undo_new_html no longer matches verbatim (different whitespace)
    // 2) context anchors don't match either (different whitespace)
    // 3) isAlreadyUndone falls back to strippedHtml.includes(undoOldHtml)
    //    which is always true for insert_after (undoOldHtml is a substring)

    /** A compact note without PM indentation (typical of notes never opened in editor) */
    const COMPACT_NOTE = wrap(
        '<h1>Key Findings</h1>'
        + '<ol>'
        + '<li><strong>Finding one</strong>: The first result.</li>'
        + '<li><strong>Finding two</strong>: The second result.</li>'
        + '</ol>'
        + '<h2>Discussion</h2>'
        + '<p>These findings suggest important implications.</p>'
    );

    /**
     * Aggressive PM normalization that adds indentation (like real Zotero does),
     * not just newlines. The standard simulatePMNormalization only adds \n,
     * but real PM also indents nested elements.
     */
    function aggressivePMNormalization(html: string): string {
        // First apply standard PM normalization (newlines, tag conversion, etc.)
        const result = simulatePMNormalization(html);
        // Then add indentation like real Zotero PM does
        let indent = 0;
        const lines = result.split('\n');
        const indented: string[] = [];
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            // Decrease indent for closing tags
            if (/^<\//.test(trimmed) && !/^<\/(?:strong|em|span|a)\b/.test(trimmed)) {
                indent = Math.max(0, indent - 1);
            }
            indented.push('    '.repeat(indent) + trimmed);
            // Increase indent for opening block tags (not self-closing or inline)
            if (/^<(?:div|ol|ul|li|table|tr|td|th|thead|tbody|blockquote)\b/.test(trimmed)
                && !trimmed.endsWith('/>')) {
                indent++;
            }
        }
        return indented.join('\n') + '\n';
    }

    it('insert_after: undo works despite PM adding indentation', async () => {
        // This is the exact bug scenario from the issue report:
        // 1. Note has compact HTML (no indentation)
        // 2. Agent does insert_after: old_string=<h2>Discussion</h2>,
        //    new_string=<h2>Discussion</h2><p>Several limitations.</p>
        // 3. PM normalizes the note with indentation
        // 4. User clicks undo — it should remove the inserted paragraph

        const { item, action, result } = await applyEdit({
            noteHtml: COMPACT_NOTE,
            oldString: '<h2>Discussion</h2>',
            newString: '<h2>Discussion</h2><p>Several limitations should be noted.</p>',
        });
        expect(item._getHtml()).toContain('Several limitations should be noted');

        // Simulate PM adding indentation (not just newlines)
        item._setHtml(aggressivePMNormalization(item._getHtml()));

        // Verify PM changed the whitespace significantly
        expect(item._getHtml()).toContain('    <h2>Discussion</h2>');
        expect(item._getHtml()).toContain('    <p>Several limitations should be noted.</p>');

        // Deliberately revert undo data to pre-PM versions (simulating
        // waitForPMNormalization failing to find contexts in indented HTML)
        result.undo_new_html = '<h2>Discussion</h2><p>Several limitations should be noted.</p>';
        result.undo_old_html = '<h2>Discussion</h2>';
        action.result_data = result;

        invalidateSimplificationCache('1-TESTKEY');
        const restored = await undoEdit(item, action);

        // The inserted paragraph should be removed
        expect(restored).not.toContain('Several limitations should be noted');
        // The original content should still be there
        expect(restored).toContain('Discussion');
        expect(restored).toContain('These findings suggest important implications');
    });

    it('insert_after: undo is not silently skipped when old_string is substring of new_string', async () => {
        // Ensures that even when contexts can't be matched (stale whitespace),
        // the undo is not incorrectly skipped via the includes(undoOldHtml) fallback.
        const { item, action, result } = await applyEdit({
            noteHtml: COMPACT_NOTE,
            oldString: '<h2>Discussion</h2>',
            newString: '<h2>Discussion</h2><p>New content.</p>',
        });

        // Simulate PM adding indentation
        item._setHtml(aggressivePMNormalization(item._getHtml()));

        // Revert undo data to pre-PM versions
        result.undo_new_html = '<h2>Discussion</h2><p>New content.</p>';
        result.undo_old_html = '<h2>Discussion</h2>';
        action.result_data = result;

        invalidateSimplificationCache('1-TESTKEY');
        const restored = await undoEdit(item, action);

        // Must NOT silently skip — the inserted content should be removed
        expect(restored).not.toContain('New content');
        expect(restored).toContain('Discussion');
    });

    it('str_replace: undo works despite PM adding indentation', async () => {
        const { item, action, result } = await applyEdit({
            noteHtml: COMPACT_NOTE,
            oldString: '<h2>Discussion</h2>',
            newString: '<h2>Analysis</h2>',
        });
        expect(item._getHtml()).toContain('Analysis');

        // Simulate PM adding indentation
        item._setHtml(aggressivePMNormalization(item._getHtml()));

        // Revert undo data to pre-PM versions
        result.undo_new_html = '<h2>Analysis</h2>';
        result.undo_old_html = '<h2>Discussion</h2>';
        action.result_data = result;

        invalidateSimplificationCache('1-TESTKEY');
        const restored = await undoEdit(item, action);

        expect(restored).not.toContain('Analysis');
        expect(restored).toContain('Discussion');
    });

    it('deletion: undo works despite PM adding indentation', async () => {
        const { item, action, result } = await applyEdit({
            noteHtml: COMPACT_NOTE,
            oldString: '<h2>Discussion</h2>',
            newString: '',
        });
        expect(item._getHtml()).not.toContain('Discussion');

        // Simulate PM adding indentation to the note without the deleted content
        item._setHtml(aggressivePMNormalization(item._getHtml()));

        // Revert undo context anchors to pre-PM whitespace
        if (result.undo_before_context) {
            // Strip the indentation that PM would have added
            result.undo_before_context = result.undo_before_context.replace(/\n\s+/g, '\n');
        }
        if (result.undo_after_context) {
            result.undo_after_context = result.undo_after_context.replace(/\n\s+/g, '\n');
        }
        action.result_data = result;

        invalidateSimplificationCache('1-TESTKEY');
        const restored = await undoEdit(item, action);

        expect(restored).toContain('Discussion');
    });
});


// =============================================================================
// Section 12: Deletion Undo with Edit Footer (regression)
// =============================================================================

describe('deletion undo with edit footer (regression)', () => {
    // Reproduces the bug where deletion undo fails because:
    // 1. The undo after-context is captured from the pre-edit HTML
    // 2. addOrUpdateEditFooter inserts a footer before </div>
    // 3. The stored after-context (ending in "...</p>\n</div>") no longer
    //    matches the actual note HTML (which now has "<footer>\n</div>")
    // 4. waitForPMNormalization skipped deletions (undo_new_html === "" is falsy)
    // 5. Undo fails: "the note has been modified around the deletion point"

    const NOTE_WITH_SECTIONS = wrap(
        '<h1>Research Summary</h1>\n'
        + '<h2>Results</h2>\n'
        + '<p>Students showed improved GPA.</p>\n'
        + '<h2>Discussion</h2>\n'
        + '<p>These findings suggest peer composition policies could be effective.</p>\n'
        + '<p>The effect is heterogeneous.</p>\n'
        + '<h2>Conclusion</h2>\n'
        + '<p>Our results provide causal evidence for peer effects.</p>\n'
    );

    it('deletion undo succeeds when footer is added near deletion point', async () => {
        // Enable footer insertion by returning a thread ID from store.get
        const { store } = await import('../../../react/store');
        const originalGet = (store.get as ReturnType<typeof vi.fn>).getMockImplementation();
        (store.get as ReturnType<typeof vi.fn>).mockReturnValue('test-thread-123');

        try {
            const { item, action, result } = await applyEdit({
                noteHtml: NOTE_WITH_SECTIONS,
                oldString: '<h2>Discussion</h2>\n<p>These findings suggest peer composition policies could be effective.</p>\n<p>The effect is heterogeneous.</p>',
                newString: '',
            });

            // Verify the deletion was applied and footer was added
            expect(item._getHtml()).not.toContain('Discussion');
            expect(item._getHtml()).toContain('Edited by Beaver');

            // Verify the after-context now includes the footer
            // (the fix recaptures contexts from post-footer HTML)
            expect(result.undo_after_context).toContain('Edited by Beaver');

            // Undo should succeed despite footer being in the after-context
            const restored = await undoEdit(item, action);
            expect(restored).toContain('Discussion');
            expect(restored).toContain('These findings suggest peer composition policies could be effective');
            expect(restored).toContain('The effect is heterogeneous');
        } finally {
            // Restore mock
            if (originalGet) {
                (store.get as ReturnType<typeof vi.fn>).mockImplementation(originalGet);
            } else {
                (store.get as ReturnType<typeof vi.fn>).mockReturnValue(null);
            }
        }
    });

    it('replacement undo succeeds when footer is added', async () => {
        const { store } = await import('../../../react/store');
        const originalGet = (store.get as ReturnType<typeof vi.fn>).getMockImplementation();
        (store.get as ReturnType<typeof vi.fn>).mockReturnValue('test-thread-456');

        try {
            const { item, action } = await applyEdit({
                noteHtml: NOTE_WITH_SECTIONS,
                oldString: '<h2>Conclusion</h2>\n<p>Our results provide causal evidence for peer effects.</p>',
                newString: '<h2>Conclusion</h2>\n<p>Updated conclusion text.</p>',
            });

            expect(item._getHtml()).toContain('Updated conclusion text');
            expect(item._getHtml()).toContain('Edited by Beaver');

            const restored = await undoEdit(item, action);
            expect(restored).toContain('Our results provide causal evidence for peer effects');
            expect(restored).not.toContain('Updated conclusion text');
        } finally {
            if (originalGet) {
                (store.get as ReturnType<typeof vi.fn>).mockImplementation(originalGet);
            } else {
                (store.get as ReturnType<typeof vi.fn>).mockReturnValue(null);
            }
        }
    });
});


// =============================================================================
// Section: Manual-Apply uses the full ranked matcher (cross-bundle parity)
// =============================================================================

describe('manual-Apply uses the full ranked matcher', () => {
    it('whitespace_relaxed: applies when old_string has extra spaces and note has single spaces', async () => {
        // Needle has multiple consecutive spaces; haystack (note) has single
        // spaces. Pre-refactor this fell through `exact` and the entity
        // loops, both of which preserve whitespace, and the executor threw.
        // After the refactor `whitespace_relaxed` folds the runs and finds
        // the unique match.
        const note = wrap(
            '<p>The annual report describes how rural districts implemented the new curriculum.</p>'
        );
        const { item } = await applyEdit({
            noteHtml: note,
            oldString: 'rural   districts implemented   the new curriculum',
            newString: 'urban districts adopted the new framework',
        });

        // Replacement happened.
        expect(item._getHtml()).toContain('urban districts adopted the new framework');
        expect(item._getHtml()).not.toContain('rural districts implemented the new curriculum');
    });

    it('trim_trailing_newlines: applies when old_string has trailing \\n the note does not have', async () => {
        // Needle ends with extra \n that the note does not contain — the
        // matcher's `trim_trailing_newlines` strategy strips them. The
        // pre-refactor inline loop had no such fallback.
        const note = wrap(
            '<p>First paragraph for the trailing-newline regression test.</p>'
        );
        const { item } = await applyEdit({
            noteHtml: note,
            oldString: '<p>First paragraph for the trailing-newline regression test.</p>\n\n',
            newString: '<p>First paragraph (replaced via trim_trailing_newlines).</p>',
        });

        expect(item._getHtml()).toContain('replaced via trim_trailing_newlines');
        expect(item._getHtml()).not.toContain('regression test');
    });

    it('zero-match path: thrown error carries error_code "old_string_not_found"', async () => {
        const note = wrap('<p>Body text that exists in the note for length.</p>');
        const item = createMockNoteItem(note);
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);

        const action = makeAction(
            1,
            'TESTKEY',
            'a sentence that is genuinely not present anywhere in the note body',
            'replacement',
        );

        let caught: any;
        try {
            await executeEditNoteAction(action);
        } catch (e) {
            caught = e;
        }

        expect(caught).toBeDefined();
        expect(caught.code).toBe('old_string_not_found');
    });
});


describe('external-file citations through React apply and undo', () => {
    const tag = '<citation id="ext-MRDTFYHP" loc="page6"/>';
    let previousBeaver: any;
    let previousFile: any;
    let previousLibraryGet: any;
    beforeEach(() => {
        previousBeaver = Zotero.Beaver;
        previousFile = Zotero.File;
        previousLibraryGet = Zotero.Libraries.get;
        (Zotero.Libraries as any).get = vi.fn(() => ({ editable: true }));
        vi.mocked(store.get).mockImplementation((atom: any) => atom === searchableLibraryIdsAtom ? [1] : null);
        (Zotero as any).Beaver = { ...(Zotero as any).Beaver, searchableLibraryIds: [1], libraryScopeInitialized: true, db: { getExternalFileByKey: vi.fn(async () => ({
            filename: 'Report.pdf', storedPath: '/stored/Report.pdf',
        })) } };
        (Zotero as any).File = { pathToFileURI: vi.fn(() => 'file:///stored/Report.pdf') };
        vi.mocked(IOUtils.exists).mockResolvedValue(true);

    installMutationInstance();
});
    afterEach(() => {
        (Zotero as any).Beaver = previousBeaver;
        (Zotero as any).File = previousFile;
        Zotero.Libraries.get = previousLibraryGet;
        vi.mocked(store.get).mockImplementation(() => null);
    });

    it('applies a standalone attachment link, edits its saved locator, and undoes both edits', async () => {
        (Zotero.Libraries as any).userLibraryID = 1;
        (Zotero.Items as any).loadDataTypes = vi.fn().mockResolvedValue(undefined);
        const attachment = { libraryID: 1, key: 'ATTACH12', parentID: false,
            isAttachment: () => true, isFileAttachment: () => true, isPDFAttachment: () => true,
            getField: () => 'Report.pdf',
            loadDataType: vi.fn().mockResolvedValue(undefined),
        };
        vi.mocked(Zotero.Items.getByLibraryAndKey).mockReturnValue(attachment as any);
        const original = wrap('<p>Anchor</p>');
        const { item, action } = await applyEdit({ noteHtml: original, oldString: 'Anchor',
            newString: '<citation id="u-ATTACH12" loc="page6"/>',
        });
        expect(item._getHtml()).toContain(
            '<a href="zotero://open/library/items/ATTACH12?page=6" rel="noopener noreferrer nofollow">Report.pdf</a>, p. 6)');
        expect(item._getHtml()).not.toContain('data-citation=');
        const { simplified } = simplifyNoteHtml(item._getHtml(), 1);
        // The saved locator reaches the agent inside the citation tag.
        expect(simplified).toContain('<citation id="u-ATTACH12" loc="page6" ref="c_ATTACH12_0"/>');
        const nextAction = makeAction(1, 'TESTKEY', simplified, simplified.replace('loc="page6"', 'loc="page7"'));
        const result = await executeEditNoteAction(nextAction);
        nextAction.result_data = result as any;
        // Editing it moves the link with the visible page.
        expect(item._getHtml()).toContain(
            '<a href="zotero://open/library/items/ATTACH12?page=7" rel="noopener noreferrer nofollow">Report.pdf</a>, p. 7)');
        await undoEdit(item, nextAction);
        expect(item._getHtml()).toContain(
            '<a href="zotero://open/library/items/ATTACH12?page=6" rel="noopener noreferrer nofollow">Report.pdf</a>, p. 6)');
        const restored = await undoEdit(item, action);
        expect(restored).toContain('<p>Anchor</p>');
        expect(restored).not.toContain('Report.pdf');
        expect(Zotero.Items.loadDataTypes).toHaveBeenCalledWith([attachment], ['itemData']);
    });

    it('selects instead of opening when the cited attachment has no local file', async () => {
        (Zotero.Libraries as any).userLibraryID = 1;
        (Zotero.Items as any).loadDataTypes = vi.fn().mockResolvedValue(undefined);
        // Mirrors Zotero: resolving the path is what records the file state, and
        // a file this computer does not have resolves to false.
        let fileState: boolean | null = null;
        const attachment = { libraryID: 1, key: 'ATTACH12', parentID: false,
            isAttachment: () => true, isFileAttachment: () => true, isPDFAttachment: () => true,
            getField: () => 'Report.pdf',
            getFilePathAsync: vi.fn(async () => { fileState = false; return false; }),
            fileExistsCached: () => fileState,
            loadDataType: vi.fn().mockResolvedValue(undefined),
        };
        vi.mocked(Zotero.Items.getByLibraryAndKey).mockReturnValue(attachment as any);
        const { item } = await applyEdit({ noteHtml: wrap('<p>Anchor</p>'), oldString: 'Anchor',
            newString: '<citation id="u-ATTACH12" loc="page6"/>',
        });
        expect(attachment.getFilePathAsync).toHaveBeenCalled();
        expect(item._getHtml()).toContain(
            '<a href="zotero://select/library/items/ATTACH12#beaver-pages=6" rel="noopener noreferrer nofollow">Report.pdf</a>, p. 6)');
    });

    it('applies a filename link and can undo without stored undo HTML', async () => {
        const { item, action } = await applyEdit({ noteHtml: wrap('<p>Anchor</p>'), oldString: 'Anchor', newString: tag });
        expect(item._getHtml()).toContain('href="file:///stored/Report.pdf"');
        expect(item._getHtml()).toContain('Report.pdf</a>, p. 6');
        delete (action.result_data as any).undo_new_html;
        delete (action.result_data as any).undo_old_html;
        const restored = await undoEdit(item, action);
        expect(restored).toContain('<p>Anchor</p>');
        expect(restored).not.toContain('Report.pdf');
    });

    it.each(['rewrite', 'append', 'str_replace'])('loads external files for React %s', async (operation) => {
        const item = createMockNoteItem(wrap('<p>Anchor</p>'));
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);
        const action = makeAction(1, 'TESTKEY', 'Anchor', tag);
        (action.proposed_data as any).operation = operation;
        const result = await executeEditNoteOrBatchAction(action);
        expect(item._getHtml()).toContain('href="file:///stored/Report.pdf"');
        expect(item._getHtml()).not.toContain('Attached file ext-');
        expect(result.warnings).toBeUndefined();
    });

    it.each(['rewrite', 'str_replace'])('loads files and reports missing metadata for a React batch %s', async (operation) => {
        vi.mocked(Zotero.Beaver.db.getExternalFileByKey).mockResolvedValue(null);
        const item = createMockNoteItem(wrap('<p>Anchor</p>'));
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);
        const action = makeAction(1, 'TESTKEY', 'Anchor', tag);
        action.action_type = 'edit_note_batch';
        action.proposed_data = { library_id: 1, zotero_key: 'TESTKEY', edits: [
            { index: 0, operation, old_string: 'Anchor', new_string: tag },
        ] } as any;
        const result = await executeEditNoteOrBatchAction(action);
        expect(item._getHtml()).toContain('(Attached file ext-MRDTFYHP, p. 6)');
        expect(result.warnings?.[0]).toContain('no available filename metadata');
    });
});

describe('empty note apply and undo', () => {
    it.each(['append', 'rewrite'] as const)('%s can be undone to an empty body', async (operation) => {
        const { item, action } = await applyEdit({
            noteHtml: '', oldString: '', newString: '<p>First content</p>', operation,
        });
        expect(item._getHtml()).toContain('<p>First content</p>');
        expect(await undoEdit(item, action)).toBe('');
    });
});

describe('empty note batch apply and undo', () => {
    beforeEach(() => {
        Zotero.Libraries.get = vi.fn(() => ({ editable: true })) as any;
    });

    it.each(['append', 'rewrite'] as const)('batch %s restores the empty note on undo', async (operation) => {
        const item = createMockNoteItem('');
        (Zotero.Items.getByLibraryAndKeyAsync as any).mockResolvedValue(item);
        const action = makeAction(1, 'TESTKEY', '', '<p>First content</p>');
        action.action_type = 'edit_note_batch';
        action.proposed_data = {
            library_id: 1, zotero_key: 'TESTKEY',
            edits: [{ index: 0, operation, new_string: '<p>First content</p>' }],
        } as any;
        action.result_data = await executeEditNoteOrBatchAction(action);
        action.status = 'applied';
        expect(item._getHtml()).toContain('<p>First content</p>');
        await undoEditNoteOrBatchAction(action);
        expect(item._getHtml()).toBe('');
    });
});

describe('list inserts undone after the editor re-serializes the note', () => {
    beforeEach(() => { Zotero.Libraries.get = vi.fn(() => ({ editable: true })) as any; });

    async function applyListBatch(note: string, edits: any[], reserialize = true) {
        const item = createMockNoteItem(note);
        resolveNoteAsync(item);
        const action = makeAction(1, 'TESTKEY', '', '');
        action.action_type = 'edit_note_batch';
        action.proposed_data = { library_id: 1, zotero_key: 'TESTKEY', edits } as any;
        action.result_data = await executeEditNoteOrBatchAction(action);
        action.status = 'applied';
        if (reserialize) item._setHtml(normalizeNoteHtml(item._getHtml()));
        invalidateSimplificationCache('1-TESTKEY');
        return { item, action };
    }

    it.each([
        ['a compact anchor', '<li>Second item</li>'],
        ['an anchor as read_note shows it', '<li>\nSecond item\n</li>'],
    ])('inserts an item after an item with %s and undoes exactly', async (_case, oldString) => {
        const { item, action } = await applyListBatch(NOTE_WITH_LIST, [
            { index: 0, operation: 'insert_after', old_string: oldString, new_string: '<li>New item</li>' },
        ]);
        expect(item._getHtml()).toContain('<li>\nSecond item\n</li>\n<li>\nNew item\n</li>\n<li>\nThird item');
        await undoEditNoteOrBatchAction(action);
        expect(stripDataCitationItems(item._getHtml())).toBe(stripDataCitationItems(NOTE_WITH_LIST));
    });

    it('undoes an insertion before a list item and leaves its separator intact', async () => {
        const { item, action } = await applyListBatch(NOTE_WITH_LIST, [
            { index: 0, operation: 'insert_before', old_string: '<li>Second item</li>', new_string: '<li>New item</li>' },
        ]);
        await undoEditNoteOrBatchAction(action);
        expect(item._getHtml()).toBe(NOTE_WITH_LIST);
        await undoEditNoteOrBatchAction(action);
        expect(item._getHtml()).toBe(NOTE_WITH_LIST);
    });

    it.each([
        ['a lone paragraph', '<li><p>New item</p></li>'],
        ['an encoded apostrophe', '<li>Smith&#x27;s item</li>'],
        ['surrounding newlines', '\n<li>New item</li>\n'],
        ['a large item', '<li>' + 'x'.repeat(5001) + '</li>'],
        ['a matching item elsewhere', '<li>First item</li>'],
    ])('restores the original list after saving an insertion with %s', async (_case, newString) => {
        const { item, action } = await applyListBatch(NOTE_WITH_LIST, [
            { index: 0, operation: 'insert_after', old_string: '<li>Second item</li>', new_string: newString },
        ]);
        await undoEditNoteOrBatchAction(action);
        expect(item._getHtml()).toBe(NOTE_WITH_LIST);
    });

    const afterSecond = {
        index: 0, operation: 'insert_after', old_string: '<li>Second item</li>', new_string: '<li>New item</li>',
    };

    it('removes the exact injected whitespace before the editor saves', async () => {
        const { item, action } = await applyListBatch(NOTE_WITH_LIST, [
            { ...afterSecond, new_string: '\n<li>New item</li>\n' },
        ], false);
        await undoEditNoteOrBatchAction(action);
        expect(item._getHtml()).toBe(NOTE_WITH_LIST);
    });

    it('refuses when a complete adjacent item is missing from the recorded context', async () => {
        const longNote = NOTE_WITH_LIST.replace('Third item', 'x'.repeat(220));
        const { item, action } = await applyListBatch(longNote, [afterSecond]);
        item.setNote.mockClear();
        await expect(undoEditNoteOrBatchAction(action)).rejects.toThrow('Cannot undo');
        expect(item.setNote).not.toHaveBeenCalled();
    });

    it.each(['Second item', 'Third item'])('refuses to write when the neighbor "%s" changed', async neighbor => {
        const { item, action } = await applyListBatch(NOTE_WITH_LIST, [afterSecond]);
        item._setHtml(item._getHtml().replace(neighbor, `<strong>${neighbor}</strong>`));
        item.setNote.mockClear();
        await expect(undoEditNoteOrBatchAction(action)).rejects.toThrow('Cannot undo');
        expect(item.setNote).not.toHaveBeenCalled();
    });

    it('preserves changes beyond both neighbors inside the stored contexts', async () => {
        const { item, action } = await applyListBatch(NOTE_WITH_LIST, [afterSecond]);
        const change = (html: string) => html.replace('First item', 'Earlier').replace('After the list.', 'Later.');
        item._setHtml(change(item._getHtml()));
        await undoEditNoteOrBatchAction(action);
        expect(item._getHtml()).toBe(change(NOTE_WITH_LIST));
    });

    it.each([true, false])('refuses two locations with the same neighbors (both inserted: %s)', async both => {
        const { item, action } = await applyListBatch(NOTE_WITH_LIST, [afterSecond]);
        const duplicate = both ? item._getHtml() : NOTE_WITH_LIST;
        item._setHtml(item._getHtml().replace('</ul>', '</ul>\n' + duplicate.match(/<ul>[\s\S]*?<\/ul>/)![0]));
        item.setNote.mockClear();
        await expect(undoEditNoteOrBatchAction(action)).rejects.toThrow('Cannot undo');
        expect(item.setNote).not.toHaveBeenCalled();
    });

    it.each([
        ['insert_after', 'Third item'],
        ['insert_before', 'First item'],
    ])('keeps an identical original neighbor on repeated %s undo', async (operation, neighbor) => {
        const original = NOTE_WITH_LIST.replace(neighbor, `${neighbor}\n</li>\n<li>\n${neighbor}`);
        const { item, action } = await applyListBatch(original, [
            { ...afterSecond, operation, new_string: `<li>${neighbor}</li>` },
        ]);
        await undoEditNoteOrBatchAction(action);
        expect(item._getHtml()).toBe(original);
        item.setNote.mockClear();
        await undoEditNoteOrBatchAction(action);
        expect(item.setNote).not.toHaveBeenCalled();
        expect(item._getHtml()).toBe(original);
    });

    it('replays two list insertions across a decoded entity and tolerates retry', async () => {
        const { item, action } = await applyListBatch(NOTE_WITH_LIST, [
            { ...afterSecond, new_string: '<li>Smith&#x27;s item</li>' },
            { ...afterSecond, index: 1, old_string: '<li>Third item</li>' },
        ]);
        await undoEditNoteOrBatchAction(action);
        expect(item._getHtml()).toBe(NOTE_WITH_LIST);
        await undoEditNoteOrBatchAction(action);
        expect(item._getHtml()).toBe(NOTE_WITH_LIST);
    });

    it('uses the saved citation metadata to match a reserialized inserted item', async () => {
        Zotero.Items.getIDFromLibraryAndKey = vi.fn(() => 43);
        const { item, action } = await applyListBatch(NOTE_WITH_LIST, [
            { ...afterSecond, new_string: '<li>See <citation id="1-NEWCITE" label="NewRef, 2025"/></li>' },
        ]);
        expect(item._getHtml()).toContain('class="citation"');
        await undoEditNoteOrBatchAction(action);
        expect(item._getHtml()).toBe(NOTE_WITH_LIST);
    });

    const paragraph = '<p>Interim review.</p>';
    const note = NOTE_WITH_LIST.replace('<ul>', paragraph + '\n<ul>');
    const deletion = { operation: 'str_replace', old_string: paragraph, new_string: '' };
    const insertion = { operation: 'insert_after', old_string: '<li>Third item</li>', new_string: '<li>New item</li>' };

    it.each([0, 1])('restores the list and nearby deletion with insertion at index %i', async insertionIndex => {
        const edits = insertionIndex === 0 ? [insertion, deletion] : [deletion, insertion];
        const { item, action } = await applyListBatch(note, edits.map((edit, index) => ({ ...edit, index })));
        expect(item._getHtml()).toContain('<li>\nNew item\n</li>');
        expect(item._getHtml()).not.toContain(paragraph);
        await undoEditNoteOrBatchAction(action);
        expect(normalizedStripped(item._getHtml())).toBe(normalizedStripped(note));

        // The original anchors now span a reverted sibling. An unprovable
        // retry must fail before writing a second copy of the paragraph.
        item._setHtml(normalizeNoteHtml(item._getHtml()));
        item.setNote.mockClear();
        await expect(undoEditNoteOrBatchAction(action)).rejects.toThrow('Cannot undo');
        expect(item.setNote).not.toHaveBeenCalled();
    });

    it.each([
        ['edited text', 'New wording'],
        ['edited markup', '<strong>New item</strong>'],
        ['an identical item away from the anchor', 'Edited\n</li>\n<li>\nNew item'],
        ['a duplicate', 'New item\n</li>\n<li>\nNew item'],
        ['a compact duplicate', 'New item\n</li>\n<li>New item</li>\n<li>\nExtra'],
    ])('leaves the whole batch untouched for %s in the saved list', async (_case, replacement) => {
        const { item, action } = await applyListBatch(note, [
            { ...insertion, index: 0 }, { ...deletion, index: 1 },
        ]);
        const changed = item._getHtml().replace('New item', replacement);
        item._setHtml(changed);
        item.setNote.mockClear();
        await expect(undoEditNoteOrBatchAction(action)).rejects.toThrow('Cannot undo');
        expect(item.setNote).not.toHaveBeenCalled();
        expect(item._getHtml()).toBe(changed);
    });
});
