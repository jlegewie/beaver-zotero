import { ZoteroLibrary } from "./zotero";

/** A portable access method. Only the device knows whether it has signed in. */
export interface InstitutionLibrary {
    id: string;
    name: string;
    kind: 'openathens' | 'ezproxy' | 'saml' | 'vpn';
    prefix: string;
}

export interface LibraryAccessSettings {
    revision: number;
    /** In preference order, default first. */
    libraries: InstitutionLibrary[];
}

export interface ExcludedLibrary {
    type: 'user' | 'group';
    group_id?: number | null;
}

export type CreditPlanStatus = "none" | "active" | "past_due" | "canceled";

export interface ProfileBalance {
    pagesRemaining: number;
    /** Spendable now — zero unless billing status allows subscription credits. */
    subscriptionChatCreditsRemaining: number;
    /** Spendable now — zero once the purchased pool has expired. */
    purchasedChatCreditsRemaining: number;
    chatCreditsRemaining: number;
    /** Allowance + rollover the current period can draw on; zero when ineligible. */
    subscriptionCreditLimit: number;
    rolledOverCredits: number;
    monthlyCredits: number;
    monthlyCreditsUsed: number;
}

/**
 * Subscription status enum (based on SubscriptionStatus)
 * @deprecated Still used by the WS protocol in agentProtocol.ts
 */
export enum SubscriptionStatus {
    FREE = "free",
    ACTIVE = "active",
    PAST_DUE = "past_due"
}

/**
 * Charge type for chat requests (determines billing method)
 */
export enum ChargeType {
    SUBSCRIPTION_CREDIT = "subscription_credit",
    USER_API_KEY = "user_api_key",
    USAGE_BASED_BILLING = "usage_based_billing",
    APP_KEY_FALLBACK = "app_key_fallback",
    BYOK_PLUS_TOOLS = "byok_plus_tools"
}

/**
 * Credit breakdown for the profile
 */
export interface CreditBreakdown {
    subscriptionRemaining: number;
    rolledOverCredits: number;
    purchasedCredits: number;
    purchasedExpiresAt: string | null;
    total: number;
}

/**
 * Credit plan for the profile
 */
export interface CreditPlan {
    plan: string | null;
    status: CreditPlanStatus;
    monthlyCredits: number; // monthly credits for the plan
    periodEnd: string | null; // period end date
    monthlyResetAt: string | null; // annual plans: next intra-year credit reset
    cancelAtPeriodEnd: boolean; // whether to cancel at period end
    pendingDowngrade: boolean; // whether a downgrade is pending at period end
}

/**
 * Processing mode determines where document processing happens
 * - FRONTEND: Documents processed client-side (free users, paid users before indexing)
 * - BACKEND: Pre-indexed server-side data (paid users after indexing complete)
 */
export enum ProcessingMode {
    FRONTEND = "frontend",
    BACKEND = "backend"
}

/** The request that earned a feature-credit task: its agent run. */
export interface FeatureCreditSource {
    run_id: string | null;
}

/** One feature-credit task as the server reports it. */
export interface FeatureCreditTask {
    /** Task key, e.g. `annotate`. Keys this client does not know are ignored. */
    key: string;
    credits: number;
    /** When the reward was granted; null while the task is open. */
    completed_at: string | null;
    source: FeatureCreditSource | null;
}

/**
 * Feature-credit tasks for the account, in display order: the ones it can
 * still earn and the ones it earned. A task is earned by sending its action
 * from the task's setup card.
 */
export interface FeatureCreditsStatus {
    tasks: FeatureCreditTask[];
}

/**
 * Profile interface representing user profile data (based on SafeProfileModel)
 */
/** OCR for scanned PDFs as the backend offers it. */
export interface OcrOffer {
    /** Most pages a scan may have for OCR, for every user. */
    max_pages: number;
    /** Whether this user's plan includes OCR. */
    included: boolean;
}

export interface SafeProfileModel {
    user_id: string;             // UUID
    
    // Subscription
    current_plan_id: string;     // UUID

    // Credit plan (LLM credit subscription)
    credit_plan: string | null;  // 'plus' (or null if no active credit plan)
    credit_plan_status: CreditPlanStatus;
    credit_plan_monthly_credits: number;
    credit_period_start: string | null;
    credit_period_end: string | null;
    credit_monthly_reset_at: string | null;
    credit_cancel_at_period_end: boolean;
    credit_pending_downgrade: boolean;
    // A subscription payment failed and Stripe is retrying it (absent from
    // older servers).
    payment_past_due?: boolean;
    // While a failed renewal's grace runs: when plan credits stop.
    payment_grace_ends_at?: string | null;
    rolled_over_credits: number;
    purchased_credits_expires_at: string | null;
    
    // Zotero integration and settings
    zotero_user_id: string | null;
    zotero_local_ids: string[] | null;
    use_zotero_sync: boolean;

    // Consent and authorization status: Database sync (Pro plan)
    has_authorized_access: boolean;
    consented_at?: Date | null;
    has_completed_onboarding: boolean;

    // Consent and authorization status: Free plan
    has_authorized_free_access: boolean;
    free_consented_at?: Date | null;

    // Plan transition flags
    pending_upgrade_consent: boolean;
    pending_downgrade_ack: boolean;
    data_deletion_scheduled_for?: Date | null;

    // User preferences
    consent_to_share: boolean;
    email_notifications: boolean;
    libraries?: ZoteroLibrary[];
    excluded_libraries?: ExcludedLibrary[];

    // First-run state (migration 20260430000001)
    first_run_completed_at: string | null;
    first_run_completion_kind: string | null;

    // Feature-credit tasks. Null (or absent from older servers) when the
    // feature is off for this account.
    feature_credits?: FeatureCreditsStatus | null;
    
    // Balances
    standard_page_balance: number;
    purchased_standard_page_balance: number;

    // Chat credits
    chat_credits_used: number;
    purchased_chat_credits: number;

    // Spendable balances, computed by the backend from billing status and
    // purchased-credit expiry. The raw allowance/rollover/used fields above
    // describe the plan and the current period; these are what the account can
    // actually spend, so any displayed balance or has-credits check must read
    // these instead of recomputing from the raw fields.
    available_subscription_credits: number;
    available_purchased_credits: number;
    subscription_credit_limit: number;

    // Indexing status for backend processing mode
    indexing_complete: boolean;

    // Data migration version
    data_version: number;
    data_migrated_at: string | null;

    // OCR entitlement. Never read a `has_ocr_access` field: plugins through
    // 0.30.0 start background OCR on it, so the backend does not send it.
    /**
     * OCR as Beaver offers it: the page limit for every user, and whether this
     * user's plan includes it. Null or absent while OCR isn't offered at all.
     */
    ocr?: OcrOffer | null;
    /** The user's answer to the OCR upload consent; null until asked. Absent from older backends. */
    ocr_consent?: 'accepted' | 'declined' | null;

    // Cloud search-index entitlement
    has_search_index_access: boolean;

    // Copy-only label for the background-processing welcome popup
    indexing_plan_label: 'pro' | 'search' | null;
}

/**
 * Profile payload returned by the backend. The backend still attaches a frozen
 * legacy `plan` object for older clients; this client does not read it.
 */
export type SafeProfileWithPlan = SafeProfileModel;
