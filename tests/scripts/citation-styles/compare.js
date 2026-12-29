/* global Zotero */
import { citationItemData } from '@beaver/agent-core/protocol/prepareCitation';
import { CitationService } from '../../../src/services/CitationService';
import { handlePrepareCitationRequest } from '../../../src/services/agentDataProvider/handlePrepareCitationRequest';

const base = 'http://www.zotero.org/styles/';
const works = ['Basin', 'Canopy', 'Dunes', 'North', 'Hills', 'Ocean'].map((title, i) => ({
    type: i === 2 ? 'article-journal' : 'book', title, author: [{ family: i < 2 ? 'Aster' : title, given: 'Iris' }],
    issued: { 'date-parts': [[i < 2 ? 2024 : 2000 + i]] }, publisher: 'Example Press', language: 'en',
    abstract: 'Excluded', note: 'Private', keyword: 'Excluded',
}));
Object.assign(works[2], {
    title: 'A “quoted” title: CO<sub>2</sub> & water', 'container-title': 'Studies', page: '13-25',
    DOI: '10.0000/example', author: works.map(w => w.author[0]),
});
Object.assign(works[3], { URL: 'https://example.org/test?a=1&b=2', accessed: { 'date-parts': [[2026, 3, 2]] } });
const groups = [[0], [0], [0], [1], [0, 1], [0, 1, 2, 3], [2], [2], [3], [4, 5], [0]];
const settings = ['', 'en-US', 'en-GB', 'de-DE', 'fr-FR', 'es-ES', 'sr-Cyrl-RS'];

// The integration's Refresh path, with synthetic fields and no word processor.
async function refresh(params, fullWorks = works) {
    const session = new Zotero.Integration.Session({}, { outputFormat: 'rtf' });
    try {
        await session.setData({ style: { styleID: params.style_id, locale: params.locale },
            prefs: { automaticJournalAbbreviations: params.abbreviate } });
        session.embeddedItems = JSON.parse(JSON.stringify(fullWorks));
        for (const [i, cluster] of params.clusters.entries()) {
            const citation = {
                properties: { noteIndex: cluster.note_index }, citationID: 'id' + i,
                citationItems: cluster.items.map(({ work, ...item }) => ({ ...item, id: session.sessionID + '/' + work })),
            };
            // The integration calls toSource for debugging. Exclude the synthetic payload.
            Object.defineProperty(citation, 'toSource', { value: () => '' });
            session.citationsByIndex[i] = { ...citation, toJSON: () => citation };
            session.newIndices[i] = true;
        }
        await session._updateCitations();
        return Object.values(session.citationsByIndex).map(c => c.text);
    } finally {
        delete Zotero.Integration.sessions[session.sessionID];
    }
}

// Decode citeproc's inline RTF independently of the provider's HTML reader.
function matchesRuns({ rtf, segments }) {
    let active = new Set(), stack = [], pos = 0;
    const expected = segments.flatMap(s => s.text.split('').map(c => c + s.formats.join(',')));
    const tokens = /\\uc0\\u(\d+)\{\}|\\(i0?|b0?|scaps0?|super|sub|nosupersub)(?:\{\}| )|\\([{}\\])|./g;
    for (const [part, number, format, literal] of rtf.matchAll(tokens)) {
        if (part === '{') stack.push(new Set(active));
        else if (part === '}') active = stack.pop();
        else if (format === 'nosupersub') { active.delete('sup'); active.delete('sub'); }
        else if (format === 'scaps') active.add('smallCaps');
        else if (format === 'scaps0') active.delete('smallCaps');
        else if (format?.endsWith('0')) active.delete(format[0]);
        else if (format) active.add(format === 'super' ? 'sup' : format);
        else if (part === '\\' || expected[pos++] !== (number ? String.fromCharCode(+number) : literal ?? part)
            + ['b', 'i', 'sup', 'sub', 'smallCaps'].filter(f => active.has(f)).join(',')) return false;
    }
    return !stack.length && pos === expected.length;
}

