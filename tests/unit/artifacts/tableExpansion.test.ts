// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { atom, createStore, Provider } from "jotai";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@beaver/agent-core/run-state/atoms", () => ({
    toolResultAtom: () => resultAtom,
    getToolCallStatusFromResult: () => "completed",
}));
vi.mock("@beaver/agent-core/run-state/jobCalls", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@beaver/agent-core/run-state/jobCalls")>()),
    openJobCallsAtom: atom([]),
}));
vi.mock("../../../src/services/agentRuns/jobWait", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/services/agentRuns/jobWait")>()),
    openAnswerRunIdAtom: atom(null),
}));
vi.mock("../../../react/agents/agentActions", () => ({
    pendingApprovalForToolcallAtom: () => atom(null),
    agentActionsForToolcallAtom: () => atom([]),
}));
vi.mock("../../../react/utils/toolCallLabelEnrich", () => ({
    resolveToolCallLabelEnrich: async () => null,
}));
vi.mock("../../../react/components/agentRuns/GenericAgentActionView", () => ({
    GenericAgentActionView: () => null,
}));
vi.mock("../../../react/components/agentRuns/ToolResultView", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../react/components/agentRuns/ToolResultView")>()),
    ToolResultView: () => React.createElement("div", null, "Result body"),
}));

import { ToolCallPartView } from "../../../react/components/agentRuns/ToolCallPartView";
import { toolExpandedAtom } from "../../../react/atoms/messageUIState";
import type { ToolReturnPart } from "@beaver/agent-core/agents/types";

const resultAtom = atom<ToolReturnPart | undefined>(undefined);
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
});

it.each([
    // A table write is a card that starts collapsed over its table view.
    { kind: "table result", tool: "create_table", expanded: false },
    // A failed table read opens on its recovery status.
    { kind: "table status", tool: "read_table", expanded: true },
    { kind: "ordinary result", tool: "list_tags", expanded: false },
])(
    "toggles $kind from its displayed default on the first click",
    async ({ kind, tool, expanded }) => {
        const store = createStore();
        store.set(resultAtom, {
            part_kind: "tool-return",
            tool_name: tool,
            tool_call_id: "call",
            content:
                kind === "table status"
                    ? { ok: false, error_code: "schema_changed" }
                    : { ok: true },
            ...(kind === "table result"
                ? {
                      metadata: {
                          view: {
                              view_type: "table",
                              record: {
                                  reference: {
                                      kind: "table",
                                      key: "u-ABCDEFGH",
                                      title: "Table",
                                  },
                                  change: "Created table",
                                  summary: { rows: 1, columns: 1 },
                              },
                          },
                      },
                  }
                : kind === "ordinary result"
                  ? {
                        metadata: {
                            view: {
                                view_type: "tag_list",
                                tool_name: "list_tags",
                                tags: [],
                                total_count: 1,
                            },
                        },
                    }
                  : {}),
        });
        container = document.createElement("div");
        document.body.append(container);
        root = createRoot(container);
        await act(async () =>
            root!.render(
                React.createElement(
                    Provider,
                    { store },
                    React.createElement(ToolCallPartView, {
                        part: {
                            part_kind: "tool-call",
                            tool_name: tool,
                            tool_call_id: "call",
                            args: {},
                        },
                        runId: "run",
                        responseIndex: 0,
                        runStatus: "completed",
                    }),
                ),
            ),
        );
        const button = container.querySelector<HTMLButtonElement>(
            "button[aria-expanded]",
        )!;
        expect(store.get(toolExpandedAtom("run:0:call"))).toBeUndefined();
        expect(button.getAttribute("aria-expanded")).toBe(String(expanded));

        act(() => button.click());
        expect(button.getAttribute("aria-expanded")).toBe(String(!expanded));
        expect(store.get(toolExpandedAtom("run:0:call"))).toBe(!expanded);
        expect(!!container.querySelector("#tool-result-call")).toBe(!expanded);

        act(() => button.click());
        expect(button.getAttribute("aria-expanded")).toBe(String(expanded));
        expect(!!container.querySelector("#tool-result-call")).toBe(expanded);
    },
);

it.each([
    ["find_patent_families", "Find patent families"],
    ["constructor", "Constructor"],
])("keeps the unfamiliar tool %s collapsed", async (tool, label) => {
    const store = createStore();
    store.set(resultAtom, {
        part_kind: "tool-return",
        tool_name: tool,
        tool_call_id: "call",
        content: { chapters: [] },
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
        root!.render(
            React.createElement(
                Provider,
                { store },
                React.createElement(ToolCallPartView, {
                    part: {
                        part_kind: "tool-call",
                        tool_name: tool,
                        tool_call_id: "call",
                        args: {},
                    },
                    runId: "run",
                    responseIndex: 0,
                    runStatus: "completed",
                }),
            ),
        ),
    );
    const button = container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(button.textContent).toContain(label);
    expect(button.getAttribute("aria-expanded")).toBe("false");

    act(() => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector("#tool-result-call")).toBeNull();
});

it("shows a failed table write's status under the title without expanding", async () => {
    const store = createStore();
    store.set(resultAtom, {
        part_kind: "tool-return",
        tool_name: "create_table",
        tool_call_id: "call",
        content: { ok: false, error_code: "declined" },
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
        root!.render(
            React.createElement(
                Provider,
                { store },
                React.createElement(ToolCallPartView, {
                    part: {
                        part_kind: "tool-call",
                        tool_name: "create_table",
                        tool_call_id: "call",
                        args: { title: "Study comparison" },
                    },
                    runId: "run",
                    responseIndex: 0,
                    runStatus: "completed",
                }),
            ),
        ),
    );
    const button = container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(button.textContent).toContain("Create Table");
    expect(button.textContent).toContain("Study comparison");
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
        "The table was declined. Nothing was created.",
    );
    expect(container.querySelector('[aria-label="Open table"]')).toBeNull();

    act(() => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector("#tool-result-call")).toBeNull();
});
