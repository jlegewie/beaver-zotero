import type { WSAgentActionValidateResponse } from '@beaver/agent-core/protocol/agentProtocol';
import type { ActionValidateRequest } from '../operationContext';
import { TimeoutError } from '../timeout';
import { ActionExecutionError, actionError } from './actionExecution';

// Zotero.DB wraps Sqlite.sys.mjs errors in plain Errors. Only match the
// leading cause. SQL, parameters and quoted names can contain the same words.
const sqliteCause = /^(?:Error:\s*)?(?:Error\(s\) encountered during statement execution:\s*)?(disk I\/O error|database disk image is malformed)(?=$|\s+\[(?:QUERY|PARAMS):)/i;

function databaseCause(error: unknown): string | undefined {
    const message = typeof error === 'string' ? error : (error as Error | null)?.message;
    return typeof message === 'string' ? sqliteCause.exec(message.trim())?.[1] : undefined;
}

/** Let the validator see the original exception before a lookup adds names. */
export function throwIfZoteroDatabaseError(error: unknown): void {
    if (databaseCause(error)) throw error;
}

/** The zotero_database_error for a Zotero.DB failure, reporting only its SQLite cause. */
export function zoteroDatabaseActionError(error: unknown): ActionExecutionError | undefined {
    const cause = databaseCause(error);
    return cause ? actionError('zotero_database_error', cause) : undefined;
}

/** Only create_failed wraps an unexpected error with its original message. */
export function rethrowWithDatabaseError(error: unknown): never {
    if (error instanceof TimeoutError) throw error;
    if (error instanceof ActionExecutionError && error.code !== 'create_failed') throw error;
    throw zoteroDatabaseActionError(error) ?? error;
}

type Validator = (request: ActionValidateRequest) => Promise<WSAgentActionValidateResponse>;

/** Leave other thrown errors to the request handler's normal validation mapping. */
export function validateWithDatabaseErrors(validate: Validator): Validator {
    return async request => {
        try {
            return await validate(request);
        } catch (error) {
            const cause = databaseCause(error);
            if (!cause) throw error;
            return {
                type: 'agent_action_validate_response',
                request_id: request.request_id,
                valid: false,
                error: cause,
                error_code: 'zotero_database_error',
                preference: 'always_ask',
            };
        }
    };
}
