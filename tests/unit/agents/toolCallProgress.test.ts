/**
 * A tool call's progress line: newer backends send the OCR wait apart from
 * the tool's own message, so the row keeps its label and the run shows the
 * wait once.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import type { AgentRun, ToolCallPart } from '@beaver/agent-core/agents/types';
import type { WSToolCallProgressEvent } from '@beaver/agent-core/protocol/agentProtocol';
import { updateRunWithToolCallProgress } from '@beaver/agent-core/run-state/atoms';

function runWithCall(): AgentRun {
    return {
        id: 'run-1',
        user_id: 'user-1',
        thread_id: 'thread-1',
        agent_name: 'beaver',
        user_prompt: { content: 'hello', attachments: [] },
        status: 'in_progress',
        model_messages: [{
            kind: 'response',
            run_id: 'run-1',
            parts: [{ part_kind: 'tool-call', tool_name: 'find_in_attachments', args: null, tool_call_id: 'call-1' }],
        }],
        model_name: 'model',
        created_at: '2026-01-01T00:00:00.000Z',
        consent_to_share: false,
    } as AgentRun;
}

const event = (fields: Partial<WSToolCallProgressEvent>): WSToolCallProgressEvent => ({
    event: 'tool_call_progress',
    run_id: 'run-1',
    tool_call_id: 'call-1',
    progress: '',
    ...fields,
} as WSToolCallProgressEvent);

const call = (run: AgentRun) => run.model_messages[0].parts[0] as ToolCallPart;

describe('updateRunWithToolCallProgress', () => {
    it('keeps the combined line from an older backend', () => {
        const run = updateRunWithToolCallProgress(runWithCall(), event({
            progress: 'Processed 3/10 papers, converting 2 scans to text…',
        }));
        expect(call(run).progress).toBe('Processed 3/10 papers, converting 2 scans to text…');
        expect(call(run).ocr_scans).toBeUndefined();
    });

    it('takes the tool message and the scans apart from a newer backend', () => {
        let run = updateRunWithToolCallProgress(runWithCall(), event({
            progress: 'Processed 3/10 papers, converting 2 scans to text…',
            message: 'Processed 3/10 papers',
            ocr_scans: ['1-A', '1-B'],
        }));
        expect(call(run).progress).toBe('Processed 3/10 papers');
        expect(call(run).ocr_scans).toEqual(['1-A', '1-B']);

        // OCR ended for a tool that sends no message of its own.
        run = updateRunWithToolCallProgress(run, event({ progress: '', message: null, ocr_scans: [] }));
        expect(call(run).progress).toBe('');
        expect(call(run).ocr_scans).toEqual([]);
    });
});
