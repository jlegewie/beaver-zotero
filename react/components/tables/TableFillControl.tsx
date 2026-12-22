import React from 'react';
import type { TableSpec } from '@beaver/agent-core/layouts/table';
import { cellsToFill, pendingWork, retryableFailedRows } from '@beaver/agent-core/layouts/tableFill';
import {
    TABLE_FILL_CHANGED_EVENT,
    type TableFillJobSnapshot,
    type TableFillPlanSummary,
    type TableFillScope,
} from '@beaver/agent-core/protocol/tableFillProtocol';
import {
    balanceShortfall,
    creditsActionLabel,
    FILL_BY_HAND_NOTE,
    fillPartLabel,
    fillActionLabel,
    fillButtonLabel,
    fillButtonRows,
    creditsText,
    hasNoCredits,
    NO_CREDITS_NOTICE,
    pendingLines,
    planSourcesLine,
    planTitle,
    pricingSentence,
    refillNotice,
    resultNeedsAttention,
    resultText,
    runningLabel,
    shownStop,
    showsRefillNotice,
    trialWithinBalance,
    timeLeftText,
} from '@beaver/agent-core/run-state/tableFillCopy';
import { ArrowDownIcon, CancelIcon, Icon, InformationCircleIcon, PlayIcon, SecurityWarningIcon, Spinner, StopIcon } from '@beaver/agent-ui/icons';
import Button from '@beaver/agent-ui/primitives/Button';
import { isImeKeyEvent } from '@beaver/agent-ui/primitives/ime';
import MenuButton from '@beaver/agent-ui/primitives/MenuButton';
import type { MenuItem } from '@beaver/agent-ui/primitives/ContextMenu';
import type { TableRef } from '../../../src/services/artifacts/tableItemIdentity';
import { getWindowRuntime } from '../../runtime/windowRuntime';
import { openPreferencesWindow } from '../../ui/openPreferencesWindow';
import { useAtom } from 'jotai';
import { tableNoCreditsNoticeDismissedAtom } from '../../atoms/preferences';
import { useAccountCreditBalance, useCreditBalance, useRefreshBalanceOnFocus } from './card/TableCardCost';

/** Opens Plan & Usage, where credits are bought. */
function openBilling(): void {
    openPreferencesWindow('billing');
}

/**
 * The table's fill job as the tab shows it: the running job, else the last
 * finished one still kept by the plugin (its result banner). Follows the
 * job's published snapshots; nothing polls.
 */
export function useTableFillJob(tableRef: TableRef): TableFillJobSnapshot | null {
    const [job, setJob] = React.useState<TableFillJobSnapshot | null>(
        () => Zotero.Beaver.tableFills?.jobForTable(tableRef) ?? null,
    );
    React.useEffect(() => {
        setJob(Zotero.Beaver.tableFills?.jobForTable(tableRef) ?? null);
        return Zotero.Beaver.runtime.subscribeWindow(
            getWindowRuntime(),
            TABLE_FILL_CHANGED_EVENT,
            (snapshot: TableFillJobSnapshot) => {
                if (snapshot?.table?.libraryID === tableRef.libraryID && snapshot.table.key === tableRef.key) {
                    setJob(snapshot);
                }
            },
        );
    }, [tableRef.libraryID, tableRef.key]);
    return job;
}

type Popover =
    | { scope: TableFillScope; state: 'planning' }
    | {
          scope: TableFillScope;
          state: 'ready' | 'starting';
          plan: TableFillPlanSummary;
          error?: string;
          /** Starting only the first rows of the plan shown: the five-row trial, or the rows the balance pays for. */
          part?: 'trial' | 'affordable';
      }
    | { scope: TableFillScope; state: 'error'; message: string };

