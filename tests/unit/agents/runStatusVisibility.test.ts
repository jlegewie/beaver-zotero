/**
 * Unit tests for `@beaver/agent-core/run-state/runStatusVisibility`.
 *
 * The rule is worth pinning because both of its mistakes are silent. Left up
 * beside an answer, a status line reads as a hang; missing during the wait
 * before the first token, it reads as a message that was never sent. Both are
 * one boolean away from each other, and neither shows up in a type check.
 */

import { describe, expect, it } from 'vitest';
import type {
    AgentRun,
    ModelMessage,
    ModelResponse,
    RetryPromptPart,
    ToolReturnPart,
} from '@beaver/agent-core/agents/types';

type ResponsePart = ModelResponse['parts'][number];

import { isRunWithNothingToShow, ocrScansInProgress, shouldShowRunStatus } from '@beaver/agent-core/run-state/runStatusVisibility';

function run(
    messages: ModelMessage[],
    status: AgentRun['status'] = 'in_progress',
): AgentRun {
    return {
        id: 'run-1',
        user_id: 'user-1',
        thread_id: 'thread-1',
        agent_name: 'beaver',
        user_prompt: { content: 'hello', attachments: [] },
        status,
        model_messages: messages,
        model_name: 'model',
        created_at: '2026-01-01T00:00:00.000Z',
        consent_to_share: false,
    };
}

function response(...parts: ResponsePart[]): ModelMessage {
    return { kind: 'response', run_id: 'run-1', parts };
}

/** The shape a tool result arrives in: a request message, not a response. */
function toolResultMessage(): ModelMessage {
    return {
        kind: 'request',
        run_id: 'run-1',
        parts: [],
    } as unknown as ModelMessage;
}

const text = (content: string): ResponsePart => ({
    part_kind: 'text',
    content,
});

const thinking = (content: string): ResponsePart => ({
    part_kind: 'thinking',
    content,
});

const toolCall = (toolCallId: string): ResponsePart => ({
    part_kind: 'tool-call',
    tool_name: 'search',
    args: null,
    tool_call_id: toolCallId,
});

const results = (
    ...parts: (ToolReturnPart | RetryPromptPart)[]
): Map<string, ToolReturnPart | RetryPromptPart> =>
    new Map(parts.map((part) => [part.tool_call_id, part]));

const toolReturn = (toolCallId: string): ToolReturnPart => ({
    part_kind: 'tool-return',
    tool_name: 'search',
    content: 'ok',
    tool_call_id: toolCallId,
});

const noResults = new Map<string, ToolReturnPart | RetryPromptPart>();

