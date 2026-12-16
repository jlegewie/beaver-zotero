import { ColumnOptions, DialogHelper } from "zotero-plugin-toolkit";
import { config, version } from "../package.json";
import { ChatDrafts } from './services/threads/chatDrafts';
import { ThreadRepository } from './services/threads/threadRepository';
import { ThreadPresence } from './services/threads/threadPresence';
import hooks from "./hooks";
import { createBackgroundTaskSource } from "./utils/backgroundTasks";
import { BeaverInstance } from './runtime/instance';
import { BackgroundExtractor } from "./services/backgroundExtractor";
import type { NewItemWatcher } from "./services/backgroundProcessing/newItemWatcher";
import type { ReconcilerService } from "./services/backgroundProcessing/reconciler";
import { CitationService } from "./services/CitationService";
import { BeaverDB } from "./services/database";
import { DocumentCache } from "./services/documentCache";
import { LibraryMutations } from './services/libraryMutations';
import { LibraryOperations } from './services/libraryOperations';
import { DeferredCommits } from './services/committedTransaction';
import { OpenTransactionWatch } from './services/openTransaction';
import { ItemImportService } from './services/itemImport/service';
import { InstanceExport } from './services/export/instanceExport';
import { InstanceImages } from './services/images/instanceImages';
import { NotePreviews } from './services/notePreviews';
import { OcrCompletionSignals } from './services/ocr/ocrCompletion';
import { AIProvider } from "./services/OpenAIProvider";
import { createSyncPauseService } from './services/syncPause';
import { createZToolkit } from "./utils/ztoolkit";

class Addon {
    public localEndpoints?: import("./services/instanceLocalEndpoints").InstanceLocalEndpoints;
    public drafts = new ChatDrafts();
    public threads = new ThreadRepository();
    // A run session's holders and owners end with the session, which the
    // registry knows: neither service keeps a record of each ended session.
    public presence = new ThreadPresence((holder) => this.agentRuns?.ownerEnded(holder) ?? false);
    public documents?: import("./services/instanceDocuments").InstanceDocuments;
    public background?: import("./services/instanceBackground").InstanceBackground;
    public backgroundTasks = createBackgroundTaskSource();
    public preferences?: import("./services/instancePreferences").InstancePreferences;
    public account?: import("./services/instanceAccount").InstanceAccount;
    public tableFills?: import("./services/tableFills/service").InstanceTableFills;
    public pdfRecovery?: import("./services/pdfRecovery/service").InstancePdfRecovery;
    public agentRuns?: import("./services/agentRuns/registry").InstanceAgentRuns;
    public notePreviews = new NotePreviews();
    public syncPause = createSyncPauseService();
    public mutations = new LibraryMutations(
        token => {
            this.notePreviews.setMutationActive(true);
            this.syncPause.pauseSyncForMutatingRun(token);
        },
        token => {
            this.notePreviews.setMutationActive(false);
            this.syncPause.scheduleResumeAfterRun(token);
        },
        (owner) => this.agentRuns?.ownerEnded(owner) ?? false,
    );
    public libraryOperations = new LibraryOperations();
    public deferredCommits = new DeferredCommits();
    public transactionWatch = new OpenTransactionWatch();
    public itemImport = new ItemImportService();
    public exporter = new InstanceExport();
    public images = new InstanceImages();
    public runtime = new BeaverInstance();
    /** Remote attachment files recently reported missing (404); see attachmentSource.ts. */
    public remoteMissingFiles = new Map<string, number>();
    public data: {
        alive: boolean;
        config: typeof config;
        // Env type, see build.js
        env: "development" | "production";
        ztoolkit: ZToolkit;
        locale?: {
            current: any;
        };
        prefs?: {
            window: Window;
            columns: Array<ColumnOptions>;
            rows: Array<{ [dataKey: string]: string }>;
        };
        dialog?: DialogHelper;
    };
    public aiProvider?: AIProvider;
    public citationService?: CitationService;
    public db?: BeaverDB;
    public documentCache?: DocumentCache;
    public backgroundExtractor?: BackgroundExtractor;
    public processingReconciler?: ReconcilerService;
    public newItemWatcher?: NewItemWatcher;
    public pluginVersion?: typeof version;
    /** Gates background OCR, which is off: always false. */
    public hasOcrAccess: boolean = false;
    /** Backend OCR entitlement. */
    public hasOcrEntitlement: boolean = false;
    /** The user accepted the OCR upload consent (stored on the backend). */
    public ocrConsented: boolean = false;
    /** Most pages a scan may have for OCR, with or without the entitlement; null while OCR isn't offered. */
    public ocrMaxPages: number | null = null;
    /** Completion signals for attachments' OCR jobs, which reads wait on. */
    public readonly ocrCompletions = new OcrCompletionSignals();
    /** Instance-owned cloud search-index entitlement */
    public hasSearchIndexAccess: boolean = false;
    public searchableLibraryIds: number[] = [];
    public libraryScopeInitialized: boolean = false;
    /** Incremented whenever a library leaves `searchableLibraryIds`. */
    public libraryRevocations: number = 0;
    // Lifecycle hooks
    public hooks: typeof hooks;
    // APIs
    public api: object;
    
    constructor() {
        this.data = {
            alive: true,
            config,
            env: __env__,
            ztoolkit: createZToolkit()
        };
        this.hooks = hooks;
        this.api = {};
    }
}

export default Addon;