export interface TableFillButtonProps {
    tableRef: TableRef;
    table: TableSpec;
    job: TableFillJobSnapshot | null;
    /** Rows answered from title and abstract whose item gained a document. */
    improvableRows: ReadonlySet<string>;
    /** Why the table cannot be filled (a read-only library); disables the control. */
    disabledReason?: string;
    /** The rows selected in the table, for "Fill selected rows". */
    selectedRowIds?: string[];
}

/**
 * Shows a plan in the Fill popover, asked for from elsewhere in the tab
 * (Refill row, Fill this column, the selection bar's Fill).
 */
export interface TableFillButtonHandle {
    /** Resolves once the plan is shown (or refused). */
    openPlan(scope: TableFillScope): Promise<void>;
}

/** The five-row trial's size. */
export const TRIAL_ROWS = 5;

const EMPTY_ROWS: string[] = [];

/**
 * The Fill split button of the table tab.
 *
 * Idle, it counts the table's new and stale work ("Fill 46 rows"), or reads
 * "Fill", muted, when everything is up to date; rows that only need a retry
 * are offered in its menu but do not light it. A click plans the fill in the
 * plugin and shows the plan in a popover: how many items, the exact cost (the
 * price per item on hover), what changed, where the answers come from, and a
 * warning when the balance falls short, with "Fill first N" (the rows it pays
 * for) and a way to credits. "Fill N" starts exactly that plan; "Try 5 first"
 * plans and starts the five-row trial in one step. A balance that cannot pay
 * for one item offers "Get credits" instead of Fill. While a job runs it is
 * the Stop button.
 */
