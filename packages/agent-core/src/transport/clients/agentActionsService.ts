import { ApiService, type RequestOptions } from '../apiService';
import { ActionStatus, ActionResultDataType } from '../../types/agentActions/base';
import { logger } from '../../platform/logger';

// ============================================================================
// Request/Response Types
// ============================================================================

export interface AckActionLink {
    action_id: string;
    result_data: ActionResultDataType;
}

export interface AckActionsRequest {
    run_id: string;
    links: AckActionLink[];
    /**
     * Record an action only while nothing has decided it since (still
     * `pending`), so an undo, rejection, newer apply or failed undo is never
     * overwritten. Ignored by servers that predate it.
     */
    only_undecided?: boolean;
    /**
     * Record an action only while it has no change of its own in the library:
     * `pending`, `rejected`, `undone`, a failed apply (`error` without
     * `result_data`) or unconfirmed. A user's apply sets this, so an apply from
     * a stale view never replaces the result of one already applied. Ignored by
     * servers that predate it; `only_undecided` wins when both are set.
     */
    only_unapplied?: boolean;
}

export interface AckActionError {
    action_id: string;
    code: 'not_found' | 'no_fields';
    detail: string;
}

/** An action a guarded acknowledgement left alone, as it stands. */
export interface AckSkippedAction {
    action_id: string;
    /** Null when the action was not found. */
    status: ActionStatus | null;
    result_data: Record<string, any> | null;
    error_message?: string | null;
    error_details?: Record<string, any> | null;
}

export interface AckActionsResponse {
    success: boolean;
    run_id: string;
    updated: number;
    errors: AckActionError[];
    /** With `only_undecided` or `only_unapplied`: actions left alone, as they stand. */
    skipped?: AckSkippedAction[];
}

/** Compact outcome of an import retrieval. Never included in an action result or a run event. */
export interface PdfFetchReport {
    id: string;
    action_id: string;
    library_id: number;
    library_ref: string;
    zotero_key: string;
    trigger: 'automatic' | 'manual';
    status: 'saved' | 'failed' | 'cancelled';
    attachment_key?: string;
    access_method?: string;
    failure_reason?: string;
    failure_detail?: string;
    finished_at: string;
    publisher_host?: string;
    library_config_id?: string;
    library_name?: string;
    library_method?: 'ezproxy' | 'openathens' | 'saml';
    library_outcome?: string;
    library_detail?: string;
    library_skipped?: boolean;
}

export interface PdfFetchSummary {
    action_id: string;
    library_ref: string;
    zotero_key: string;
    saved_attachments: Array<{
        attachment_key: string;
        access_method?: string | null;
        library_name?: string | null;
    }>;
    last_failure?: { reason: string; detail?: string | null } | null;
    last_library_attempt?: {
        library_config_id?: string | null;
        outcome: string;
        detail?: string | null;
        skipped?: boolean | null;
    } | null;
}

/** Bounded operational diagnostics for automatic imports only. */
export interface AutomaticPdfDiagnostics {
    attempts: { access_method: string; outcome: string; host?: string; status?: number }[];
    attempts_truncated?: true;
    elapsed_ms?: number;
    access_method?: string;
}

/** The outcome of an import's background PDF fetch, as the backend's `attachment_resolved` event carries it. */
export interface AttachmentResolvedReport {
    thread_id?: string;
    action_id?: string;
    library_id: number;
    zotero_key: string;
    library_ref?: string;
    attachment_status: 'available' | 'failed';
    attachment_key?: string;
    failure_reason?: string;
    blocked_host?: string;
    pdf_diagnostics?: AutomaticPdfDiagnostics;
}

/**
 * What became of an outcome reported outside a run. `pending`: the action is
 * not recorded as applied with this item yet; report it again once its
 * acknowledgement lands. The others are final.
 */
export type AttachmentResolutionOutcome = 'recorded' | 'pending' | 'other_item' | 'resolved' | 'not_found';

