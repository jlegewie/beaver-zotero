import React from 'react';
import type { TableFillJobSnapshot } from '@beaver/agent-core/protocol/tableFillProtocol';

/**
 * A running fill's rule along the top edge of its row: rows filled in blue,
 * rows that could not be read in orange, a sweep until the first row
 * finishes, faded while stopping. The table receipt under an answer draws
 * it.
 */
export function FillProgressRule({ job }: { job: TableFillJobSnapshot }): React.ReactElement {
    return (
        <ProgressRule
            done={job.rows_done}
            total={job.rows_total}
            failed={job.rows_failed}
            stopping={job.state === 'stopping'}
            label={`${job.rows_done} of ${job.rows_total} items filled`}
        />
    );
}

/**
 * A progress rule along the top edge of a run card: work done in blue, work
 * that failed in orange, a sweep until the first piece finishes, faded while
 * stopping.
 */
export function ProgressRule({ done, total, failed = 0, stopping = false, label }: {
    done: number;
    total: number;
    failed?: number;
    stopping?: boolean;
    /** The rule's accessible value, e.g. "2 of 5 items filled". */
    label: string;
}): React.ReactElement {
    const share = total > 0 ? (done / total) * 100 : 0;
    const failedShare = total > 0 ? (Math.min(failed, done) / total) * 100 : 0;
    return (
        <div
            className={`table-fill-progress-rule${stopping ? ' table-fill-progress-rule-stopping' : ''}`}
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={done}
            aria-valuetext={label}
        >
            {done === 0 && !stopping ? (
                <div className="batch-progress-indeterminate" />
            ) : (
                <>
                    <span className="table-fill-progress-filled" style={{ width: `${share - failedShare}%` }} />
                    <span className="table-fill-progress-failed" style={{ width: `${failedShare}%` }} />
                </>
            )}
        </div>
    );
}