export const TableFillButton = React.forwardRef<TableFillButtonHandle, TableFillButtonProps>(function TableFillButton(
    { tableRef, table, job, improvableRows, disabledReason, selectedRowIds = EMPTY_ROWS },
    ref,
): React.ReactElement {
    const [popover, setPopover] = React.useState<Popover | null>(null);
    const wrapRef = React.useRef<HTMLDivElement>(null);
    const request = React.useRef(0);
    const pending = React.useMemo(() => pendingWork(table), [table]);
    const retryRows = React.useMemo(() => retryableFailedRows(table).length, [table]);
    const alsoPending = React.useMemo(() => {
        if (!improvableRows.size) return 0;
        const selected = new Set(cellsToFill(table).map(([row]) => row));
        return [...improvableRows].filter((row) => selected.has(row)).length;
    }, [table, improvableRows]);
    const rows = fillButtonRows(pending, improvableRows.size, alsoPending);
    // Columns with any answer, so the plan can tell a new column from empty cells.
    const answeredColumns = React.useMemo(
        () => new Set(table.columns.filter((c) => table.rows.some((r) => r.cells[c.id] !== undefined)).map((c) => c.id)),
        [table],
    );
    const running = job != null && job.state !== 'done';

    const close = React.useCallback(() => {
        request.current += 1;
        setPopover(null);
    }, []);

    // A click outside the popover, or Escape, closes it.
    React.useEffect(() => {
        if (!popover) return;
        const doc = wrapRef.current?.ownerDocument;
        if (!doc) return;
        const onPointer = (event: Event) => {
            if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) close();
        };
        const onKey = (event: KeyboardEvent) => {
            // A composing IME owns Escape: it dismisses the candidate list.
            if (event.key === 'Escape' && !isImeKeyEvent(event)) {
                event.stopPropagation();
                close();
            }
        };
        doc.addEventListener('mousedown', onPointer, true);
        doc.addEventListener('keydown', onKey, true);
        return () => {
            doc.removeEventListener('mousedown', onPointer, true);
            doc.removeEventListener('keydown', onKey, true);
        };
    }, [popover != null, close]);

    // A fill that starts elsewhere (chat, another window) closes the popover.
    React.useEffect(() => {
        if (running) close();
    }, [running, close]);

    const openPlan = React.useCallback(
        async (scope: TableFillScope) => {
            const fills = Zotero.Beaver.tableFills;
            const mine = ++request.current;
            if (!fills) {
                setPopover({ scope, state: 'error', message: 'Filling is not available. Reload Beaver and try again.' });
                return;
            }
            setPopover({ scope, state: 'planning' });
            try {
                const planned = await fills.plan(tableRef, scope);
                if (mine !== request.current) return;
                setPopover(
                    planned.ok
                        ? { scope, state: 'ready', plan: planned.plan }
                        : { scope, state: 'error', message: planned.message },
                );
            } catch (error) {
                if (mine !== request.current) return;
                setPopover({ scope, state: 'error', message: String((error as Error)?.message ?? error) });
            }
        },
        [tableRef.libraryID, tableRef.key],
    );

    React.useImperativeHandle(
        ref,
        () => ({
            openPlan: async (scope: TableFillScope) => {
                if (!running && !disabledReason) await openPlan(scope);
            },
        }),
        [running, disabledReason, openPlan],
    );

    /**
     * Starts the plan shown, or the plan of its first `limit` rows (the
     * five-row trial, or the rows the balance pays for): the user has already
     * seen the whole fill's cost, which bounds the part's, so it needs no
     * second confirmation. A refusal leaves the shown plan in place with the
     * reason.
     */
    const start = React.useCallback(
        async (part?: { kind: 'trial' | 'affordable'; limit: number }) => {
            if (popover?.state !== 'ready') return;
            const fills = Zotero.Beaver.tableFills;
            if (!fills) return;
            const shown = popover;
            const mine = ++request.current;
            setPopover({ ...shown, state: 'starting', part: part?.kind, error: undefined });
            const fail = (message: string) => {
                if (mine === request.current) setPopover({ ...shown, state: 'ready', error: message });
            };
            try {
                let planId = shown.plan.plan_id;
                if (part) {
                    const planned = fills.trial(planId, part.limit);
                    if (!planned.ok) return fail(planned.message);
                    planId = planned.plan.plan_id;
                }
                const started = await fills.start(planId);
                if (mine !== request.current) return;
                if (started.ok) setPopover(null);
                else fail(started.message);
            } catch (error) {
                fail(String((error as Error)?.message ?? error));
            }
        },
        [popover, tableRef.libraryID, tableRef.key],
    );

    if (running) {
        const stopping = job.state === 'stopping';
        return (
            <div className="bt-fill" ref={wrapRef}>
                <Button
                    variant="surface"
                    className="bt-fill-main"
                    icon={stopping ? <Spinner size={12} /> : StopIcon}
                    disabled={stopping}
                    title={timeLeftText(job.seconds_left) ?? undefined}
                    ariaLabel={stopping ? runningLabel(job) : `Stop the fill, ${job.rows_done} of ${job.rows_total} rows done`}
                    onClick={() => Zotero.Beaver.tableFills?.stop(job.job_id)}
                >
                    {runningLabel(job)}
                </Button>
            </div>
        );
    }

    const lit = rows > 0;
    const count = (n: number) => n.toLocaleString('en-US');
    const selected = selectedRowIds.length;
    const menuItems: MenuItem[] = [
        {
            label: 'Fill everything pending',
            shortcut: count(pending.rows),
            onClick: () => void openPlan({ kind: 'pending' }),
        },
        {
            label: 'Try on 5 rows first',
            shortcut: count(Math.min(TRIAL_ROWS, pending.rows)),
            disabled: pending.rows === 0,
            onClick: () => void openPlan({ kind: 'pending', limit: TRIAL_ROWS }),
        },
        {
            label: 'Fill selected rows',
            shortcut: selected ? count(selected) : 'Select rows first',
            disabled: selected === 0,
            onClick: () => void openPlan({ kind: 'cells', rows: selectedRowIds }),
        },
        {
            label: 'Retry rows that failed',
            shortcut: count(retryRows),
            onClick: () => void openPlan({ kind: 'retry_failed' }),
            disabled: retryRows === 0,
        },
    ];

    return (
        <div className="bt-fill" ref={wrapRef}>
            <div className="bt-fill-split">
                <Button
                    variant={lit ? 'solid' : 'surface'}
                    icon={PlayIcon}
                    className={`bt-fill-main${lit ? '' : ' bt-fill-idle'}`}
                    disabled={!!disabledReason}
                    title={disabledReason ?? (lit ? undefined : 'Everything is up to date')}
                    onClick={() => void openPlan({ kind: 'pending' })}
                >
                    {fillButtonLabel(rows)}
                </Button>
                <MenuButton
                    menuItems={menuItems}
                    variant={lit ? 'solid' : 'surface'}
                    icon={ArrowDownIcon}
                    className={`bt-fill-more${lit ? '' : ' bt-fill-idle'}`}
                    ariaLabel="More ways to fill"
                    disabled={!!disabledReason}
                    width="17rem"
                />
            </div>
            {popover ? (
                <FillPopover
                    popover={popover}
                    answeredColumns={answeredColumns}
                    onStart={() => void start()}
                    onTrial={() => void start({ kind: 'trial', limit: TRIAL_ROWS })}
                    onFillAffordable={(rows) => void start({ kind: 'affordable', limit: rows })}
                    onCancel={close}
                />
            ) : null}
        </div>
    );
});

