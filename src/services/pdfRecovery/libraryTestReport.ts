import { accountService } from '@beaver/agent-core/transport/clients/accountService';
import { diagnosticInstitution, httpStatus } from '../pdfFetchHistory';
import type { ConnectFailure, LibraryFailure, LibraryFailureDetail, LibraryPageType, LibraryStep } from './library/types';
import type { LibraryLinkKind } from './library/link';

// Fixed public metadata. Never use a tester’s items or include their retrieval history.
export const testCases = [
    { id: 'EL1', publisher: 'ScienceDirect', doi: '10.1016/j.jfineco.2022.12.003', title: 'Open banking: Credit market competition when borrowers own the data', route: 'library' },
    { id: 'WI1', publisher: 'Wiley', doi: '10.1111/jofi.13287', title: 'Front‐Page News: The Effect of News Positioning on Financial Markets', route: 'library' },
    { id: 'SP1', publisher: 'SpringerLink', doi: '10.1007/s11229-023-04363-4', title: 'Deepfakes and trust in technology', route: 'library' },
    { id: 'TF1', publisher: 'Taylor & Francis', doi: '10.1080/01621459.2023.2177546', title: 'Intraday Periodic Volatility Curves', route: 'library' },
    { id: 'OX2', publisher: 'Oxford Academic', doi: '10.1111/j.1467-8624.2010.01564.x', title: 'The Impact of Enhancing Students’ Social and Emotional Learning: A Meta-Analysis of School-Based Universal Interventions', route: 'library' },
    { id: 'SG1', publisher: 'SAGE', doi: '10.1177/00031224231168074', title: 'What Types of Novelty Are Most Disruptive?', route: 'library' },
    { id: 'NT1', publisher: 'Nature', doi: '10.1038/s41586-023-05825-y', title: 'Controlled growth of perovskite layers with volatile alkylammonium chlorides', route: 'library' },
    { id: 'IE1', publisher: 'IEEE Xplore', doi: '10.1109/mcse.2007.55', title: 'Matplotlib: A 2D Graphics Environment', route: 'library' },
    { id: 'AE1', publisher: 'AEA', doi: '10.1257/aer.20240338', title: 'Optimal Monetary Policy during a Cost of Living Crisis', route: 'library' },
    { id: 'SP2', publisher: 'SpringerLink', doi: '10.1007/s11186-008-9067-z', title: 'Approaching adulthood: the maturing of institutional theory', route: 'library' },
    { id: 'OX1', publisher: 'Oxford Academic', doi: '10.1093/qje/qjad025', title: 'Cognitive Uncertainty', route: 'library' },
    { id: 'TF2', publisher: 'Taylor & Francis', doi: '10.1080/1369183x.2010.489381', title: 'Understanding Global Migration: A Social Transformation Perspective', route: 'library' },
    { id: 'EL2', publisher: 'ScienceDirect', doi: '10.1016/j.jfineco.2022.12.001', title: 'Mortgage prepayment, race, and monetary policy', route: 'library' },
    { id: 'SGO2', publisher: 'SAGE', doi: '10.1177/00031224241292352', title: 'Is Meritocracy Not So Bad After All? Educational Expansion and Intergenerational Mobility in 40 Countries', route: 'library' },
    { id: 'MDO1', publisher: 'MDPI', doi: '10.3390/su16198667', title: 'The Impact of Digital Marketing on the Performance of SMEs: An Analytical Study in Light of Modern Digital Transformations', route: 'public' },
    { id: 'FRO1', publisher: 'Frontiers', doi: '10.3389/fpsyg.2024.1330720', title: 'Social support and mental health: the mediating role of perceived stress', route: 'public' },
    { id: 'SPO1', publisher: 'SpringerLink', doi: '10.1007/s11229-024-04723-8', title: 'Large language models and linguistic intentionality', route: 'public' },
    { id: 'IEO1', publisher: 'IEEE Xplore', doi: '10.1109/access.2024.3365742', title: 'A Review on Large Language Models: Architectures, Applications, Taxonomies, Open Issues and Challenges', route: 'public' },
    { id: 'FRO2', publisher: 'Frontiers', doi: '10.3389/fpsyg.2024.1357936', title: 'The impacts of learning motivation, emotional engagement and psychological capital on academic performance in a blended learning university course', route: 'public' },
    { id: 'ELO1', publisher: 'ScienceDirect', doi: '10.1016/j.jfineco.2024.103830', title: 'Trade credit and the stability of supply chains', route: 'public' },
] as const;

export type TestCase = typeof testCases[number];