describe('shouldShowRunStatus', () => {
    it('shows for a run that has been sent and has produced nothing', () => {
        expect(shouldShowRunStatus(run([]), noResults)).toBe(true);
    });

    it('stops as soon as the first text arrives', () => {
        expect(
            shouldShowRunStatus(
                run([response({ part_kind: 'text', content: 'A' })]),
                noResults,
            ),
        ).toBe(false);
    });

    it('treats an empty part as nothing, because that is what it looks like', () => {
        // A text part exists before its first token streams into it, so the run
        // has a part and the reader still has a blank space under the prompt.
        expect(
            shouldShowRunStatus(
                run([response({ part_kind: 'text', content: '' })]),
                noResults,
            ),
        ).toBe(true);
    });

    it('counts thinking as something to look at', () => {
        expect(
            shouldShowRunStatus(
                run([response({ part_kind: 'thinking', content: 'hmm' })]),
                noResults,
            ),
        ).toBe(false);
    });

    it('counts a tool call as something to look at, back or not', () => {
        // A call the reader can see is content in its own right: its card is on
        // screen from the moment the call is made, and it is the card — not this
        // line — that says whether it has come back.
        expect(
            shouldShowRunStatus(run([response(toolCall('call-1'))]), noResults),
        ).toBe(false);
        expect(
            shouldShowRunStatus(
                run([response(toolCall('call-1'))]),
                results(toolReturn('call-1')),
            ),
        ).toBe(false);
    });

    it('comes back in the gap between a tool result and whatever follows it', () => {
        expect(
            shouldShowRunStatus(
                run([response(toolCall('call-1')), toolResultMessage()]),
                results(toolReturn('call-1')),
            ),
        ).toBe(true);
    });

    it('waits for the last of several parallel calls', () => {
        // The calls share a message and their results arrive separately, so one
        // of them landing is not the run coming back — the other card is still
        // spinning, and this line beside it would be a second claim.
        expect(
            shouldShowRunStatus(
                run([
                    response(toolCall('call-1'), toolCall('call-2')),
                    toolResultMessage(),
                ]),
                results(toolReturn('call-1')),
            ),
        ).toBe(false);
    });

    it('looks past the newest message for a call still outstanding', () => {
        // A call made in an earlier message is still the thing being waited on;
        // only the visible-content half of the rule is about the newest one.
        expect(
            shouldShowRunStatus(
                run([
                    response(toolCall('call-1')),
                    toolResultMessage(),
                    response(),
                ]),
                noResults,
            ),
        ).toBe(false);
    });

    it('ignores an auto-loading call, which no client draws', () => {
        // Backend plumbing: treating it as content would leave the reader
        // looking at a blank space with nothing to explain it. Given a result,
        // so the call is back and only the visible-content half is under test.
        expect(
            shouldShowRunStatus(
                run([response(toolCall('auto_load_1'))]),
                results(toolReturn('auto_load_1')),
            ),
        ).toBe(true);
    });

    it('stays quiet while an auto-loading call is outstanding', () => {
        // The deliberate asymmetry, pinned so that removing it is a decision
        // rather than an accident: the call is not content, but it is a step
        // the run is between, and a client that draws such a call would
        // otherwise get this line beside a card already saying so. What it
        // costs a client that hides them is the call's own duration, which is
        // single-digit milliseconds.
        expect(
            shouldShowRunStatus(
                run([response(toolCall('auto_load_1'))]),
                noResults,
            ),
        ).toBe(false);
    });

    it('says nothing for a run that is no longer working', () => {
        for (const status of [
            'completed',
            'error',
            'canceled',
            'awaiting_deferred',
        ] as const) {
            expect(shouldShowRunStatus(run([], status), noResults)).toBe(false);
        }
    });
});

/**
 * The gap the provider leaves *inside* a response. The reader is looking at the
 * sentence of preamble the model writes before calling its tools, and nothing
 * about the run's contents says whether the model is still working or has
 * stopped — which is why the caller has to bring the observation with it.
 */
describe('shouldShowRunStatus during a quiet stream', () => {
    const quiet = { isStreamQuiet: true };

    it('shows beside a preamble the model has gone quiet after', () => {
        expect(
            shouldShowRunStatus(
                run([response(text('Issuing ten parallel metadata edits…'))]),
                noResults,
                quiet,
            ),
        ).toBe(true);
    });

    it('stays hidden for the same preamble while the stream is flowing', () => {
        expect(
            shouldShowRunStatus(
                run([response(text('Issuing ten parallel metadata edits…'))]),
                noResults,
            ),
        ).toBe(false);
    });

    it('leaves a quiet stretch to the thinking shimmer that already covers it', () => {
        expect(
            shouldShowRunStatus(
                run([response(thinking('Considering the metadata fields…'))]),
                noResults,
                quiet,
            ),
        ).toBe(false);
    });

    it('takes over once a preamble follows the reasoning and stops the shimmer', () => {
        expect(
            shouldShowRunStatus(
                run([
                    response(
                        thinking('Considering the metadata fields…'),
                        text('Issuing ten parallel metadata edits…'),
                    ),
                ]),
                noResults,
                quiet,
            ),
        ).toBe(true);
    });

    it('shows in the gap after a tool result the model has not answered yet', () => {
        // The un-delayed branch, unchanged: no clock needed when the newest
        // message is a request, because there is nothing on screen either way.
        expect(
            shouldShowRunStatus(
                run([response(toolCall('call-1')), toolResultMessage()]),
                results(toolReturn('call-1')),
            ),
        ).toBe(true);
    });

    it('defers to a tool call still running, however long the stream is quiet', () => {
        expect(
            shouldShowRunStatus(
                run([response(text('Searching now.'), toolCall('call-1'))]),
                noResults,
                quiet,
            ),
        ).toBe(false);
    });

    it('says nothing for a quiet stream on a run that has ended', () => {
        expect(
            shouldShowRunStatus(
                run([response(text('Done.'))], 'completed'),
                noResults,
                quiet,
            ),
        ).toBe(false);
    });
});

