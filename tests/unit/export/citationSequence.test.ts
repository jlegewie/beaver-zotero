import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/utils/prefs', () => ({ getPref: vi.fn(() => undefined), setPref: vi.fn() }));

import { CitationService } from '../../../src/services/CitationService';

/** A citeproc stand-in that records what it is asked to format. */
function stubEngine(format: string, calls: any[]) {
    const engine: any = {
        opt: { class: 'note' },
        sys: { retrieveItem: vi.fn((id: number) => ({ id, type: 'book', title: `Library ${id}` })) },
        rebuildProcessorState: vi.fn((citations: any[]) => {
            calls.push({ format, citations, retrieved: citations.flatMap((c: any) => c.citationItems.map((i: any) => engine.sys.retrieveItem(i.id))) });
            return citations.map((c: any) => [c.citationID, c.properties.noteIndex, `${format}:${c.citationItems.map((i: any) => i.id).join('+')}`]);
        }),
        makeBibliography: vi.fn(() => [{ hangingindent: 1, linespacing: 2, entryspacing: 0 }, ['<div class="csl-entry">E</div>']]),
    };
    return engine;
}

describe('CitationService.formatCitationSequence', () => {
    const calls: any[] = [];
    const style = { styleID: 'http://www.zotero.org/styles/test', class: 'note', hasBibliography: true, getCiteProc: vi.fn((_locale: string, format: string) => stubEngine(format, calls)) };

    beforeEach(() => {
        vi.clearAllMocks();
        calls.length = 0;
        (Zotero as any).Styles = { get: vi.fn((id: string) => (id === style.styleID ? style : null)) };
        (Zotero as any).Cite = { getBibliographyFormatParameters: vi.fn(() => ({ indent: 720, firstLineIndent: -720, lineSpacing: 480, entrySpacing: 0, tabStops: [] })) };
    });

    it('formats all clusters as one sequence, serving embedded items to the processor', () => {
        const service = new CitationService({ log: vi.fn() });
        const result = service.formatCitationSequence({
            styleId: style.styleID,
            locale: 'de-DE',
            clusters: [
                { items: [{ id: 1, locator: '3' }], noteIndex: 1 },
                { items: [], noteIndex: 0 },
                { items: [{ id: 'beaver-external-W1' }, { id: 1 }], noteIndex: 2 },
            ],
            embeddedItems: { 'beaver-external-W1': { type: 'article', title: 'External' } },
        });

        const html = calls.find(call => call.format === 'html');
        expect(html.citations).toEqual([
            { citationID: 'c0', citationItems: [{ id: 1, locator: '3', label: 'page' }], properties: { noteIndex: 1 } },
            { citationID: 'c2', citationItems: [{ id: 'beaver-external-W1' }, { id: 1 }], properties: { noteIndex: 2 } },
        ]);
        expect(html.retrieved).toContainEqual({ type: 'article', title: 'External', id: 'beaver-external-W1' });
        expect(result.clusters).toEqual([
            { html: 'html:1', rtf: 'rtf:1' },
            null,
            { html: 'html:beaver-external-W1+1', rtf: 'rtf:beaver-external-W1+1' },
        ]);
        expect(result.styleClass).toBe('note');
        expect(result.locale).toBe('de-DE');
        expect(Object.keys(result.itemData).sort()).toEqual(['1', 'beaver-external-W1']);
        expect(result.bibliography?.entries).toEqual(['<div class="csl-entry">E</div>']);
        expect(result.bibliography?.layout.indent).toBe(720);
    });

    it('passes an explicit empty locale to both engines without substituting an export preference', () => {
        const result = new CitationService({ log: vi.fn() }).formatCitationSequence({
            styleId: style.styleID, locale: '', clusters: [], embeddedItems: {},
        });
        expect(style.getCiteProc.mock.calls.map(call => call[0])).toEqual(['', '']);
        expect(result.locale).toBe('');
    });

    it('refuses invalid or conflicting engine classes', () => {
        const request = { styleId: style.styleID, clusters: [], embeddedItems: {} };
        for (const classes of [['unknown', 'unknown'], ['note', 'in-text']]) {
            for (const value of classes) {
                style.getCiteProc.mockReturnValueOnce({ ...stubEngine('html', calls), opt: { class: value } });
            }
            expect(() => new CitationService({ log: vi.fn() }).formatCitationSequence(request)).toThrow('style class');
        }
    });

    it('leaves nothing in the engines that Zotero 7 keeps', () => {
        const cachedStyle = { ...style, _cachedEngines: new Map(), getCiteProc: vi.fn(function (this: any, _locale: string, format: string, _abbreviate: unknown) {
            if (!this._cachedEngines.has(format)) this._cachedEngines.set(format, stubEngine(format, calls));
            return this._cachedEngines.get(format);
        }) };
        (Zotero as any).Styles = { get: vi.fn(() => cachedStyle) };
        new CitationService({ log: vi.fn() }).formatCitationSequence({
            styleId: style.styleID,
            clusters: [{ items: [{ id: 'beaver-external-W1' }], noteIndex: 1 }],
            embeddedItems: { 'beaver-external-W1': { type: 'article', title: 'External' } },
        });
        expect(calls[0].retrieved).toContainEqual({ type: 'article', title: 'External', id: 'beaver-external-W1' });
        expect(cachedStyle._cachedEngines.size).toBe(0);
        // Zotero 7 reads the journal-abbreviation preference as a boolean.
        expect(typeof cachedStyle.getCiteProc.mock.calls[0][2]).toBe('boolean');
    });

    it('uses the document settings instead of the preferences', () => {
        const engine = stubEngine('html', calls);
        const extensions = engine.opt.development_extensions = { wrap_url_and_doi: true };
        const during: boolean[] = [];
        const rebuild = engine.rebuildProcessorState;
        engine.rebuildProcessorState = (citations: any[]) => { during.push(extensions.wrap_url_and_doi); return rebuild(citations); };
        const cachedStyle = { ...style, getCiteProc: vi.fn((..._args: unknown[]) => engine) };
        (Zotero as any).Styles = { get: vi.fn(() => cachedStyle) };
        new CitationService({ log: vi.fn() }).formatCitationSequence({
            styleId: style.styleID, automaticJournalAbbreviations: true, plainLinks: true, bibliography: false,
            clusters: [{ items: [{ id: 1 }], noteIndex: 0, unsorted: true }], embeddedItems: {},
        });
        expect(cachedStyle.getCiteProc.mock.calls[0][2]).toBe(true);
        expect(during).toEqual([false, false]);
        expect(engine.makeBibliography).not.toHaveBeenCalled();
        expect(calls[0].citations[0].properties).toEqual({ noteIndex: 0, unsorted: true });
    });

    it('falls back to the default style when the requested one is not installed', () => {
        const service = new CitationService({ log: vi.fn() });
        expect(service.resolveStyle('http://www.zotero.org/styles/missing').style).toBeNull();
        expect(Zotero.Styles.get).toHaveBeenCalledWith('http://www.zotero.org/styles/chicago-author-date');
    });
});
