/** Instance-owned OS alerts. A click can outlive both the run and every window that showed it. */
import { config } from "../../package.json";
import { logger } from "@beaver/agent-core/platform/logger";
import type { UnseenOutcome } from "./agentRuns/runActivity";
import { getPref } from "../utils/prefs";
import type {
    WSAskUserQuestionRequest,
    WSBatchApprovalRequest,
    WSCreditConfirmationRequest,
    WSDeferredApprovalRequest,
} from "@beaver/agent-core/protocol/agentProtocol";

type VisibilityPolicy = "no_window_focused" | "chat_not_visible";
const VISIBILITY_POLICY: VisibilityPolicy = "no_window_focused";
const NOTIFICATION_ICON = `chrome://${config.addonRef}/content/icons/beaver.png`;
const COALESCE_WINDOW_MS = 400;
const alertName = (threadId: string) => `beaver-chat-${threadId}`;

export type InputRequest = WSDeferredApprovalRequest | WSAskUserQuestionRequest |
    WSCreditConfirmationRequest | WSBatchApprovalRequest;

export interface ChatSurface {
    windowId: string;
    threadId: string | null;
    visible: boolean;
    standalone: boolean;
    lastUsed: number;
}

interface Chat {
    threadId: string;
    name: string;
    generation: number;
}

/** Include Zotero windows without a chat, e.g. a separate reader. */
function anyZoteroWindowFocused(): boolean {
    try {
        const windows = Services.wm.getEnumerator(null as unknown as string);
        while (windows.hasMoreElements()) {
            const win = windows.getNext() as Window;
            if (!win.closed && win.document?.hasFocus?.()) return true;
        }
    } catch {
        // The window mediator may be unavailable during shutdown.
    }
    return false;
}

function shouldNotifySystem(threadId: string, policy: VisibilityPolicy): boolean {
    if (!anyZoteroWindowFocused()) return true;
    return policy === "chat_not_visible" && !surfaces().some(s => s.threadId === threadId && s.visible);
}

function surfaces(): ChatSurface[] {
    return Zotero.Beaver.agentRuns?.chatSurfaces() ?? [];
}

function describeApproval(action: WSDeferredApprovalRequest["action_type"]): string {
    switch (action) {
        case "confirm_extraction":
            return "Approve text extraction to let the task continue.";
        case "confirm_external_search":
            return "Approve an external literature search to let the task continue.";
        case "edit_note":
        case "edit_note_batch":
            return "Review a note edit to let the task continue.";
        case "edit_annotations":
            return "Review an annotation change to let the task continue.";
        case "edit_metadata":
            return "Review a metadata change to let the task continue.";
        default:
            return "An action is waiting for your approval.";
    }
}

function describeRequest(request: Exclude<InputRequest, WSDeferredApprovalRequest>): string {
    switch (request.event) {
        case "ask_user_question_request": {
            const questions = request.questions ?? [];
            return questions.length > 1
                ? `${questions.length} questions are waiting for your answer.`
                : questions[0]?.question?.trim() || "Answer a question to let the task continue.";
        }
        case "credit_confirmation_request":
            return `Confirm credit use. ${request.message}`;
        case "batch_approval_request":
            return `Review a batch of changes. ${request.message}`;
    }
}

function current(chat: Chat): boolean {
    const { account, presence } = Zotero.Beaver;
    return !Zotero.__beaverShuttingDown && account?.getGeneration() === chat.generation &&
        !!account.getSnapshot().session && !presence?.isDeleted(chat.threadId) && !presence?.isBeingDeleted(chat.threadId);
}

function alertsService() {
    return (Components.classes as any)["@mozilla.org/alerts-service;1"]
        .getService(Components.interfaces.nsIAlertsService);
}

/** A named, clickable Gecko alert. Its owner decides when a click is still relevant. */
export function showSystemAlert(name: string, title: string, body: string, observe: (topic: string) => void): void {
    const alert = (Components.classes as any)["@mozilla.org/alert-notification;1"]
        .createInstance(Components.interfaces.nsIAlertNotification);
    const text = body.replace(/\s+/g, " ").trim();
    alert.init(name, NOTIFICATION_ICON, title, text.length > 160 ? `${text.slice(0, 159).trimEnd()}…` : text, true, "");
    alertsService().showAlert(alert, { observe: (_subject: unknown, topic: string) => observe(topic) });
}