/**
 * A run the thread skips. Getting it wrong one way hides part of an answer;
 * the other way leaves a blank strip between runs.
 */
describe('isRunWithNothingToShow', () => {
    const continuation = (
        messages: ModelMessage[],
        status: AgentRun['status'] = 'completed',
    ): AgentRun => ({
        ...run(messages, status),
        user_prompt: { content: '', attachments: [], is_resume: true },
    });
    const suggestions: ResponsePart = {
        part_kind: 'tool-call',
        tool_name: 'return_suggestions',
        args: null,
        tool_call_id: 's1',
    };
    const earlier = { isLastRun: false, showsRunSections: false };

    it('skips an earlier continuation that drew nothing', () => {
        expect(isRunWithNothingToShow(continuation([]), earlier)).toBe(true);
        expect(
            isRunWithNothingToShow(
                continuation([
                    toolResultMessage(),
                    response(toolCall('auto_load_1')),
                    response(suggestions),
                ]),
                earlier,
            ),
        ).toBe(true);
    });

    it('skips an earlier card-answer continuation that drew nothing', () => {
        const cardAnswer: AgentRun = {
            ...run([], 'completed'),
            user_prompt: {
                content: '',
                attachments: [],
                deferred_results: { 'call-1': { type: 'approved' } },
            },
        };
        expect(isRunWithNothingToShow(cardAnswer, earlier)).toBe(true);
        expect(
            isRunWithNothingToShow(
                { ...cardAnswer, model_messages: [response(text('Done.'))] },
                earlier,
            ),
        ).toBe(false);
    });

    it('keeps a continuation with any response that draws', () => {
        expect(isRunWithNothingToShow(continuation([response(text('More.'))]), earlier)).toBe(false);
        expect(isRunWithNothingToShow(continuation([response(thinking('Hmm'))]), earlier)).toBe(false);
        expect(isRunWithNothingToShow(continuation([response(toolCall('call-1'))]), earlier)).toBe(false);
    });

    it('keeps the last run and a streaming run', () => {
        expect(
            isRunWithNothingToShow(continuation([]), { ...earlier, isLastRun: true }),
        ).toBe(false);
        expect(isRunWithNothingToShow(continuation([], 'in_progress'), earlier)).toBe(false);
    });

    it('keeps a run that draws a section outside its messages', () => {
        expect(
            isRunWithNothingToShow(continuation([]), { ...earlier, showsRunSections: true }),
        ).toBe(false);
    });

    it('keeps a run with a prompt: ordinary, or a continuation carrying text', () => {
        expect(isRunWithNothingToShow(run([], 'completed'), earlier)).toBe(false);
        expect(
            isRunWithNothingToShow(
                { ...continuation([]), user_prompt: { content: 'Go on', attachments: [], is_resume: true } },
                earlier,
            ),
        ).toBe(false);
    });
});

describe('ocrScansInProgress', () => {
    const ocrCall = (toolCallId: string, scans: string[]): ResponsePart => ({
        part_kind: 'tool-call',
        tool_name: 'read',
        args: null,
        tool_call_id: toolCallId,
        ocr_scans: scans,
    });

    it('counts each scan once across the running calls', () => {
        const r = run([response(ocrCall('a', ['1-SCAN', '1-OTHER']), ocrCall('b', ['1-SCAN']), toolCall('c'))]);
        expect(ocrScansInProgress(r, new Map())).toBe(2);
    });

    it('leaves out calls that have their result, and runs that ended', () => {
        const done = new Map([['a', { part_kind: 'tool-return', tool_call_id: 'a' } as unknown as ToolReturnPart]]);
        expect(ocrScansInProgress(run([response(ocrCall('a', ['1-SCAN']))]), done)).toBe(0);
        expect(ocrScansInProgress(run([response(ocrCall('a', ['1-SCAN']))], 'completed'), new Map())).toBe(0);
        expect(ocrScansInProgress(run([response(ocrCall('a', []))]), new Map())).toBe(0);
    });
});