const hosts = new Set([
    'doi.org', 'linkinghub.elsevier.com', 'www.sciencedirect.com', 'pdf.sciencedirectassets.com',
    'onlinelibrary.wiley.com', 'link.springer.com', 'www.tandfonline.com', 'academic.oup.com',
    'watermark02.silverchair.com', 'journals.sagepub.com', 'www.nature.com', 'ieeexplore.ieee.org',
    'www.aeaweb.org', 'pubs.aeaweb.org', 'www.mdpi.com', 'www.frontiersin.org',
]);

export function testHost(host?: string | null) {
    return host && hosts.has(host) ? host : undefined;
}

interface Step {
    step: LibraryStep | 'menu' | 'response';
    at_ms: number;
    host?: string;
    http_status?: number;
    index?: number;
    count?: number;
}

export interface TestResult {
    case_id: TestCase['id'];
    doi: string;
    route: TestCase['route'];
    outcome: 'pdf' | 'failed' | 'skipped' | 'cancelled';
    elapsed_ms: number;
    reason?: LibraryFailure | 'daily_limit' | 'timeout' | 'error' | 'unavailable' | 'not_enabled' | 'stopped'
        | 'rate_limited' | 'blocked' | 'not_pdf' | 'network_error';
    detail?: LibraryFailureDetail;
    page_type?: LibraryPageType;
    http_status?: number;
    host?: string;
    bytes?: number;
    verification?: 'doi' | 'title' | 'unverified' | 'unreadable';
    steps: Step[];
    truncated: boolean;
}

/** The clock can change during a test: keep to what a report may hold. */
const duration = (ms: number) => Math.min(86_400_000, Math.max(0, ms));

export function elapsed(start: number) {
    return duration(Date.now() - start);
}

/** Capture only known publisher hosts and coarse milestones. Never retain full browser events. */
export function testTrace(paper: TestCase) {
    const start = Date.now();
    const result: TestResult = {
        case_id: paper.id, doi: paper.doi, route: paper.route, outcome: 'failed',
        elapsed_ms: 0, steps: [], truncated: false,
    };
    function record(step: Step['step'], host?: string | null, code?: number, link?: { index: number; count: number }) {
        const known = testHost(host);
        if (step === 'response' && !known) return;
        if (result.steps.length >= 32) {
            result.truncated = true;
            return;
        }
        result.steps.push({ step, at_ms: elapsed(start), host: known, http_status: httpStatus(code),
            index: link?.index, count: link?.count });
    }
    return { result, start, record };
}

// A DOI in the references alone is weak evidence. Compare only the start of the document.
export function matchTestPaper(paper: TestCase, text: string): TestResult['verification'] {
    const opening = text.slice(0, 6000).toLowerCase().split(/^[^a-z\r\n]*(?:references|bibliography)\b/m, 1)[0];
    const flattened = (value: string) => value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');
    const title = flattened(opening).includes(flattened(paper.title));
    const dois = opening.match(/10\.\d{4,9}\/[-._;()/:a-z0-9]+/g) ?? [];
    const first = dois[0]?.replace(/[.,;:)]+$/, '');
    if (first) return first === paper.doi ? 'doi' : 'unverified';
    return title ? 'title' : 'unverified';
}

interface Report { run_id: string; method: LibraryLinkKind; institution?: string }

async function send<Run extends Report>(path: string, run: Run, account: string, current: () => boolean): Promise<boolean> {
    if (!current()) return false;
    try {
        const response = await accountService.post<{ accepted: boolean }>(path, {
            ...run, version: 1, institution: diagnosticInstitution(run.institution),
            plugin_version: Zotero.Beaver.pluginVersion, zotero_major: parseInt(Zotero.version, 10),
            platform: Zotero.isMac ? 'mac' : Zotero.isWin ? 'windows' : Zotero.isLinux ? 'linux' : 'other',
        }, {
            expectedAccountId: account, singleAttempt: true, privateErrors: true, sensitiveResponse: true,
            timeoutMs: 15_000,
            assertDispatch: () => { if (!current()) throw Error('Library report ended'); },
        });
        return response.accepted === true;
    } catch {
        return false;
    }
}

export async function sendTestReport(run: Report & {
    results: TestResult[]; state: 'completed' | 'stopped'; elapsed_ms: number; remaining_start: number; remaining_end: number;
}, account: string, current: () => boolean): Promise<boolean> {
    return run.results.length > 0 && send('/api/v1/account/library-access-test', run, account, current);
}

/** Report a Connect that failed: how each publisher's sign-in ended, without any address. */
export function sendConnectReport(run: Report & ConnectFailure, account: string, current: () => boolean): Promise<boolean> {
    const trials = run.trials.map(trial => ({ ...trial, elapsed_ms: duration(trial.elapsed_ms), http_status: httpStatus(trial.http_status) }));
    return send('/api/v1/account/library-connect-report', { ...run, trials }, account, current);
}