export function closeSystemAlert(name: string): void {
    try {
        alertsService().closeAlert(name);
    } catch {
        // Some platforms dismiss alerts themselves. Their callbacks are already revoked.
    }
}

export class SystemNotifications {
    private readonly pending = new Map<string, { timer: ReturnType<typeof setTimeout>; actions: Set<string> }>();
    private readonly shown = new Map<string, symbol>();

    constructor(
        private readonly openStandalone: (threadId: string) => Promise<unknown>,
        private readonly policy: VisibilityPolicy = VISIBILITY_POLICY,
    ) {}

    notify(chat: Chat, event: InputRequest | UnseenOutcome): void {
        const { threadId } = chat;
        if (!current(chat)) return;
        if (typeof event === "string" || event.event !== "deferred_approval_request") this.cancelPending(threadId);
        if (!this.enabled(threadId, event === "finished")) {
            this.drop(threadId);
            return;
        }
        if (event === "finished") {
            this.show(chat, `Finished: ${chat.name}`, "Your response is ready.");
        } else if (event === "failed" || event === "interrupted") {
            const title = event === "failed" ? "Response failed" : "Response interrupted";
            this.show(chat, `${title}: ${chat.name}`, "Open the chat for details.");
        } else if (event.event === "deferred_approval_request") {
            const queued = this.pending.get(threadId);
            if (queued) {
                queued.actions.add(event.action_id);
                return;
            }
            const actions = new Set([event.action_id]);
            const action = event.action_type;
            const timer = setTimeout(() => {
                this.pending.delete(threadId);
                if (!current(chat) || !this.enabled(threadId, false)) return;
                this.show(chat, chat.name, actions.size === 1 ? describeApproval(action)
                    : `${actions.size} actions are waiting for your decision.`);
            }, COALESCE_WINDOW_MS);
            this.pending.set(threadId, { timer, actions });
        } else {
            this.show(chat, chat.name, describeRequest(event));
        }
    }

    private enabled(threadId: string, finished: boolean): boolean {
        return getPref("enableSystemNotifications") === true &&
            (!finished || getPref("enableResponseCompleteNotifications") === true) &&
            shouldNotifySystem(threadId, this.policy);
    }

    private cancelPending(threadId: string): void {
        const queued = this.pending.get(threadId);
        if (queued) clearTimeout(queued.timer);
        this.pending.delete(threadId);
    }

    drop(threadId: string): void {
        this.cancelPending(threadId);
        if (!this.shown.delete(threadId)) return;
        closeSystemAlert(alertName(threadId));
    }

    clear(): void {
        for (const id of this.pending.keys()) this.cancelPending(id);
        for (const id of this.shown.keys()) this.drop(id);
    }

    private async open({ threadId, generation }: Chat): Promise<void> {
        const windows = surfaces();
        const target = windows.find(s => s.threadId === threadId && s.visible)
            ?? windows.find(s => s.threadId === threadId) ?? windows[0];
        if (!target) {
            await this.openStandalone(threadId);
            return;
        }
        // show-chat reveals the current chat without reloading or changing its draft.
        const command = target.standalone && target.threadId !== threadId ? "open-chat" : "show-chat";
        await Zotero.Beaver.runtime.dispatchWindowCommand(command, { windowId: target.windowId, threadId, generation });
    }

    private show(chat: Chat, title: string, body: string): void {
        const { threadId } = chat;
        const token = Symbol();
        try {
            // Gecko replaces by name. A late callback from the replaced alert
            // must never dismiss its successor or navigate another account.
            this.shown.set(threadId, token);
            showSystemAlert(alertName(threadId), title, body, topic => {
                if (this.shown.get(threadId) !== token) return;
                if (topic === "alertfinished") this.shown.delete(threadId);
                if (topic !== "alertclickcallback") return;
                this.drop(threadId);
                if (current(chat)) void this.open(chat).catch(error =>
                    logger(`systemNotifications: Failed to open chat: ${error}`, 1));
            });
        } catch (error) {
            this.drop(threadId);
            logger(`systemNotifications: Failed to show notification: ${error}`, 1);
        }
    }
}