function FillPopover({
    popover,
    answeredColumns,
    onStart,
    onTrial,
    onFillAffordable,
    onCancel,
}: {
    popover: Popover;
    answeredColumns: ReadonlySet<string>;
    onStart: () => void;
    onTrial: () => void;
    /** Starts only the plan's first rows, the ones the balance pays for. */
    onFillAffordable: (rows: number) => void;
    onCancel: () => void;
}): React.ReactElement {
    // The live balance, so credits bought while the popover is open turn
    // "Get credits" back into Fill; the plan's own when the profile is unknown.
    const liveBalance = useCreditBalance();
    const accountBalance = useAccountCreditBalance();
    const shownPlan = popover.state === 'ready' || popover.state === 'starting' ? popover.plan : null;
    const balance = shownPlan ? (liveBalance ?? shownPlan.balance) : null;
    // The part the balance pays for, exactly, from the plan's own rows; a
    // lower bound from its counts once the plugin no longer keeps the plan.
    // Fill then starts only that part ("Fill 4 of 16").
    const shortfall = shownPlan
        ? balanceShortfall(shownPlan, shownPlan.prices, balance, {
              accountBalance: accountBalance ?? balance,
              partial: true,
              exactPart: () => Zotero.Beaver.tableFills?.affordablePart(shownPlan.plan_id, balance) ?? null,
          })
        : null;
    // A balance short of one item would stop the fill before it answers
    // anything: the way to credits replaces Fill.
    const noCredits = shortfall?.blocked ? shortfall.text : null;
    const reach = shortfall && !shortfall.blocked ? shortfall : null;
    const part = reach?.part ?? null;
    // "Get credits" only for an account with none: credits that running fills
    // hold are still the user's.
    const creditsLabel = creditsActionLabel(accountBalance ?? balance);
    useRefreshBalanceOnFocus(!!(noCredits || reach));
    let body: React.ReactNode;
    let action: React.ReactNode = null;
    let trial: React.ReactNode = null;
    if (popover.state === 'planning') {
        body = (
            <div className="bt-fill-status">
                <Spinner size={12} />
                <span>Working out what to fill…</span>
            </div>
        );
    } else if (popover.state === 'error') {
        body = <div className="bt-fill-error" role="alert">{popover.message}</div>;
    } else if (popover.plan.rows === 0) {
        body = <div className="bt-fill-status">Everything is up to date.</div>;
    } else {
        const plan = popover.plan;
        const lines = pendingLines(plan, answeredColumns);
        const labeled = lines.filter((line) => line.label);
        const sentences = lines.filter((line) => !line.label);
        const sources = planSourcesLine(plan);
        const starting = popover.state === 'starting';
        // A whole pending fill can be tried on its first rows first, unless
        // the balance runs out within them.
        const trialOffered =
            popover.scope.kind === 'pending' &&
            !popover.scope.limit &&
            plan.rows > TRIAL_ROWS &&
            trialWithinBalance(TRIAL_ROWS, shortfall) != null;
        // One callout: a short balance replaces the refill alert.
        const refill = showsRefillNotice(plan) && !shortfall ? refillNotice(trialOffered ? TRIAL_ROWS : null) : null;
        body = (
            <>
                <div className="bt-fill-head">
                    <span className="bt-fill-title">{planTitle(plan)}</span>
                    <span className="bt-fill-cost" title={pricingSentence(plan)}>
                        {creditsText(plan.credits)} total
                    </span>
                </div>
                {lines.length || sources ? (
                    <div className="bt-fill-details">
                        {sentences.map((line) => (
                            <div key={line.value} className="bt-fill-change-text">
                                {line.value}
                            </div>
                        ))}
                        {labeled.length ? (
                            <dl className="bt-fill-changes">
                                {labeled.map((line) => (
                                    <React.Fragment key={line.label}>
                                        <dt>{line.label}</dt>
                                        <dd>{line.value}</dd>
                                    </React.Fragment>
                                ))}
                            </dl>
                        ) : null}
                        {sources ? <div className="bt-fill-note">{sources}</div> : null}
                    </div>
                ) : null}
                {shortfall ? (
                    // Only a balance that cannot fill anything interrupts; a short one is a status.
                    <div className="bt-fill-callout bt-fill-callout-error" role={shortfall.blocked ? 'alert' : 'status'}>
                        <Icon icon={SecurityWarningIcon} className="bt-fill-callout-icon" />
                        <span>
                            {shortfall.text}{' '}
                            {part && <>Filling this part costs up to {creditsText(part.credits)}. </>}
                            {shortfall.blocked ? (
                                FILL_BY_HAND_NOTE
                            ) : (
                                <button type="button" className="text-link bt-fill-callout-link" onClick={openBilling}>
                                    {creditsLabel}
                                </button>
                            )}
                        </span>
                    </div>
                ) : refill ? (
                    <div className="bt-fill-callout bt-fill-callout-info" role="note">
                        <Icon icon={InformationCircleIcon} className="bt-fill-callout-icon" />
                        <span>{refill}</span>
                    </div>
                ) : null}
                {popover.error ? (
                    <div className="bt-fill-error" role="alert">
                        {popover.error}
                    </div>
                ) : null}
            </>
        );
        if (noCredits) {
            action = (
                <Button variant="solid" onClick={openBilling}>
                    {creditsLabel}
                </Button>
            );
        } else {
            // Beside the refill alert, the trial is the way it points to.
            if (trialOffered)
                trial = (
                    <Button
                        variant={refill ? 'outline' : 'ghost-secondary'}
                        onClick={onTrial}
                        disabled={starting}
                        loading={starting && popover.part === 'trial'}
                        title={`Fill the first ${TRIAL_ROWS} rows now to check the answers`}
                    >
                        Try {TRIAL_ROWS} first
                    </Button>
                );
            action = part ? (
                <Button
                    variant="solid"
                    onClick={() => onFillAffordable(part.rows)}
                    disabled={starting}
                    loading={starting && popover.part === 'affordable'}
                    title="Fill the items your credits cover; the rest stay pending"
                >
                    {fillPartLabel(part)}
                </Button>
            ) : (
                <Button variant="solid" onClick={onStart} disabled={starting} loading={starting && !popover.part}>
                    {fillActionLabel(plan)}
                </Button>
            );
        }
    }
    return (
        <div className="bt-fill-popover" role="dialog" aria-label="Fill the table">
            {body}
            <div className="bt-fill-actions">
                {trial}
                {trial ? <span className="bt-fill-actions-gap" /> : null}
                <Button variant="ghost-secondary" onClick={onCancel}>
                    {action ? 'Cancel' : 'Close'}
                </Button>
                {action}
            </div>
        </div>
    );
}

