/**
 * Agent Data Provider
 * 
 * This service provides WebSocket communication for agent runs,
 * enabling bidirectional communication between the Zotero plugin and the backend.
 * 
 * The Beaver agent is the primary agent that handles chat completions and tool execution.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import {
    WSListLibrariesRequest,
    WSListLibrariesResponse,
} from '@beaver/agent-core/protocol/agentProtocol';
import { getSearchableLibraryIds, isLibraryAccessReady } from './utils';
import { getLibrarySummaries } from './libraryCounts';


/** Return a complete snapshot so consumers can distinguish empty scope from a failed listing. */
export async function handleListLibrariesRequest(
    request: WSListLibrariesRequest
): Promise<WSListLibrariesResponse> {
    logger(`handleListLibrariesRequest: Listing searchable libraries`, 1);

    try {
        if (!isLibraryAccessReady()) throw new Error('Library access is not ready.');
        const searchableLibraryIds = getSearchableLibraryIds();
        // With versions: this is the call a client makes before deciding
        // whether its cached collections and tags for a library are still good.
        const libraries = await getLibrarySummaries(searchableLibraryIds, true);
        if (libraries === undefined) {
            throw new Error('Could not list all searchable libraries.');
        }

        logger(`handleListLibrariesRequest: Returning ${libraries.length} libraries`, 1);

        return {
            type: 'list_libraries',
            request_id: request.request_id,
            libraries,
            total_count: libraries.length,
        };
    } catch (error) {
        logger(`handleListLibrariesRequest: Error: ${error}`, 1);
        return {
            type: 'list_libraries',
            request_id: request.request_id,
            libraries: [],
            total_count: 0,
            error: String(error),
            error_code: 'list_failed',
        };
    }
}