function request(style_id, locale) {
    const style = Zotero.Styles.get(style_id);
    const note = (style?.source ? Zotero.Styles.get(style.source) : style)?.class === 'note';
    return {
        account_id: 'test', request_id: 'test',
        params: {
            local_user_key: Zotero.Users.getLocalUserKey(), style_id, locale, abbreviate: false,
            works: works.map(w => ({ itemData: citationItemData(w) })),
            clusters: groups.map((group, i) => ({
                note_index: note ? i + 1 : 0,
                items: group.map(work => ({ work, ...i === 2 && { label: 'page', locator: '4-6' },
                    ...i === 10 && { label: 'chapter', locator: '7' } })),
            })),
            targets: groups.map((_, i) => i),
        },
    };
}

export async function run({ profile, data, port, names }) {
    if (Zotero.Profile.dir !== profile || Zotero.DataDirectory.dir !== data || Zotero.Server.port !== port
        || port === 23119 || Zotero.Users.getCurrentUserID() || Zotero.Prefs.get('sync.autoSync') !== false
        || !Zotero.Prefs.get('extensions.zoteroMacWordIntegration.skipInstallation', true)) return { failed: 'isolation' };
    await Zotero.Styles.init();
    Zotero.Beaver = {
        account: { getGeneration: () => 1, getSnapshot: () => ({ generation: 1, scopeReady: true,
            session: { user: { id: 'test' } }, data: { profile: { user_id: 'test' } } }) },
        citationService: new CitationService({ log() {} }),
    };
    const rows = [];
    let failed = 0;
    for (const name of names) {
        for (const locale of settings) {
            const row = { name, locale };
            rows.push(row);
            try {
                const req = request(base + name, locale);
                const result = await handlePrepareCitationRequest(req);
                if (!result.data) { row.error = result.error_code; failed++; continue; }
                const reference = await refresh(req.params);
                const labels = result.data.citations;
                row.total = labels.length;
                row.fixed = Zotero.Styles.get(base + name).locale || '';
                row.superscript = labels.filter(c => c.segments.some(s => s.formats.includes('sup'))).length;
                row.smallCaps = labels.filter(c => c.segments.some(s => s.formats.includes('smallCaps'))).length;
                if (name === 'comparison-small-caps' && row.smallCaps !== groups.length) failed++;
                row.linkText = labels.filter(c => /example[.]org|10[.]0000/.test(c.plain)).length;
                row.quotes = labels.filter(c => /[“”‘’«»]/.test(c.plain)).length;
                row.yearSuffix = labels.filter(c => /2024[a-z]/.test(c.plain)).length;
                row.ibid = labels.filter(c => /\bibid/i.test(c.plain)).length;
                row.etAl = labels.filter(c => /et al/i.test(c.plain)).length;
                row.range = labels.filter(c => /1[-–]4/.test(c.plain)).length;
                row.rtf = labels.filter((c, i) => c.rtf === reference[i]).length;
                row.runs = labels.filter(matchesRuns).length;
                row.styled = labels.filter(c => c.segments.some(s => s.formats.length)).length;
                if (row.rtf !== groups.length || row.runs !== groups.length || result.data.locale !== locale) failed++;
            } catch {
                row.error = 'comparison_failed';
                failed++;
            }
        }
    }
    const refusals = [];
    for (const [name, locale, expected] of [
        ['comparison-private', '', 'unsupported_format'],
        ['comparison-missing', '', 'style_unavailable'], ['vancouver-brackets', '', 'style_unavailable'],
        ['comparison-no-parent', '', 'style_unavailable'], ['apa', 'zz-ZZ', 'locale_unavailable'],
    ]) {
        const result = await handlePrepareCitationRequest(request(base + name, locale));
        refusals.push({ name, locale, code: result.error_code });
        if (result.error_code !== expected) failed++;
    }
    const subsequent = [];
    for (const name of ['american-sociological-association', 'apa-6th-edition']) {
        const req = request(base + name, 'en-US');
        const full = [{ ...works[2], author: works.slice(3).map(w => w.author[0]) }];
        req.params.works = [{ itemData: citationItemData(full[0]) }];
        req.params.clusters = req.params.clusters.slice(0, 2);
        req.params.targets = [0, 1];
        const result = await handlePrepareCitationRequest(req);
        const reference = await refresh(req.params, full);
        const labels = result.data?.citations;
        const matched = labels?.length === 2 && labels.every((c, i) => c.rtf === reference[i] && matchesRuns(c))
            && !/et al/i.test(labels[0].plain) && /et al/i.test(labels[1].plain);
        subsequent.push({ name, matched });
        if (!matched) failed++;
    }
    return { version: Zotero.version, failed, rows, refusals, subsequent };
}