export interface TableFillBannerProps {
    job: TableFillJobSnapshot;
    /** Whether the table shows only the rows that failed. */
    showingFailed: boolean;
    onShowFailed(show: boolean): void;
    onDismiss(): void;
}

/** The result of the last fill, over the grid, until dismissed. */
export function TableFillBanner({ job, showingFailed, onShowFailed, onDismiss }: TableFillBannerProps): React.ReactElement {
    const failed = job.result?.failed_row_ids.length ?? 0;
    // The account's balance: "Get credits" only for an account with none.
    const balance = useAccountCreditBalance();
    const outOfCredits = !!job.result && shownStop(job.result) === 'insufficient_credits';
    useRefreshBalanceOnFocus(outOfCredits);
    return (
        <span className={`bt-fill-banner${outOfCredits ? ' bt-fill-banner-wrap' : ''}`}>
            <span className="bt-fill-banner-text">
                {resultText(job)}
                {job.result && ` · ${creditsText(job.result.credits_charged)} charged`}
            </span>
            {failed > 0 ? (
                <button type="button" className="bt-fill-banner-link" onClick={() => onShowFailed(!showingFailed)}>
                    {showingFailed ? 'Show all' : 'Show'}
                </button>
            ) : null}
            {outOfCredits ? (
                <button type="button" className="bt-fill-banner-link" onClick={openBilling}>
                    {creditsActionLabel(balance)}
                </button>
            ) : null}
            <button type="button" className="bt-fill-banner-close" aria-label="Dismiss" onClick={onDismiss}>
                <Icon icon={CancelIcon} size={10} />
            </button>
        </span>
    );
}

