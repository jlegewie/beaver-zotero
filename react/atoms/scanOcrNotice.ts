/**
 * The composer notice for a scanned PDF OCR didn't read, when the user can
 * change why: OCR is turned off (offer to turn it on) or isn't in the user's
 * plan (point to the plans, only for scans within the OCR page limit).
 *
 * Scans come from two places: the files attached to the message being
 * written, and the reads of this chat's runs that found a scan without OCR
 * (reported by the run session, see `scanReadWithoutOcr`). The notice shows at
 * most once per interval per kind (`SCAN_OCR_NOTICE_INTERVAL_MS`), timed from
 * when it was shown, and then stays in its chat until closed.
 */

import { atom } from 'jotai';
import { activeRunAtom, threadRunIdsAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import type { ScanReadWithoutOcr } from '../../src/services/agentRuns/runViewer';
import { getPref, setPref } from '../../src/utils/prefs';
import { getDisplayNameFromItem } from '../utils/sourceUtils';
import { hasCreditPlanAtom, ocrMaxPagesAtom, ocrOnReadStateAtom, type OcrOnReadState } from './profile';
import { itemValidationResultsAtom, type ItemValidationState } from './itemValidation';
import { currentMessageItemsAtom, currentReaderAttachmentAtom, messageItemDataRevisionAtom, stagedReaderActionContextAtom } from './messageComposition';
import { filesOf } from './featureCredits';
import { preferencesRevisionAtom } from './preferences';
import { threadNavigationSeqAtom } from './threadNavigation';

export type ScanOcrNoticeKind = 'turn_on' | 'plans';

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long after a notice is shown before it may show again. */
export const SCAN_OCR_NOTICE_INTERVAL_MS: Record<ScanOcrNoticeKind, number> = {
    turn_on: 7 * DAY_MS,
    plans: 30 * DAY_MS,
};

/** A scan OCR didn't read, as the notice sees it. */
export interface ScanSighting {
    /** `libraryId-key` of the attachment (or the paper a read named). */
    key: string;
    reason: 'off' | 'not_available';
    pageCount: number | null;
    /** The paper's display name, resolved lazily. */
    name: () => string | null;
}

export interface ScanOcrNotice {
    kind: ScanOcrNoticeKind;
    /** Distinct scans the notice is about. */
    count: number;
    /** The first scan's paper name, when it could be resolved. */
    name: string | null;
}

/**
 * The notice the account could get: `turn_on` while OCR is included and
 * turned off; `plans` while OCR is offered and the user has no plan.
 */
export function scanOcrNoticeKind(input: {
    ocrState: OcrOnReadState;
    hasPlan: boolean;
    ocrMaxPages: number | null;
}): ScanOcrNoticeKind | null {
    if (input.ocrState === 'needs_consent') return 'turn_on';
    if (input.ocrState === 'unavailable' && !input.hasPlan && input.ocrMaxPages !== null) return 'plans';
    return null;
}

/**
 * The notice of this kind these scans call for: `turn_on` for scans OCR is
 * off for, `plans` for scans within the OCR page limit, which a plan would
 * let Beaver read.
 */
export function pickScanOcrNotice(
    kind: ScanOcrNoticeKind,
    scans: ScanSighting[],
    ocrMaxPages: number | null,
): ScanOcrNotice | null {
    const matching = scans.filter((scan) => kind === 'turn_on'
        ? scan.reason === 'off'
        : scan.reason === 'not_available' && scan.pageCount !== null && ocrMaxPages !== null && scan.pageCount <= ocrMaxPages);
    const distinct = [...new Map(matching.map((scan) => [scan.key, scan])).values()];
    if (distinct.length === 0) return null;
    return { kind, count: distinct.length, name: distinct[0].name() };
}

// --- Scans the chat's runs read ---------------------------------------------

const MAX_RECORDED_READS = 50;

/** Scans this window's runs read without OCR, newest last. */
export const scanReadsWithoutOcrAtom = atom<ScanReadWithoutOcr[]>([]);

/** Record a scan a run read without OCR (once per run and attachment). */
export const recordScanReadWithoutOcrAtom = atom(null, (get, set, scan: ScanReadWithoutOcr) => {
    const reads = get(scanReadsWithoutOcrAtom);
    const seen = reads.some((read) => read.runId === scan.runId
        && read.libraryId === scan.libraryId && read.zoteroKey === scan.zoteroKey);
    if (seen) return;
    set(scanReadsWithoutOcrAtom, [...reads, scan].slice(-MAX_RECORDED_READS));
});

function itemName(libraryId: number, key: string): () => string | null {
    return () => {
        try {
            const item = Zotero.Items.getByLibraryAndKey(libraryId, key);
            if (!item) return null;
            return getDisplayNameFromItem(item.parentItem ?? item) || null;
        } catch {
            return null;
        }
    };
}

/** Scans among these items' files, from the input's readability check of each file. */
function scanSightingsOf(items: Zotero.Item[], validations: Map<string, ItemValidationState>): ScanSighting[] {
    const sightings: ScanSighting[] = [];
    for (const item of items) {
        for (const file of filesOf(item)) {
            const key = `${file.libraryID}-${file.key}`;
            const validation = validations.get(key);
            if (!validation || validation.state === 'checking' || validation.isValidating) continue;
            if (validation.statusCode !== 'pdf_needs_ocr') continue;
            const reason = validation.attachmentInfo?.ocr_reason;
            if (reason !== 'off' && reason !== 'not_available') continue;
            sightings.push({
                key,
                reason,
                pageCount: validation.pageCount ?? validation.attachmentInfo?.page_count ?? null,
                name: itemName(file.libraryID, file.key),
            });
        }
    }
    return sightings;
}

/** The active run's prompt: the same object while its response streams. */
const activePromptAtom = atom((get) => get(activeRunAtom)?.user_prompt ?? null);

/**
 * Scans of this chat: those its runs read without OCR, and those attached to
 * its sent messages (a run may only view a scan's pages, reading none).
 */
const chatScanSightingsAtom = atom<ScanSighting[]>((get) => {
    // Run ids, not runs: stable while a response streams.
    const runIds = new Set(get(threadRunIdsAtom));
    const reads = get(scanReadsWithoutOcrAtom)
        .filter((read) => read.runId !== null && runIds.has(read.runId))
        .map((read) => ({
            key: `${read.libraryId}-${read.zoteroKey}`,
            reason: read.reason,
            pageCount: read.pageCount,
            name: itemName(read.libraryId, read.zoteroKey),
        }));
    const prompts = [...get(threadRunsAtom).map((run) => run.user_prompt), get(activePromptAtom)];
    const sent: Zotero.Item[] = [];
    for (const prompt of prompts) {
        for (const attachment of prompt?.attachments ?? []) {
            if (attachment.type !== 'source' && attachment.type !== 'item') continue;
            const item = Zotero.Items.getByLibraryAndKey(attachment.library_id, attachment.zotero_key);
            if (item) sent.push(item);
        }
    }
    return [...reads, ...scanSightingsOf(sent, get(itemValidationResultsAtom))];
});

/** Scans among the files attached to the message being written. */
const attachedScanSightingsAtom = atom<ScanSighting[]>((get) => {
    get(messageItemDataRevisionAtom);
    // A staged reader action replaces the open reader's file, as in the composer and the sent message.
    const reader = get(stagedReaderActionContextAtom) ? null : get(currentReaderAttachmentAtom);
    const items = [...get(currentMessageItemsAtom), ...(reader ? [reader] : [])];
    return scanSightingsOf(items, get(itemValidationResultsAtom));
});

// --- When it shows ------------------------------------------------------------

type ShownAt = Partial<Record<ScanOcrNoticeKind, string>>;

function readShownAt(): ShownAt {
    try {
        const parsed = JSON.parse(getPref('scanOcrNoticeShownAt') || '{}');
        return parsed && typeof parsed === 'object' ? parsed as ShownAt : {};
    } catch {
        return {};
    }
}

/** Whether a notice of this kind may show now: never shown, or shown longer than its interval ago. */
export function isScanOcrNoticeDue(kind: ScanOcrNoticeKind, now = Date.now()): boolean {
    const shownAt = Date.parse(readShownAt()[kind] ?? '');
    return Number.isNaN(shownAt) || now - shownAt >= SCAN_OCR_NOTICE_INTERVAL_MS[kind];
}

/** The notice shown in this window: its kind, its chat, and whether it was closed. */
interface ShownNotice {
    kind: ScanOcrNoticeKind;
    /** The chat navigation it was shown in (`threadNavigationSeqAtom`), which saving a new chat keeps. */
    navigation: number;
    dismissed: boolean;
}

const isShownHere = (shown: ShownNotice | null, kind: ScanOcrNoticeKind, navigation: number): shown is ShownNotice =>
    shown?.kind === kind && shown.navigation === navigation;

const shownScanOcrNoticeAtom = atom<ShownNotice | null>(null);

/**
 * The notice to show in the composer: while this chat has a scan it applies
 * to, once its interval has passed, and then for the rest of this chat unless
 * closed. Leaving the chat ends it; it isn't kept once its scan is gone (sent
 * or removed), nor once the account can't get its kind (OCR turned on, a plan
 * bought).
 */
export const scanOcrNoticeAtom = atom<ScanOcrNotice | null>((get) => {
    get(preferencesRevisionAtom);
    const ocrMaxPages = get(ocrMaxPagesAtom);
    const kind = scanOcrNoticeKind({ ocrState: get(ocrOnReadStateAtom), hasPlan: get(hasCreditPlanAtom), ocrMaxPages });
    if (!kind) return null;
    const candidate = pickScanOcrNotice(kind, [...get(attachedScanSightingsAtom), ...get(chatScanSightingsAtom)], ocrMaxPages);
    if (!candidate) return null;
    const shown = get(shownScanOcrNoticeAtom);
    if (isShownHere(shown, kind, get(threadNavigationSeqAtom))) return shown.dismissed ? null : candidate;
    return isScanOcrNoticeDue(kind) ? candidate : null;
});

/**
 * Mark the notice shown: starts its interval. Called once the composer
 * displays it, so a notice hidden behind another band doesn't use it up.
 * `navigation` is the chat it was displayed in; a call that arrives after
 * the user left that chat is ignored.
 */
export const markScanOcrNoticeShownAtom = atom(null, (get, set, kind: ScanOcrNoticeKind, navigation: number) => {
    if (navigation !== get(threadNavigationSeqAtom)) return;
    if (isShownHere(get(shownScanOcrNoticeAtom), kind, navigation)) return;
    // A notice still on screen as the user leaves its chat reports the new
    // chat; it isn't shown there unless due.
    if (!isScanOcrNoticeDue(kind)) return;
    setPref('scanOcrNoticeShownAt', JSON.stringify({ ...readShownAt(), [kind]: new Date().toISOString() }));
    set(shownScanOcrNoticeAtom, { kind, navigation, dismissed: false });
});

/** Close the notice in this chat. */
export const dismissScanOcrNoticeAtom = atom(null, (get, set) => {
    const shown = get(shownScanOcrNoticeAtom);
    if (shown) set(shownScanOcrNoticeAtom, { ...shown, dismissed: true });
});

/** Set when the user asks to turn OCR on from the notice: shows the OCR consent card. */
export const ocrConsentRequestedAtom = atom(false);