export interface UpdateActionRequest {
    status?: ActionStatus;
    error_message?: string;
    result_data?: Record<string, any>;
    error_details?: Record<string, any>;
    clear_error_message?: boolean;
    clear_result_data?: boolean;
    clear_error_details?: boolean;
}

export interface ActionResponse {
    id: string;
    run_id: string;
    toolcall_id?: string;
    action_type: string;
    status: string;
    proposed_data: Record<string, any>;
    result_data?: Record<string, any> | null;
    error_message?: string | null;
    error_details?: Record<string, any> | null;
    created_at: string;
    updated_at: string;
}

export interface UpdateActionResponse {
    success: boolean;
    action: ActionResponse;
}

export interface BatchUpdateActionItem {
    action_id: string;
    status?: ActionStatus;
    error_message?: string;
    result_data?: Record<string, any>;
    error_details?: Record<string, any>;
    clear_error_message?: boolean;
    clear_result_data?: boolean;
    clear_error_details?: boolean;
}

export interface BatchUpdateActionsRequest {
    updates: BatchUpdateActionItem[];
}

export interface BatchUpdateActionError {
    action_id: string;
    code: 'not_found' | 'no_fields';
    detail: string;
}

export interface BatchUpdateActionsResponse {
    success: boolean;
    updated: number;
    errors: BatchUpdateActionError[];
}

// ============================================================================
// Update Batcher
// ============================================================================

type UpdateResolution = {
    assertDispatch?: () => void;
    resolve: (value: UpdateActionResponse) => void;
    reject: (reason: unknown) => void;
};

type PendingActionUpdate = {
    updates: UpdateActionRequest;
    requests: UpdateResolution[];
};

type BatchedActionUpdate = {
    actionId: string;
    updates: UpdateActionRequest;
    requests: UpdateResolution[];
};

const UPDATE_FLUSH_INTERVAL_MS = 100;
const MAX_PENDING_UPDATE_ENTRIES = 25;

class AgentActionUpdateBatcher {
    private pendingUpdates = new Map<string, PendingActionUpdate>();
    private timer: ReturnType<typeof setTimeout> | null = null;
    private isFlushing = false;
    private flushRequestedWhileRunning = false;

    constructor(
        private readonly dispatchUpdates: (
            updates: BatchedActionUpdate[],
            assertDispatch: () => void,
        ) => Promise<BatchUpdateActionsResponse>
    ) {}

    enqueue(actionId: string, updates: UpdateActionRequest, assertDispatch?: () => void): Promise<UpdateActionResponse> {
        const mergedUpdates = { ...updates };

        return new Promise<UpdateActionResponse>((resolve, reject) => {
            const existing = this.pendingUpdates.get(actionId);
            if (existing) {
                existing.updates = { ...existing.updates, ...mergedUpdates };
                existing.requests.push({ resolve, reject, assertDispatch });
            } else {
                this.pendingUpdates.set(actionId, {
                    updates: mergedUpdates,
                    requests: [{ resolve, reject, assertDispatch }]
                });
            }

            if (this.pendingUpdates.size >= MAX_PENDING_UPDATE_ENTRIES) {
                this.triggerImmediateFlush();
            } else {
                this.scheduleFlush();
            }
        });
    }

    dispose(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.pendingUpdates.clear();
    }

    private scheduleFlush(): void {
        if (this.timer) {
            return;
        }

        this.timer = setTimeout(() => {
            this.timer = null;
            this.flush().catch((error) => {
                logger(`AgentActionUpdateBatcher: flush error: ${error?.message || error}`, 1);
            });
        }, UPDATE_FLUSH_INTERVAL_MS);
    }

    private triggerImmediateFlush(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }

        this.flush().catch((error) => {
            logger(`AgentActionUpdateBatcher: immediate flush error: ${error?.message || error}`, 1);
        });
    }

    private async flush(): Promise<void> {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }

        if (this.isFlushing) {
            this.flushRequestedWhileRunning = true;
            return;
        }

        this.isFlushing = true;
        try {
            while (this.pendingUpdates.size > 0) {
                const batchedEntries = Array.from(this.pendingUpdates.entries()).map(
                    ([actionId, entry]): BatchedActionUpdate => ({
                        actionId,
                        updates: entry.updates,
                        requests: entry.requests
                    })
                );
                this.pendingUpdates.clear();

                await this.dispatchAndResolve(batchedEntries);
            }
        } finally {
            this.isFlushing = false;
            if (this.flushRequestedWhileRunning) {
                this.flushRequestedWhileRunning = false;
                if (this.pendingUpdates.size > 0) {
                    await this.flush();
                }
            }
        }
    }

    private async dispatchAndResolve(entries: BatchedActionUpdate[]): Promise<void> {
        if (entries.length === 0) {
            return;
        }

        // Authentication (including a retry) can outlast library access.
        // A merged update carries every contributor's dispatch check.
        const blocked = new Map<BatchedActionUpdate, unknown>();
        const assertDispatch = () => {
            for (const entry of entries) {
                try {
                    for (const request of entry.requests) request.assertDispatch?.();
                } catch (error) {
                    blocked.set(entry, error);
                }
            }
            if (blocked.size) throw new Error('Action update no longer permitted');
        };
        try {
            const response = await this.dispatchUpdates(entries, assertDispatch);
            const errorMap = new Map<string, BatchUpdateActionError>();
            response.errors.forEach((error) => errorMap.set(error.action_id, error));

            entries.forEach((entry) => {
                const error = errorMap.get(entry.actionId);
                if (error) {
                    const err = new Error(`${error.code}: ${error.detail}`);
                    entry.requests.forEach(({ reject }) => reject(err));
                } else {
                    const updateResponse: UpdateActionResponse = {
                        success: true,
                        action: {
                            id: entry.actionId,
                            run_id: '',
                            action_type: '',
                            status: entry.updates.status || 'pending',
                            proposed_data: {},
                            result_data: entry.updates.result_data,
                            created_at: new Date().toISOString(),
                            updated_at: new Date().toISOString(),
                        },
                    };
                    entry.requests.forEach(({ resolve }) => resolve(updateResponse));
                }
            });
        } catch (error) {
            if (blocked.size) {
                // No request was dispatched. Rebuild without the refused
                // entries so unrelated actions still reach the server.
                for (const [entry, reason] of blocked) entry.requests.forEach(({ reject }) => reject(reason));
                return this.dispatchAndResolve(entries.filter(entry => !blocked.has(entry)));
            }
            entries.forEach((entry) => entry.requests.forEach(({ reject }) => reject(error)));
        }
    }
}

// ============================================================================
// Agent Actions Service
// ============================================================================

export class AgentActionsService extends ApiService {
    private readonly updateBatcher: AgentActionUpdateBatcher;

    constructor(backendUrl?: string) {
        super(backendUrl);
        this.updateBatcher = new AgentActionUpdateBatcher((entries, assertDispatch) =>
            this.dispatchActionUpdates(entries, assertDispatch)
        );
    }

    getBaseUrl(): string {
        return this.baseUrl;
    }

    /**
     * Acknowledge that specific actions were successfully applied (e.g., created in Zotero)
     * Sets result_data and updates status to 'applied'
     */
    async acknowledgeActions(
        runId: string,
        links: AckActionLink[],
        options?: RequestOptions & { onlyUndecided?: boolean; onlyUnapplied?: boolean },
    ): Promise<AckActionsResponse> {
        logger(`acknowledgeActions: Acknowledging ${links.length} actions for run ${runId}`);

        const request: AckActionsRequest = {
            run_id: runId,
            links,
            ...(options?.onlyUndecided ? { only_undecided: true } : {}),
            ...(options?.onlyUnapplied ? { only_unapplied: true } : {}),
        };

        return this.post<AckActionsResponse>('/api/v1/agent-actions/ack', request, options);
    }