/**
 * The tab's notice for an account without credits: filling needs them, the
 * table still works by hand, and a way to get them. Null while the balance is
 * unknown or above zero, when `enabled` is false, and for good once the user
 * dismisses it.
 */
export function useNoCreditsNotice(enabled: boolean): React.ReactElement | null {
    // The account's own balance: credits that running fills hold are not "none".
    const balance = useAccountCreditBalance();
    const [dismissed, dismiss] = useAtom(tableNoCreditsNoticeDismissedAtom);
    const shown = enabled && !dismissed && hasNoCredits(balance);
    useRefreshBalanceOnFocus(shown);
    if (!shown) return null;
    return (
        <span className="bt-fill-banner bt-fill-banner-wrap" role="status">
            <span className="bt-fill-banner-text">
                {NO_CREDITS_NOTICE}
            </span>
            <button type="button" className="bt-fill-banner-link" onClick={openBilling}>
                {creditsActionLabel(balance)}
            </button>
            <button type="button" className="bt-fill-banner-close" aria-label="Dismiss" onClick={() => dismiss()}>
                <Icon icon={CancelIcon} size={10} />
            </button>
        </span>
    );
}

/** How long a clean result stays while its tab is visible. */
export const CLEAN_RESULT_VISIBLE_MS = 10_000;

/**
 * The last fill's result banner and its "failed rows only" filter.
 *
 * A clean result (rows filled, credits charged, nothing else to say) clears
 * itself at the user's next action in the table (`onActivity`), or after
 * {@link CLEAN_RESULT_VISIBLE_MS} of the tab being visible; with `visible`
 * null (unknown) only the next action clears it. A result that needs
 * attention stays until dismissed or replaced by the next fill. Either way
 * the dismissal lets the plugin forget the job.
 *
 * The filter names its job: the chat can ask for a fill's failed rows
 * (`showFailedRows`) after that fill's banner is gone or replaced, and then
 * a strip of its own offers to show every row again. A new fill clears it.
 */
