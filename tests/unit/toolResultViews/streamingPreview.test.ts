// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { atom, createStore, Provider } from "jotai";
import { afterEach, expect, it, vi } from "vitest";

const status = vi.hoisted(() => ({ value: "in_progress" }));
vi.mock("@beaver/agent-core/run-state/atoms", () => ({
    toolResultAtom: () => atom(undefined),
    getToolCallStatusFromResult: () => status.value,
}));
vi.mock("../../../react/agents/agentActions", () => ({
    pendingApprovalForToolcallAtom: () => atom(null),
    agentActionsForToolcallAtom: () => atom([]),
}));
vi.mock("../../../react/utils/toolCallLabelEnrich", () => ({ resolveToolCallLabelEnrich: async () => null }));
vi.mock("../../../react/components/agentRuns/GenericAgentActionView", () => ({ GenericAgentActionView: () => null }));

import { ToolCallPartView } from "../../../react/components/agentRuns/ToolCallPartView";
import { setHost } from "@beaver/agent-ui/host";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
afterEach(() => { act(() => root.unmount()); });

const showsPreview = async (toolStatus: string) => {
    status.value = toolStatus;
    const agentActionInStream = vi.fn(() => null);
    setHost({ components: { agentActionInStream } } as any);
    root = createRoot(document.createElement("div"));
    const part = { part_kind: "tool-call", tool_name: "create_note", tool_call_id: "call", args: {}, streaming_args: { title: "Draft" } };
    await act(async () => root.render(React.createElement(Provider, { store: createStore() },
        React.createElement(ToolCallPartView, { part, runId: "run", responseIndex: 0, runStatus: "in_progress" } as any))));
    return agentActionInStream.mock.calls.some(([props]: any[]) => props.streamingArgs);
};

it("previews a note while the model writes it", async () => { expect(await showsPreview("in_progress")).toBe(true); });
// The run goes on after a failed call, so the preview would stay beside the error.
it("drops the preview once the call has failed", async () => { expect(await showsPreview("error")).toBe(false); });
