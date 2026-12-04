/**
 * Built-in actions — always shipped with the plugin.
 *
 * These are defined in code so they can be improved across updates without
 * being frozen by user edits. User overrides are stored separately in the
 * `beaver.actions` preference via ActionCustomizations.
 */

import { Action } from '@beaver/agent-core/types/actions';
import { ARCHIVED_ACTIONS } from './archivedActions';



/** Default built-in actions for Beaver. */
export const BUILTIN_ACTIONS: Action[] = [

    // ═══════════════════════════════════════════════════════════════════
    // TARGET TYPE: items (single or multiple selected items)
    // ═══════════════════════════════════════════════════════════════════

    {
        id: 'builtin-summarize',
        name: 'summarize',
        title: 'Summarize',
        description: 'Write a Zotero note summarizing each item so you can recall it at a glance.',
        text: 'Summarize the attached item(s) so I can quickly recall what each says and decide whether to read it in full.\n\nSteps:\n1. Understand the content of each attached document. For shorter articles, read the full document. For longer articles or books, use the extract tool to create a detailed summary. If the extract tool is not available, read relevant sections of the attached document. If multiple items are attached, handle each separately and write one note per item, preferring the extract tool over reading each document in full.\n2. Match the summary to the document type: for empirical papers cover the research question, data and methods, key findings, and conclusions; for theoretical or review work cover the aim, main arguments, and contribution; for books cover the purpose, structure, and central claims.\n3. Save each summary as a Zotero note attached to the item.\n\nFormat: 200-400 words with short bold section headings and prose under each (no bullet lists). Support every substantive claim with citations to specific passages in the document.\n\nIf no full text is available, base the summary on the abstract and metadata and say so at the top of the note. If my message names a specific focus, emphasize it.',
        argumentHint: 'Optional: what to focus on, e.g. methods or findings',
        targets: ['items', 'attachment'],
        category: 'write',
        sortOrder: 100,
    },

    {
        id: 'builtin-fit-research',
        name: 'fit-into-library',
        title: 'How does this fit into my library?',
        description: 'Position this paper against the rest of your library. What it supports, challenges, and extends.',
        text: 'Show me how this paper relates to the rest of my library.\n\nSteps:\n1. Identify the paper\'s core question, method, and main claims. The abstract is often enough; read the full text only for a short article. For a long document or book, use the extract tool if available (ask for the research question, methods, and main findings) instead of reading it end to end. Otherwise read the introduction and conclusion.\n2. Search my library from several angles — same topic, same method, same phenomenon. To compare against the most relevant matches, use the extract tool if available to pull each one\'s question, method, and findings; otherwise read their most relevant passages.\n3. Write the result as a Zotero note attached to the item.\n\nThe note should contain: a short paragraph positioning the paper within my library; what it builds on or supports, what it challenges or complicates, and what it extends; a comparison table (paper, relationship, key difference); and a closing sentence on what this paper adds that my library did not already have. Cite every library paper you mention.\n\nIf little in my library relates to it, say so directly instead of forcing weak connections, and note that this paper opens a new area for me. If multiple items are attached, handle each in turn.',
        argumentHint: 'Optional: what to compare, e.g. argument, method, or findings',
        targets: ['items', 'attachment'],
        category: 'research',
        sortOrder: 110,
    },

    {
        id: 'builtin-find-similar',
        name: 'find-similar',
        title: 'Find similar papers',
        description: 'Search for research outside of your library to find closely related work.',
        text: 'Find papers closely related to this item.\n\nSteps:\n1. Identify what makes this paper distinctive: its topic, method, data or population, and central claim. The abstract and metadata are usually enough; for a long document without a useful abstract, use the extract tool if available instead of reading it.\n2. Run external searches from more than one of those angles so the results are not one-dimensional. If external search is not available, say so in one line and tell me I can switch to the Beaver model or enable Plus Tools in settings, then search my own library from those same angles instead. Never present library results as if they were new work found outside it.\n3. Check which results are already in my library.\n\nFormat: a ranked list of up to 8 papers. For each, give authors (year), title, and one sentence on why it is relevant. Clearly mark the papers I already have, and cite the rest as external references so I can add them. If you fell back to searching my library, say so at the top and mark every result as one I already have.\n\nIf the item has no abstract or full text, work from the title and metadata and say so. If my message names a specific kind of similarity (same method, same data, competing argument), prioritize it. If multiple items are attached, handle each separately.',
        argumentHint: 'Optional: similar how, e.g. method, data, or theory',
        targets: ['items', 'attachment'],
        category: 'research',
        sortOrder: 120,
    },

    {
        id: 'builtin-tag-items',
        name: 'auto-tag',
        title: 'Auto-tag',
        description: 'Assign consistent Zotero tags to the selected items, reusing your existing tags.',
        text: 'Assign tags to the attached items.\n\nSteps:\n1. Look at my existing tags first and reuse them wherever they fit, matching my style and level of granularity. If my message states a naming convention (casing, separators, a prefix, a fixed vocabulary), every tag you apply must follow it exactly.\n2. Work from each item\'s abstract and metadata and assign 1-4 subject tags covering the topic and, where clear, the method. Many items have no abstract: tag those from the title where the topic is clear, and open the attachment only for a handful of genuinely ambiguous ones — do not try to read full text across a large batch.\n3. Be consistent: items on the same subtopic must share the same tags, but decide per item — if one tag set ends up covering most of the items, you are generalizing instead of tagging. Prefer tags several items can share: a tag only one item would carry is too narrow, so use a broader one unless I asked for detailed tags. Create a new tag only when nothing existing fits. Keep new tags 1-3 words and format them the way my manual tags are formatted (casing, separators); use lowercase only when my manual tags follow no clear convention.\n\nFor more than about 50 items, run this as one batch job over all of them; below that, tag them directly.\n\nWhen done, show a table of items and their assigned tags, marking newly created tags so I can spot vocabulary drift; for a large set, give the counts and a representative sample instead of every item. Cover every attached item, and if any were tagged from the title alone or left untagged, list them explicitly instead of presenting the job as complete.',
        targets: ['items', 'collection'],
        category: 'organize',
        sortOrder: 140,
    },

    {
        id: 'builtin-sort-into-collections',
        name: 'sort-into-collections',
        title: 'Sort into collections',
        description: 'File the selected items into the collections where they best belong.',
        text: 'File the attached items into my existing collections.\n\nSteps:\n1. Review my collections (including sub-collections) to understand how my library is organized.\n2. Add each item to the collection or collections where it clearly belongs — the best one or two, not every plausible match. Never remove an item from a collection it is already in.\n3. If an item fits no existing collection, do not force it: list it separately and suggest a sensible new collection name for it.\n\nFor more than about 50 items, run this as one batch job over all of them; below that, file them directly.\n\nWhen done, show a table of items and where each was filed, with the no-fit items and suggested new collections at the end; for a large set, give the counts per destination and a representative sample instead of every item.',
        targets: ['items', 'collection'],
        category: 'organize',
        sortOrder: 150,
    },

    // Revived under its original id (previously archived) so users who kept
    // running `/fix-metadata` keep their command, overrides, and history.
    {
        id: 'builtin-fix-metadata-recent',
        name: 'fix-metadata',
        title: 'Fix metadata',
        description: 'Fill in missing abstracts, DOIs, and other core fields, verified against external sources for a set of items or everything in a collection.',
        text: 'Fix missing or incomplete metadata for the attached items or everything in a collection.\n\nSteps:\n1. Check each item\'s metadata with `get_metadata`: the abstract, DOI, authors, year, and publication or publisher. Focus on what is genuinely missing or clearly wrong (a title in ALL CAPS, a noun where an author should be). Skip fields that are legitimately absent for the item type, such as a DOI for a book.\n2. Get correct values from `lookup_work` (by DOI, ISBN, or exact title) rather than guessing. If nothing reliable turns up, read only the first page or two of the attachment; do not extract whole documents for metadata. Leave a field empty rather than filling it with a guess.\n3. Apply the fixes with `edit_metadata`, one item at a time, changing only the fields that were missing or wrong.\n\nFor more than about 30 items, run this as one batch job over all of them; below that, fix them directly. Most items in a screening pass need nothing; that is expected.\n\nWhen done, report what you changed grouped by item, and list the items where a field is still missing because you could not verify a value; for a large set, give the counts per field and a representative sample instead of every item.',
        argumentHint: 'Optional: what to fix, e.g. abstracts or DOIs',
        targets: ['items', 'collection'],
        category: 'organize',
        sortOrder: 160,
    },

    // ═══════════════════════════════════════════════════════════════════
    // TARGET TYPE: attachment (PDF/EPUB open in reader or selected)
    // ═══════════════════════════════════════════════════════════════════

    {
        id: 'builtin-skim-paper',
        name: 'skim',
        title: 'Skim this paper',
        description: 'Add highlight annotations to key passages so you can grasp the paper in a few minutes.',
        text: 'Help me skim this document by highlighting only what I need to read to get the gist.\n\nSteps:\n1. Find the passages that carry the document: the central argument and contribution, the data and methods, the main findings, and the key conclusions. For non-empirical work (theory, review, book chapter), target the central claims, the key evidence they rest on, and the conclusions instead. Read a short article in full; for a long document or book, do not read it end to end — locate the key sections first (with the extract tool or in-attachment search, if available) and read only those pages.\n2. Create 4-8 highlight annotations of 2-3 sentences each. Prefer the body of the document over the abstract and introduction, which I can skim myself. Be extremely selective — reading only the highlights should take a few minutes.\n3. End with a short structured summary: **Central argument and contribution** — 1-2 sentences citing the relevant highlights — then the same for **Data and methods**, **Main findings**, and **Conclusions**, adapting the headings if the document type requires it.\n\nIf my message names a specific focus, weight the highlights toward it.',
        argumentHint: 'Optional: what to focus on while skimming',
        targets: ['attachment'],
        category: 'annotate',
        sortOrder: 108,
    },

    {
        id: 'builtin-color-code',
        name: 'color-code',
        title: 'Color-code this paper',
        description: 'Add color-coded highlights for question, methods, results, and limitations.',
        text: 'Color-code this document with highlight annotations so I can navigate it at a glance:\n- Yellow: the research question, aim, or central argument\n- Green: data and methods\n- Blue: main results and findings\n- Purple: limitations, caveats, and open questions\n\nIf the document has no empirical sections (theory, review, essay), adapt the legend — yellow for central claims, green for the evidence or literature supporting them, blue for implications, purple for limitations — and state the adapted legend in your summary. If my message gives a different scheme, names only some of these colors, or says how selective to be, follow my message for the colors and how much to highlight.\n\nFollow these rules:\n- Leave the annotations already in this document as they are, whoever made them: never recolor, re-comment, move, or delete them. If the attachment already has more than 4 annotations, check them first only so you do not highlight a passage that is already highlighted.\n- Unless I say otherwise, be selective: highlight only short, high-signal passages in the main body, and skip background and literature review.\n- Each highlight is 1-3 consecutive sentences within one paragraph, never a whole paragraph or section. To mark a longer passage, add a note annotation instead.\n- Add a brief comment to each highlight noting what it captures.\n- For long books, do not read it end to end — locate the key sections first (with the extract tool or in-attachment search, if available) and work from those.\n\nWhen finished, write a short summary organized by color (🟨, 🟩, 🟦, 🟪): state the legend, then 1-2 sentences per color citing its annotations.',
        argumentHint: 'Optional: your own color scheme or focus',
        targets: ['attachment'],
        category: 'annotate',
        locked: true,
        sortOrder: 105,
    },

    {
        id: 'builtin-extract-references',
        name: 'key-references',
        title: 'Find key references from this paper',
        description: 'Identify key references in this paper, and whether you already have them.',
        text: 'Identify the references this paper most depends on, so I can decide what to read next.\n\nSteps:\n1. Pick the 3-5 cited works that are genuinely load-bearing: foundational to its argument, the source of its method or data, or the main position it argues against. Judge by the role each reference plays in the text, not by how often it is cited. Read a short article in full; for a long document, focus on the framing sections and the bibliography, and use the extract tool (if available) or in-attachment search to see how the key works are actually used.\n2. For each key reference, explain in 1-2 sentences what role it plays in this paper.\n3. Search my library to check whether I already have each one. For the ones I am missing, look them up with `lookup_work` — it resolves known references by title, DOI, or ISBN and does not need external search — and cite them as external references so I can add them.\n\nFormat: a numbered list with the reference, its role in the paper, and whether it is already in my library. If the bibliography is not readable (e.g. a scanned PDF), say so and work from the citations you can read in the text.\n\nExample output:\n 1. **Davis (ed.)**, *Policing the Black Man: Arrest, Prosecution, and Imprisonment* (2018) <citation id="1-XKL32LOP"/> — In your library.\n Supplies the paper\'s central framing of disparate policing outcomes; the argument builds directly on its account of how discretion compounds at each stage of the process.\n Key passages: <citation id="1-ABC123D4" loc="s86-88"/> <citation id="1-ABC123D4" loc="s176-177"/>\n 2. **Smith**, *A Theory of Discretionary Enforcement* (2023) <citation external_id="W2141613219"/> — Not in your library (added as an external reference so you can import it).\n The main position the paper argues against; its model of enforcement as neutral is the foil the authors spend the second half rebutting.\n Key passages: <citation id="1-ABC123D4" loc="s23-24"/> <citation id="1-ABC123D4" loc="s298"/>\n [additional references]\n [short recap]\n',
        targets: ['attachment'],
        category: 'research',
        sortOrder: 230,
    },

    // ═══════════════════════════════════════════════════════════════════
    // TARGET TYPE: collection (a collection is selected in sidebar)
    // ═══════════════════════════════════════════════════════════════════

    {
        id: 'builtin-collection-gaps',
        name: 'find-gaps',
        title: 'What am I missing in this collection?',
        description: 'Analyze this collection and suggest papers that fill its most important gaps.',
        text: 'Analyze this collection and tell me what is missing.\n\nSteps:\n1. Survey the collection: the topics, methods, populations or cases, time periods, and perspectives it represents.\n2. Identify 2-4 specific gaps — subtopics, methods, or viewpoints that the collection\'s own scope implies but does not cover. Anchor each gap in what the collection is evidently about; do not invent adjacent topics.\n3. For each gap, use external search to find strong papers that would fill it. Also check whether good candidates are already in my library but outside this collection. If external search is not available, say so in one line and tell me I can switch to the Beaver model or enable Plus Tools in settings, then base your suggestions only on my library and on works actually cited in the collection\'s items. Never invent a DOI or a title in order to look it up — look up only references you have actually seen.\n\nFormat: organize by gap. For each, give 1-2 sentences on what is missing and why it matters, then the suggested papers (up to 8 total across all gaps), each with a one-sentence rationale, cited as external references. Mark any suggestion that is already elsewhere in my library.\n\nIf the collection is small (under about 5 items), say the analysis is provisional and interpret its scope generously.',
        argumentHint: 'Optional: what kind of gaps to look for',
        targets: ['collection'],
        category: 'research',
        sortOrder: 400,
    },

    {
        id: 'builtin-collection-organize-sub-collections',
        name: 'organize-sub-collections',
        title: 'Organize into thematic sub-collections',
        description: 'Propose and create thematic sub-collections for the items in this collection.',
        text: 'Organize the items in this collection into thematic sub-collections.\n\nSteps:\n1. Review existing sub-collections and whether they contain any items. Reuse existing sub-collections whenever they fit.\n2. Design a scheme of roughly 3-7 sub-collections with clear, mutually distinct themes and reasonably balanced sizes. Prefer themes that reflect how the material would actually be used, not surface keywords. If my message specifies an organizing principle (by method, by period, by debate), use it.\n3. Lay out the proposed scheme in your message first — each sub-collection with an item count and 2-3 example items. State it as your recommendation and keep going; do not stop to ask me to confirm it, since I approve the changes themselves as you call the tools. Ask me a question only if the scheme turns on a choice you genuinely cannot make for me (e.g. which organizing principle to use), and then ask that one question with the concrete alternatives as options.\n4. Create the new sub-collections first, then add each item to the one where it belongs — for more than about 40 items directly in this collection, as one batch job over them (not those already in a sub-collection). Items that fit nowhere stay where they are — list them at the end rather than forcing them in.\n\nFinish with a summary of the final structure.',
        argumentHint: 'Optional: how to organize, e.g. by theme, method, or time period',
        targets: ['collection'],
        category: 'organize',
        sortOrder: 430,
    },

    // ═══════════════════════════════════════════════════════════════════
    // TARGET TYPE: global (no specific context, library-wide)
    // ═══════════════════════════════════════════════════════════════════

    // Binds to a selected collection or items when there is one, and
    // otherwise reviews a topic. Keep the id and name stable: customizations
    // in `beaver.actions` key off the id, and users type `/literature-review`.
    // The method (scoping, search, size tiers, structure, delivery) comes
    // from the backend's `research_reports` capability; keep it out of this
    // text, which the model reads as the user's own instructions and would
    // follow over the capability where they disagree. The text carries only
    // what the attached context means, the user-facing defaults, and a
    // minimal fallback for backends without the capability.
    {
        id: 'builtin-collection-literature-review',
        name: 'literature-review',
        title: 'Write a literature review',
        description: 'Write a thematic, cited literature review as a Zotero note from a collection, selected papers, or a topic.',
        text: 'Write a literature review. Load the `research_reports` capability and follow its process.\n\nIf my message asks for something other than a review, such as checking the claims in a draft, finding passages or answering a question about a few papers, do that instead.\n\nWhat to review:\n- If a collection, saved search, or view is attached, review it.\n- If two or more items are attached, review those items.\n- If a research table is attached, or open while my message names no topic, review the papers in the table.\n- Otherwise, review the topic in my message. If I named no topic, ask me what to cover.\n\nWrite a full draft unless my message asks for an outline or a single section, and follow what my message says about purpose, length, structure and citation style.\n\nIf that capability is not available: organize by theme rather than paper by paper, cite specific passages for each claim, and save the review as a Zotero note.',
        argumentHint: 'Topic, purpose, and length, e.g. "grant background, 2,000 words" or "outline"',
        targets: ['items', 'collection', 'global'],
        category: 'write',
        sortOrder: 502,
    },

    {
        id: 'builtin-start-project',
        name: 'start-project',
        title: 'Find sources for a new project',
        description: 'Create a new Zotero collection and populate it from your library and external search.',
        text: 'Set up a new research project in my library.\n\nFirst decide what my message asks for:\n- Something other than finding sources, such as a question about one paper, a summary, notes on a paper or help with my writing: do that instead and do not create a collection.\n- A research question about a topic: answer it from the papers you find, with citations, before you propose any change to my library, then set up the project.\n- A file, list or paper I refer to that is not attached: say that you cannot see it and ask me to attach it.\n- A list of references, or all papers on a topic: import every clearly relevant one, not a sample.\n\nSteps:\n1. Confirm the scope: restate the project topic in one sentence. If I did not name a topic, or it is too broad to search well, ask me a clarifying question before continuing.\n2. Search my library from several angles for items clearly relevant to the topic.\n3. If available as tools, search external sources for important work that is not yet in my library: an academic database from several angles (PubMed as well for a biomedical or clinical topic), web search for reports and other grey literature, and clinical trials only when the topic is a treatment or intervention tested in people. Search more broadly when my library has little on the topic.\n4. Choose the new papers to import: only clearly relevant ones, never weaker papers added to reach a number. Among equally relevant papers, prefer ones with an open-access PDF.\n5. I may have to approve each change to my library, so combine them if possible: create a new collection with a short, descriptive name, passing the relevant library items in the same call (do not remove them from any other collection), then import all new papers into it with one create_items call. Never copy a whole existing collection into the new one; when nearly all of one fits the project, link it instead.\n   - Do not add papers to an existing collection I did not choose or select, even a broader one that covers the topic: create the new collection inside it. A collection named for exactly this topic that holds only a few papers is the project folder.\n   - If I asked what is missing from an existing collection, that collection is the project: do not create a new one or re-file the items it already holds, and import the new papers into it.\n   - If I asked what is missing from a document such as a chapter or draft, check candidates against the works it cites and add only works it does not cite.\n6. Close with a short summary in this format:\n\n**Collection:** [the new collection, linked]\n\n**From your library ([number] added):** one or two sentences on what these papers cover, citing the 2-3 most central ones.\n\n**New papers ([number] imported, [number] with a PDF):**\n1. **Smith (2019).** Title. *Journal* — one sentence on why it matters for this project, ending with a citation to the imported item.\n2. ... (one entry per imported paper)\n\nLeave out the new papers section if you imported none. If my library had little on the topic, or an import failed, say so in one line. End with one next step, such as "**Next step:** I can write a Zotero note with an overview of the literature in this collection."',
        argumentHint: 'Topic or research question',
        targets: ['global'],
        category: 'research',
        locked: true,
        sortOrder: 505,
    },

    // Binds to a selected collection or items when there is one, and
    // otherwise builds the table from a topic.
    {
        id: 'builtin-research-table',
        name: 'table',
        title: 'Create a research table',
        description: 'Ask the same questions of every paper in a collection, a selection, or on a topic.',
        text: 'Create a research table that asks the same questions of every paper.\n\nIf my message asks for something else, such as adding a citation, finding where a paper or book discusses something, finding which papers discuss something without questions to ask of each, pulling values or findings out of one paper, or checking a claim, do that instead and do not create a table. A table needs at least three papers answering the same questions.\n\nSteps:\n1. Determine the papers:\n   - If a collection, saved search, or view is attached, the table covers it.\n   - If two or more items are attached, the table covers those items.\n   - Otherwise, the table covers the topic in my message: search my library from several angles and use the papers clearly on that topic, including a single attached paper if it fits. If my message names no topic, ask me what the table should cover, or, when one paper is attached, which papers to compare it with.\n   When the table covers attached papers, my message says what to compare, not which papers to include.\n2. Decide what to compare. If my message says, build the columns around that. Otherwise, skim the titles and abstracts (a representative sample for a large collection) to see what the papers have in common, then pick the 4-6 questions a researcher in this field would most want answered side by side, such as the research question, design, data or sample, setting, and main finding. Adapt them to these papers rather than using a generic template.\n3. Make each column one specific question that a single paper can answer on its own. Leave out questions most papers will not report and questions that only make sense across papers, such as which study is strongest.\n4. Create the table and file it in the collection its papers come from, if they come from one. I can review and edit the papers and columns on the create card, so do not ask me to confirm them in chat first.',
        argumentHint: 'Topic, or what to compare, e.g. methods or findings',
        targets: ['items', 'collection', 'global'],
        category: 'research',
        locked: true,
        sortOrder: 506,
    },

    {
        id: 'builtin-whats-new',
        name: 'discover',
        title: 'Discover new research',
        description: 'Find notable recent or influential papers in your area that are not yet in your library.',
        text: 'Find notable research I should know about in my area of interest.\n\nStep 1. Determine the focus: if I named a topic or question, use that. Otherwise, infer what I am currently working on from my most recent \nadditions. If there are multiple plausible topics, proceed with the most likely one and note the alternatives in your response; only ask me to choose when you genuinely cannot tell which I mean.\n\nStep 2. Run 1-2 parallel topic searches in my own library to understand what I already have in my library.\n\nStep 3. Run 2-3 external topic searches to find notable work in this area outside of my library. If external search is not available, stop here and tell me plainly: this action needs it, and I can get it by switching to the Beaver model or enabling Plus Tools in settings. Do not work around it — never invent a DOI or a title in order to look it up. Prioritize a mix of recent papers (last 2-3 \nyears) and influential work I appear to be missing. Return up to 8 papers not yet in my library ranked by relevance. For each, provide the \nauthors, publiation year, title, journal name, citation count (if available), and one sentence on why it matters to me. Always cite the external \nreference using a citation tag so I can add the ones I want. Do not add anything to my library. Just present the list.\n\nFormat your final response like this:\n\n[Short, high-level overview of what you found]\n\n1. **Smith (2019)**. Title of reference. *Name of Journal* (citations: X)\n[1-2 sentence on why this reference is relevant ending with a citation to the item]\n\n2. ... (repeat for up to 8 references)\n\n**Recap**: [End with a short recap of what you found and how it fits into my current work]',
        argumentHint: 'Name a topic or research question',
        targets: ['global'],
        category: 'research',
        locked: true,
        sortOrder: 510,
    },

    {
        id: 'builtin-annotate',
        name: 'annotate',
        title: 'Annotate',
        description: 'Create targeted highlight annotations across a document or your whole library.',
        text: 'Create highlight annotations based on my request.\n\nSteps:\n1. Determine the scope:\n   - If I have a document open or attached, work within that document.\n   - If I have a collection selected, or my request names one, the scope is the documents in that collection.\n   - If my request names a topic across my library (for example, "all definitions of social capital"), search my library to find the relevant documents first. When the target is clear — a document is open or attached, a collection is selected, or my request names specific passages or a specific topic — proceed. Ask me to confirm the scope first only when it is genuinely ambiguous, such as a library-wide request with no clear target.\n2. Locate the matching passages and create a highlight on the 1-3 sentences that actually match, each with a short comment explaining why it matters. Use in-attachment search or the extract tool (if available) rather than reading each document end to end. Be selective — a few precise highlights beat many loose ones. If my request names several themes or categories, a document gets a highlight for a theme only where it has a passage that genuinely fits; never stretch a weaker passage to fill one. If the scope is more than about 15 documents, run it as one batch job across them; a document with no matching passage is a normal outcome, not a failure.\n3. Write a summary of what you highlighted (see format below).\n\nFormat the summary as a clear, scannable overview, not a long write-up. Open with one sentence stating the scope and how many highlights you made across how many documents. The rest depends on whether you ran a batch job.\n\n**Without a batch job:**\n- Give one section per document, each with a bold heading (the document title). Under each heading, give 2-4 sentences in prose describing what you highlighted there and why it matters, citing the new annotations inline. Keep it tight; do not restate every highlight verbatim. Documents with no match get one line each, not a section.\n- If only one document is involved, skip the per-document headings and give a single short section.\n- Close with a **Recap** that ties the highlights together. When multiple documents are involved, this recap must compare across them: where they agree, differ, or complement each other, and what the overall picture is. When only one document is involved, use the recap to state the single most important takeaway.\n\n**With a batch job:** every document\'s highlights are already listed in the library changes below your answer, so do not go document by document and do not write a note. Instead:\n- Give a short cross-document synthesis in prose: where the documents agree, differ, or complement each other, and what the overall picture is. Ground it in a handful of representative highlights, cited inline.\n- Add one line on the documents that got no highlights and why (no matching passage, or could not be read).\n- End with one sentence pointing me to the library changes below this answer for each document\'s highlights.\n\nKeep the whole summary readable at a glance: bold headings, short prose, no walls of text.',
        argumentHint: 'What should I highlight? E.g. "the methods" or "every mention of selection bias"',
        argumentRequired: true,
        argumentRequiredHint: 'Describe what to highlight',
        targets: ['global'],
        category: 'annotate',
        sortOrder: 515,
    },

    {
        id: 'builtin-create-note',
        name: 'create-note',
        title: 'Create a Zotero note',
        description: 'Write a Zotero note on a topic, synthesized and cited from your library.',
        text: 'Write a Zotero note on the topic I describe, grounded in my library.\n\nSteps:\n1. If the topic is clear from my message, proceed. If it is unclear, restate your best interpretation in one line and continue unless it is genuinely ambiguous or missing — in which case ask one brief clarifying question first.\n2. Search my library from several angles. Use the extract tool (if available) to pull what each relevant paper says about the topic; otherwise read the most relevant passages. Do not write from titles and metadata alone.\n3. Write a clear, well-structured note that synthesizes what my library says about the topic: a short title, a brief opening that states the takeaway, then sections in prose. Cite specific papers and specific passages where possible for every substantive claim.\n4. Where my library\'s evidence is thin, conflicting, or missing, say so explicitly in the note instead of papering over it. Do not assert anything you cannot support from my library.\n5. Save the result as a new Zotero note.',
        argumentHint: 'What should the note be about?',
        targets: ['global'],
        category: 'write',
        sortOrder: 520,
    },

    {
        id: 'builtin-tidy-up',
        name: 'tidy-up',
        title: 'Tidy up my library',
        description: 'Find what needs organizing (unfiled items, tags, duplicates or metadata) then clean it up.',
        text: "Help me tidy up my library. Work in four steps.\n\nStep 1 — Explore. Find what needs attention without changing anything yet, and learn how I organize so your changes fit in.\n- Load the `zotero_library_organization`, `zotero_advanced_search` and `batch_jobs` capabilities together in your first step, plus `zotero_duplicates` if it is offered. If you expect to fix metadata, load `zotero_metadata_editing` in that same step.\n- How I organize: `list_collections` and `list_tags` for the library I'm working in. Note whether I use tags, collections or both; how my collections nest (topics with subtopics); and the style of my tags (casing, separators, typical length). Tell topic collections apart from collections that mark a stage of my workflow (an inbox, \"to read\", \"to sort\"), a project or deliverable (a thesis chapter, a course, a grant), or tests and archives. Tags can mark workflow too (\"to-read\", \"unread\").\n- Filing backlogs I set up myself: an inbox, \"to sort\" or \"unsorted\" collection or tag holding many items is a list I meant to file. A reading list (\"to read\", \"unread\") is not one: its items wait to be read, not filed.\n- How big each kind of mess is. Note the `total_count` of each search; do not page through the results here.\n    - Recent items: `list_items` for the library I'm working in with 'sort_by': 'dateAdded', 'sort_order': 'desc', 'limit': 20, 'item_category': 'regular'\n    - Unfiled items: `zotero_search` with condition `{'field': 'unfiled', 'operator': 'true'}`\n    - Untagged items: `zotero_search` with condition `{'field': 'tag', 'operator': 'doesNotContain', 'value': ''}`\n    - Journal articles missing an abstract or DOI: two `zotero_search` calls, each with conditions `{'field': 'itemType', 'operator': 'is', 'value': 'journalArticle'}` and `{'field': 'abstractNote', 'operator': 'doesNotContain', 'value': ''}` (first call) or `{'field': 'DOI', 'operator': 'doesNotContain', 'value': ''}` (second call). `zotero_search` has no `any_conditions`, and `join_mode: 'any'` would match every journal article\n    - Duplicates: `find_duplicates`, when available\n    - Use `get_metadata` on a few recent items to spot incorrect or missing metadata\n\nStep 2 — Choose what to do. If my message names a task, a scope (a collection, my recent items) or a constraint (only tags, no new collections), follow it exactly; it replaces your own choice. If I ask for suggestions or a plan, propose concrete changes item by item (which item goes where, which tags it gets) and change nothing until I confirm.\nOtherwise decide yourself and go straight to Step 3 without asking. Weigh how I organize against what you found and pick the 1-2 highest-impact tasks. A backlog I set up (an inbox collection, a \"to sort\" tag) comes first when its items still need work, since I already marked them as waiting; if most of them are already filed elsewhere, offer to clear it instead. Unless I asked for it, do not start with merging duplicates, since each merge asks for my approval: offer it as the next step. Strong candidates:\n- File unfiled or inbox items into my collections\n- Tag untagged items, if I organize with tags\n- Fill missing abstracts and DOIs\n- If I barely use tags: design a small, consistent tag vocabulary\n- If a collection has outgrown itself: split it into topic subcollections\n- Clean up a messy tag list (duplicates, near-duplicates, inconsistent naming) — not a batch job: it works on the tag list with `manage_tags`, so keep it to a reviewable chunk of about 20 tags and say what remains\nA task that touches only a few items (under about 10) is quick: do it, then continue with the next task in the same turn instead of stopping.\nOnly ask first — with the `ask_user_question` tool, or plain text if it is unavailable — when the tasks are genuinely different in kind and you cannot judge which I would want. Keep it to the 2-3 top tasks, each with a specific count, plus an 'All of it' option. A batch asks me to approve it before anything changes, so its approval card is already my chance to redirect you.\n\nStep 3 — Do the work. One task at a time. When a task covers more than about 35 items, run it as one batch job over its whole population; decide the scope before you start it (a population's `newest` takes the most recently added items first), since cancelling an approved batch to change its scope wastes my approval. At or below about 35 items, do the work directly, with one call per destination or tag set rather than one per item. Decide from metadata alone whenever you can, without reading attachments.\n- Collections: file each item into the most specific existing collection that fits (a matching subcollection rather than its parent). Do not file into workflow, test or archive collections unless I asked, or into project collections (a thesis chapter, a course) unless I asked or organize mainly by project. An item that fits no existing collection stays where it is rather than going into a weak match; keep those apart from items already filed where they belong. Once the filing is done, group them by subject: for each theme shared by about 5 or more of them, propose a new collection (its name in my style, where it nests, how many items and two or three of them), all in one proposal, and create them only once I agree. Create them right away only if I asked for new collections. Never remove an item from a collection it is already in; after filing items out of an inbox, offer to remove them from it as the next step.\n- Tags: 1-4 subject tags per item. Reuse my existing tags wherever they fit; write new ones in the same style as my most-used subject tags (casing, separators, length). Avoid generic tags (\"research\", \"article\", a year) and never add workflow tags I did not ask for.\n- Metadata: fill only genuinely missing fields, verified against external sources rather than guessed, and cover every field I named. Skip fields that are legitimately absent for an item type (for example, a DOI for a book). Most items in a screening pass need nothing — that is expected.\n- Duplicates: review each group before merging and keep different editions, preprints and their published versions, and chapters and books apart. Each merge is approved on its own, so take up to about 10 groups and say how many remain. An unfiled item that duplicates a filed one should be merged, not filed a second time; if it is not merged yet, leave it out of the filing and count it with the duplicates that remain.\n\nSummary: open with one line naming the task and, if you chose it, why. Then give the counts of what changed and 3-5 example items with the change made to each (for example \"Smith 2020 → Neuroscience\") so I can spot-check. Say what remains: the rest of a population too large for one batch, items that fit no collection, and the other messes you found with their counts. Do not list every changed item.\n\nStep 4 — Suggest a next step. Offer one useful follow-up based on what you saw, and wait for me to confirm before doing it. Good follow-ups: the new collections you proposed for items that fit none of mine, merging the duplicates you found, the next task from Step 2, the remainder of a population too large for one batch, or checks beyond recent items — for example `zotero_search` with condition `{'field': 'abstractNote', 'operator': 'doesNotContain', 'value': ''}` and `'fields': ['DOI']` shows items missing an abstract with each DOI inline. Books, reports and similar types legitimately have no DOI, so treat a missing-DOI count as approximate.\n",
        argumentHint: 'Optional: what to focus on (e.g. filing, tags, duplicates or metadata)',
        targets: ['global'],
        category: 'organize',
        locked: true,
        sortOrder: 530,
    },

    // Uncategorized: not shown on the homepage launcher, available from the
    // slash menu. A quick, tool-free answer for definitions and clarifications.
    {
        id: 'builtin-quick',
        name: 'quick',
        title: 'Quick answer',
        description: 'Answer a quick question directly, with no tools or library search.',
        text: 'Answer my question directly from your own knowledge. Do not call any tools (no library search, no web search, no document reading, no metadata or file lookups). Keep the response concise and conversational rather than a full research answer.',
        argumentHint: 'Quick question, no detailed research',
        targets: ['global'],
        sortOrder: 560,
    },

];

/**
 * Complete built-in base list: active actions plus deprecated tombstones from
 * `archivedActions.ts`. Use this — not `BUILTIN_ACTIONS` — wherever built-in
 * identity or override merging matters (merge loops, `isBuiltinAction`,
 * override diffing), so customizations of retired actions keep resolving
 * against their full default definition.
 */
export const ALL_BUILTIN_ACTIONS: Action[] = [...BUILTIN_ACTIONS, ...ARCHIVED_ACTIONS];