export function useFillResultBanner(
    job: TableFillJobSnapshot | null,
    visible: boolean | null,
): {
    banner: React.ReactElement | null;
    /** The finished job the banner shows; null when there is none. */
    jobId: string | null;
    /** The rows to show while "failed rows only" is on; null otherwise. */
    failedRows: ReadonlySet<string> | null;
    /** Show every row again. */
    showAllRows(): void;
    /** Show only the rows a fill could not read, asked for from outside the tab. */
    showFailedRows(jobId: string, rowIds: readonly string[]): void;
    /** The user acted on the table. */
    onActivity(): void;
} {
    const [dismissedJob, setDismissedJob] = React.useState<string | null>(null);
    const [failedFilter, setFailedFilter] = React.useState<{ jobId: string; rows: ReadonlySet<string> } | null>(null);
    const finishedJob = job?.state === 'done' && job.job_id !== dismissedJob ? job : null;
    const showFailed = !!failedFilter && failedFilter.jobId === finishedJob?.job_id;
    const failedRows = failedFilter?.rows ?? null;
    const setShowFailed = React.useCallback(
        (show: boolean) =>
            setFailedFilter(
                show && finishedJob?.result
                    ? { jobId: finishedJob.job_id, rows: new Set(finishedJob.result.failed_row_ids) }
                    : null,
            ),
        [finishedJob],
    );
    // A new fill works on every row again.
    const running = !!job && job.state !== 'done';
    React.useEffect(() => {
        if (running) setFailedFilter(null);
    }, [running]);

    const dismiss = React.useCallback((jobId: string) => {
        setDismissedJob(jobId);
        setFailedFilter((filter) => (filter?.jobId === jobId ? null : filter));
        Zotero.Beaver.tableFills?.dismiss(jobId);
    }, []);
    const cleanJob = finishedJob && !resultNeedsAttention(finishedJob) ? finishedJob.job_id : null;
    const onActivity = React.useCallback(() => {
        if (cleanJob) dismiss(cleanJob);
    }, [cleanJob, dismiss]);
    // Counts only while the tab is visible: a fill that ends in the
    // background still shows its result when the user comes back.
    React.useEffect(() => {
        if (!cleanJob || visible !== true) return;
        const timer = setTimeout(() => dismiss(cleanJob), CLEAN_RESULT_VISIBLE_MS);
        return () => clearTimeout(timer);
    }, [cleanJob, visible, dismiss]);

    const showAllRows = React.useCallback(() => setFailedFilter(null), []);
    const showFailedRows = React.useCallback((jobId: string, rowIds: readonly string[]) => {
        if (rowIds.length) setFailedFilter({ jobId, rows: new Set(rowIds) });
    }, []);
    const jobBanner = finishedJob ? (
        <TableFillBanner
            job={finishedJob}
            showingFailed={showFailed}
            onShowFailed={setShowFailed}
            onDismiss={() => dismiss(finishedJob.job_id)}
        />
    ) : null;
    // Failed rows of a fill whose banner is not the one shown: their own
    // strip, so the filter can be undone.
    const filterStrip =
        failedFilter && !showFailed ? (
            <span className="bt-fill-banner">
                <span className="bt-fill-banner-text">
                    {failedFilter.rows.size === 1
                        ? "Showing the row that couldn't be read"
                        : `Showing the ${failedFilter.rows.size.toLocaleString('en-US')} rows that couldn't be read`}
                </span>
                <button type="button" className="bt-fill-banner-link" onClick={showAllRows}>
                    Show all
                </button>
            </span>
        ) : null;
    const banner =
        jobBanner && filterStrip ? (
            <>
                {filterStrip}
                {jobBanner}
            </>
        ) : (jobBanner ?? filterStrip);
    return { banner, jobId: finishedJob?.job_id ?? null, failedRows, showAllRows, showFailedRows, onActivity };
}