    /**
     * Store the outcome of the background PDF fetch of an import applied
     * outside a run on its action: no run is there to take it.
     */
    async reportAttachmentResolved(
        report: AttachmentResolvedReport & { action_id: string },
        options?: RequestOptions,
    ): Promise<{ outcome: AttachmentResolutionOutcome }> {
        return this.post<{ outcome: AttachmentResolutionOutcome }>('/api/v1/agent-actions/attachment-resolved', report, { ...options, privateErrors: true });
    }

    reportPdfFetch(report: PdfFetchReport, options?: RequestOptions): Promise<{ outcome: AttachmentResolutionOutcome }> {
        return this.post('/api/v1/agent-actions/pdf-fetches', report, { ...options, privateErrors: true });
    }

    pdfFetchSummaries(actionIds: string[], options?: RequestOptions): Promise<{ summaries: PdfFetchSummary[] }> {
        return this.post('/api/v1/agent-actions/pdf-fetches/summaries', { action_ids: actionIds }, { ...options, privateErrors: true });
    }

    /**
     * Update a single action's status or data (batched for efficiency)
     */
    async updateAction(actionId: string, updates: UpdateActionRequest, options?: Pick<RequestOptions, 'assertDispatch'>): Promise<UpdateActionResponse> {
        logger(`updateAction: Updating action ${actionId} with fields: ${Object.keys(updates).join(', ')}`);
        return this.updateBatcher.enqueue(actionId, updates, options?.assertDispatch).then((response) => {
            logger(`updateAction: Successfully updated action ${actionId}`);
            return response;
        });
    }

    /**
     * Update multiple actions to the same status (convenience method)
     */
    async updateActionStatusBatch(
        actionIds: string[],
        status: ActionStatus,
        errorMessage?: string
    ): Promise<UpdateActionResponse[]> {
        logger(`updateActionStatusBatch: Updating ${actionIds.length} actions to status: ${status}`);

        const updates: UpdateActionRequest = { status };
        if (errorMessage) {
            updates.error_message = errorMessage;
        }

        const responses = await Promise.all(
            actionIds.map((id) => this.updateAction(id, updates))
        );

        logger(`updateActionStatusBatch: Successfully updated ${responses.length} actions`);
        return responses;
    }

    /**
     * Mark multiple actions as failed with an error message
     */
    async markActionsFailed(
        actionIds: string[],
        errorMessage: string
    ): Promise<UpdateActionResponse[]> {
        return this.updateActionStatusBatch(actionIds, 'error', errorMessage);
    }

    /**
     * Mark multiple actions as undone
     */
    async markActionsUndone(actionIds: string[]): Promise<UpdateActionResponse[]> {
        return this.updateActionStatusBatch(actionIds, 'undone');
    }

    /**
     * Get all agent actions for a specific run
     */
    async getActionsForRun(runId: string, options?: RequestOptions): Promise<ActionResponse[]> {
        logger(`getActionsForRun: Fetching actions for run ${runId}`);
        return this.get<ActionResponse[]>(`/api/v1/agent-actions/run/${runId}`, options);
    }

    dispose(): void {
        this.updateBatcher.dispose();
    }

    private async dispatchActionUpdates(
        entries: BatchedActionUpdate[],
        assertDispatch: () => void,
    ): Promise<BatchUpdateActionsResponse> {
        const request: BatchUpdateActionsRequest = {
            updates: entries.map(({ actionId, updates }) => ({
                action_id: actionId,
                ...updates,
            })),
        };

        return super.patch<BatchUpdateActionsResponse>(
            '/api/v1/agent-actions/batch',
            request,
            { assertDispatch },
        );
    }
}

export const agentActionsService = new AgentActionsService();

