/**
 * Archived built-in actions — deprecated tombstones for actions that SHIPPED
 * in a released build and were later removed from the default set.
 */

import { Action } from '@beaver/agent-core/types/actions';

export const ARCHIVED_ACTIONS: Action[] = [

    // ── Removed after v0.21.2 ───────────────────────────────────────────

    // Overlapped with skim/color-code.
    {
        id: 'builtin-key-findings',
        name: 'key-findings',
        title: 'Highlight key findings',
        text: 'Read this paper and identify the key findings. For each one, create a highlight annotation with 1-3 specific sentences that states the finding, with a brief comment explaining its significance. Focus on empirical results and novel contributions, not background or literature review. Aim for 3-6 highlights covering the most important findings. After completing the highlights, provide a short summary with citations to the new annotations.',
        targets: ['attachment'],
        sortOrder: 210,
        deprecated: true,
    },

    // Superseded by builtin-fit-research (itself archived later), which
    // accepted attachments too.
    {
        id: 'builtin-attachment-fit-research',
        name: 'fit-into-library-pdf',
        title: 'How does this fit into my library?',
        text: 'How does this paper connect to the rest of my library? Does it support, challenge, or extend ideas in papers I already have? Write a short report that directly compares the paper to other research in my library including a comparison table. Use a Zotero note attached to the item.',
        targets: ['attachment'],
        sortOrder: 220,
        deprecated: true,
    },

    // Verifying a note's claims against library sources is a distinctive
    // workflow and a strong candidate to return once note editing is robust
    // across the full range of real-world notes.
    {
        id: 'builtin-note-check-citations',
        name: 'check-citations',
        title: 'Check and strengthen citations',
        text: 'Check every claim and citation in this note against my library, then strengthen the citations.\n\nSteps:\n1. Read the note and list its substantive claims.\n2. Verify each existing citation against its source. The extract tool (if available) is ideal for this — ask it whether the source supports the specific claim; otherwise read the cited passages.\n3. For claims with no citation, search my library for supporting work and confirm the support (with the extract tool or a targeted read) before citing anything.\n4. Update the note: add the new citations and fix miscitations. Do not rewrite my prose beyond what the citation changes require, and do not delete claims.\n\nFinish with a report: claims verified, citations added, citations corrected, and — most importantly — claims for which you found no support in my library, so I know what currently rests on my own authority.',
        targets: ['note'],
        sortOrder: 320,
        deprecated: true,
    },

    // Generic writing aids that do not showcase anything library-specific.
    {
        id: 'builtin-review-note',
        name: 'review-note',
        title: 'Review and give feedback on this note',
        text: 'Review this note and give me feedback — do not rewrite it.\n\nAssess the note as a piece of thinking: identify where arguments are unclear or underdeveloped, claims that lack supporting evidence or citations, logical gaps or inconsistencies, and places where more detail would strengthen it.\n\nFormat the feedback so I can act on it:\n1. A 2-3 sentence overall assessment: what the note does well and its biggest weakness.\n2. Specific comments, each quoting the passage in question and explaining the problem and a concrete way to fix it. Group them: unclear arguments, unsupported claims, gaps and inconsistencies.\n3. Close with the 2-3 revisions that would improve the note most.\n\nIf the note is a short fragment or a collection of clippings rather than developed prose, skip the detailed critique and instead suggest how to develop it. Do not edit the note itself.',
        argumentHint: 'Optional: what kind of feedback you want',
        targets: ['note'],
        sortOrder: 300,
        deprecated: true,
    },

    {
        id: 'builtin-edit-note',
        name: 'edit-note',
        title: 'Edit this note for clarity and structure',
        text: 'Edit this note to improve clarity, structure, and flow — without changing what it says.\n\nSteps:\n1. Read the whole note first.\n2. Edit it: tighten the prose, fix awkward phrasing and grammar, and improve the logical order of ideas. Preserve my arguments, conclusions, terminology, and voice — do not add new claims or delete substance. Keep every citation attached to the claim it supports.\n3. If the note is mostly fragments or bullets, improve the grouping and ordering, but do not inflate fragments into padded prose.\n\nWhen done, summarize what you changed in a few bullets and list any spots where the evidence seemed thin or a citation is needed — leave those passages for me to fix.',
        argumentHint: 'Optional: editing focus, e.g. tighten, restructure, or fix flow',
        targets: ['note'],
        sortOrder: 310,
        deprecated: true,
    },

    // Overlapped with stronger built-ins: literature-review covers collection
    // synthesis; auto-tag covers tagging; tidy-up covers recurring maintenance.
    {
        id: 'builtin-collection-summarize',
        name: 'summarize-collection',
        title: 'Summarize this collection',
        text: 'Write a concise narrative summary of this collection so I can recall at a glance what it contains and what it says.\n\nCover: the topics the collection spans, the main findings across papers, where the authors agree and disagree, and the methodological approaches represented. Cite the specific papers behind every substantive statement — the citations are what make the summary navigable.\n\nFormat: under 500 words of flowing prose with no bullet points or numbered lists, organized around themes rather than individual papers. Save it as a Zotero note in this collection.\n\nFor large collections, work from metadata and abstracts and read closely only the papers that anchor the main themes.',
        targets: ['collection'],
        sortOrder: 420,
        deprecated: true,
    },

    {
        id: 'builtin-collection-tag-all',
        name: 'tag-collection',
        title: 'Tag all items in this collection',
        text: 'Tag every item in this collection with a consistent vocabulary.\n\nSteps:\n1. Review my existing tags and the collection\'s contents, then settle on the small set of tags this collection needs — reuse my existing tags wherever they fit.\n2. Tag every item: 2-5 subject tags each, applied consistently, so items on the same subtopic share the same tags. Create a new tag only when nothing existing fits, and keep new tags lowercase and 1-3 words.\n\nWhen done, report the tag vocabulary you used (marking newly created tags) and a table of items with their assigned tags.',
        targets: ['collection'],
        sortOrder: 440,
        deprecated: true,
    },

    // Superseded by builtin-tidy-up.
    {
        id: 'builtin-organize-recent',
        name: 'organize-recent',
        title: 'Organize my recent additions',
        text: 'Look at items I\'ve added in the last 7 days. For each one, assign appropriate tags and add them to the appropriate collection. If no existing collection fits, suggest creating a new one.{{recent_items}}',
        targets: ['global'],
        sortOrder: 500,
        deprecated: true,
    },

    // Duplicate of auto-tag applied to a fixed scope.
    {
        id: 'builtin-tag-untagged',
        name: 'tag-untagged',
        title: 'Tag all untagged items',
        text: 'Find the items in my library that have no tags and tag them.\n\nSteps:\n1. Search my library for untagged items and count them. If there are more than about 25, tell me how many there are and ask whether to do all of them now or start with the most recent ones.\n2. Review my existing tags and reuse them wherever they fit.\n3. Tag each item with 2-5 subject tags, applied consistently so similar items share the same tags. Create a new tag (lowercase, 1-3 words) only when nothing existing fits.\n\nWhen done, show a table of items and their assigned tags, marking newly created tags.',
        targets: ['global'],
        sortOrder: 550,
        deprecated: true,
    },

    // ── Removed after v0.28.1 ───────────────────────────────────────────

    // Folded into builtin-find-papers, which searches on a topic, for papers
    // like the attached ones, or for what an attached collection is missing.
    {
        id: 'builtin-whats-new',
        name: 'discover',
        title: 'Discover new research',
        description: 'Find notable recent or influential papers in your area that are not yet in your library.',
        text: 'Find notable research I should know about in my area of interest.\n\nStep 1. Determine the focus: if I named a topic or question, use that. Otherwise, infer what I am currently working on from my most recent \nadditions. If there are multiple plausible topics, proceed with the most likely one and note the alternatives in your response; only ask me to choose when you genuinely cannot tell which I mean.\n\nStep 2. Run 1-2 parallel topic searches in my own library to understand what I already have in my library.\n\nStep 3. Run 2-3 external topic searches to find notable work in this area outside of my library. If external search is not available, stop here and tell me plainly: this action needs it, and I can get it by switching to the Beaver model or enabling Plus Tools in settings. Do not work around it — never invent a DOI or a title in order to look it up. Prioritize a mix of recent papers (last 2-3 \nyears) and influential work I appear to be missing. Return up to 8 papers not yet in my library ranked by relevance. For each, provide the \nauthors, publiation year, title, journal name, citation count (if available), and one sentence on why it matters to me. Always cite the external \nreference using a citation tag so I can add the ones I want. Do not add anything to my library. Just present the list.\n\nFormat your final response like this:\n\n[Short, high-level overview of what you found]\n\n1. **Smith (2019)**. Title of reference. *Name of Journal* (citations: X)\n[1-2 sentence on why this reference is relevant ending with a citation to the item]\n\n2. ... (repeat for up to 8 references)\n\n**Recap**: [End with a short recap of what you found and how it fits into my current work]',
        argumentHint: 'Name a topic or research question',
        targets: ['global'],
        locked: true,
        sortOrder: 510,
        deprecated: true,
    },

    {
        id: 'builtin-find-similar',
        name: 'find-similar',
        title: 'Find similar papers',
        description: 'Search for research outside of your library to find closely related work.',
        text: 'Find papers closely related to this item.\n\nSteps:\n1. Identify what makes this paper distinctive: its topic, method, data or population, and central claim. The abstract and metadata are usually enough; for a long document without a useful abstract, use the extract tool if available instead of reading it.\n2. Run external searches from more than one of those angles so the results are not one-dimensional. If external search is not available, say so in one line and tell me I can switch to the Beaver model or enable Plus Tools in settings, then search my own library from those same angles instead. Never present library results as if they were new work found outside it.\n3. Check which results are already in my library.\n\nFormat: a ranked list of up to 8 papers. For each, give authors (year), title, and one sentence on why it is relevant. Clearly mark the papers I already have, and cite the rest as external references so I can add them. If you fell back to searching my library, say so at the top and mark every result as one I already have.\n\nIf the item has no abstract or full text, work from the title and metadata and say so. If my message names a specific kind of similarity (same method, same data, competing argument), prioritize it. If multiple items are attached, handle each separately.',
        argumentHint: 'Optional: similar how, e.g. method, data, or theory',
        targets: ['items', 'attachment'],
        sortOrder: 120,
        deprecated: true,
    },

    {
        id: 'builtin-collection-gaps',
        name: 'find-gaps',
        title: 'What am I missing in this collection?',
        description: 'Analyze this collection and suggest papers that fill its most important gaps.',
        text: 'Analyze this collection and tell me what is missing.\n\nSteps:\n1. Survey the collection: the topics, methods, populations or cases, time periods, and perspectives it represents.\n2. Identify 2-4 specific gaps — subtopics, methods, or viewpoints that the collection\'s own scope implies but does not cover. Anchor each gap in what the collection is evidently about; do not invent adjacent topics.\n3. For each gap, use external search to find strong papers that would fill it. Also check whether good candidates are already in my library but outside this collection. If external search is not available, say so in one line and tell me I can switch to the Beaver model or enable Plus Tools in settings, then base your suggestions only on my library and on works actually cited in the collection\'s items. Never invent a DOI or a title in order to look it up — look up only references you have actually seen.\n\nFormat: organize by gap. For each, give 1-2 sentences on what is missing and why it matters, then the suggested papers (up to 8 total across all gaps), each with a one-sentence rationale, cited as external references. Mark any suggestion that is already elsewhere in my library.\n\nIf the collection is small (under about 5 items), say the analysis is provisional and interpret its scope generously.',
        argumentHint: 'Optional: what kind of gaps to look for',
        targets: ['collection'],
        sortOrder: 400,
        deprecated: true,
    },

    // Folded into builtin-color-code, which takes a focus or categories of
    // its own. Highlighting a topic across many papers still works as a
    // plain request.
    {
        id: 'builtin-annotate',
        name: 'annotate',
        // Not "Annotate": that is now the color-code button.
        title: 'Annotate (older)',
        description: 'Create targeted highlight annotations across a document or your whole library.',
        text: 'Create highlight annotations based on my request.\n\nSteps:\n1. Determine the scope:\n   - If I have a document open or attached, work within that document.\n   - If I have a collection selected, or my request names one, the scope is the documents in that collection.\n   - If my request names a topic across my library (for example, "all definitions of social capital"), search my library to find the relevant documents first. When the target is clear — a document is open or attached, a collection is selected, or my request names specific passages or a specific topic — proceed. Ask me to confirm the scope first only when it is genuinely ambiguous, such as a library-wide request with no clear target.\n2. Locate the matching passages and create a highlight on the 1-3 sentences that actually match, each with a short comment explaining why it matters. Use in-attachment search or the extract tool (if available) rather than reading each document end to end. Be selective — a few precise highlights beat many loose ones. If my request names several themes or categories, a document gets a highlight for a theme only where it has a passage that genuinely fits; never stretch a weaker passage to fill one. If the scope is more than about 15 documents, run it as one batch job across them; a document with no matching passage is a normal outcome, not a failure.\n3. Write a summary of what you highlighted (see format below).\n\nFormat the summary as a clear, scannable overview, not a long write-up. Open with one sentence stating the scope and how many highlights you made across how many documents. The rest depends on whether you ran a batch job.\n\n**Without a batch job:**\n- Give one section per document, each with a bold heading (the document title). Under each heading, give 2-4 sentences in prose describing what you highlighted there and why it matters, citing the new annotations inline. Keep it tight; do not restate every highlight verbatim. Documents with no match get one line each, not a section.\n- If only one document is involved, skip the per-document headings and give a single short section.\n- Close with a **Recap** that ties the highlights together. When multiple documents are involved, this recap must compare across them: where they agree, differ, or complement each other, and what the overall picture is. When only one document is involved, use the recap to state the single most important takeaway.\n\n**With a batch job:** every document\'s highlights are already listed in the library changes below your answer, so do not go document by document and do not write a note. Instead:\n- Give a short cross-document synthesis in prose: where the documents agree, differ, or complement each other, and what the overall picture is. Ground it in a handful of representative highlights, cited inline.\n- Add one line on the documents that got no highlights and why (no matching passage, or could not be read).\n- End with one sentence pointing me to the library changes below this answer for each document\'s highlights.\n\nKeep the whole summary readable at a glance: bold headings, short prose, no walls of text.',
        argumentHint: 'What to highlight',
        targets: ['global'],
        sortOrder: 515,
        deprecated: true,
    },

    // Little used. Finding related work is builtin-find-papers; comparing a
    // paper with the library still works as a plain request.
    {
        id: 'builtin-fit-research',
        name: 'fit-into-library',
        title: 'How does this fit into my library?',
        description: 'Position this paper against the rest of your library. What it supports, challenges, and extends.',
        text: 'Show me how this paper relates to the rest of my library.\n\nSteps:\n1. Identify the paper\'s core question, method, and main claims. The abstract is often enough; read the full text only for a short article. For a long document or book, use the extract tool if available (ask for the research question, methods, and main findings) instead of reading it end to end. Otherwise read the introduction and conclusion.\n2. Search my library from several angles — same topic, same method, same phenomenon. To compare against the most relevant matches, use the extract tool if available to pull each one\'s question, method, and findings; otherwise read their most relevant passages.\n3. Write the result as a Zotero note attached to the item.\n\nThe note should contain: a short paragraph positioning the paper within my library; what it builds on or supports, what it challenges or complicates, and what it extends; a comparison table (paper, relationship, key difference); and a closing sentence on what this paper adds that my library did not already have. Cite every library paper you mention.\n\nIf little in my library relates to it, say so directly instead of forcing weak connections, and note that this paper opens a new area for me. If multiple items are attached, handle each in turn.',
        argumentHint: 'What to compare, e.g. methods',
        targets: ['items', 'attachment'],
        sortOrder: 110,
        deprecated: true,
    },

    // Little used. Asking about a paper's key references still works as a
    // plain request.
    {
        id: 'builtin-extract-references',
        name: 'key-references',
        title: 'Find key references from this paper',
        description: 'Identify key references in this paper, and whether you already have them.',
        text: 'Identify the references this paper most depends on, so I can decide what to read next.\n\nSteps:\n1. Pick the 3-5 cited works that are genuinely load-bearing: foundational to its argument, the source of its method or data, or the main position it argues against. Judge by the role each reference plays in the text, not by how often it is cited. Read a short article in full; for a long document, focus on the framing sections and the bibliography, and use the extract tool (if available) or in-attachment search to see how the key works are actually used.\n2. For each key reference, explain in 1-2 sentences what role it plays in this paper.\n3. Search my library to check whether I already have each one. For the ones I am missing, look them up with `lookup_work` — it resolves known references by title, DOI, or ISBN and does not need external search — and cite them as external references so I can add them.\n\nFormat: a numbered list with the reference, its role in the paper, and whether it is already in my library. If the bibliography is not readable (e.g. a scanned PDF), say so and work from the citations you can read in the text.\n\nExample output:\n 1. **Davis (ed.)**, *Policing the Black Man: Arrest, Prosecution, and Imprisonment* (2018) <citation id="1-XKL32LOP"/> — In your library.\n Supplies the paper\'s central framing of disparate policing outcomes; the argument builds directly on its account of how discretion compounds at each stage of the process.\n Key passages: <citation id="1-ABC123D4" loc="s86-88"/> <citation id="1-ABC123D4" loc="s176-177"/>\n 2. **Smith**, *A Theory of Discretionary Enforcement* (2023) <citation external_id="W2141613219"/> — Not in your library (added as an external reference so you can import it).\n The main position the paper argues against; its model of enforcement as neutral is the foil the authors spend the second half rebutting.\n Key passages: <citation id="1-ABC123D4" loc="s23-24"/> <citation id="1-ABC123D4" loc="s298"/>\n [additional references]\n [short recap]\n',
        targets: ['attachment'],
        sortOrder: 230,
        deprecated: true,
    },

    // Little used. builtin-tidy-up covers filing, and filing a selection or
    // a collection still works as a plain request.
    {
        id: 'builtin-sort-into-collections',
        name: 'sort-into-collections',
        title: 'Sort into collections',
        description: 'File the selected items into the collections where they best belong.',
        text: 'File the attached items into my existing collections.\n\nSteps:\n1. Review my collections (including sub-collections) to understand how my library is organized.\n2. Add each item to the collection or collections where it clearly belongs — the best one or two, not every plausible match. Never remove an item from a collection it is already in.\n3. If an item fits no existing collection, do not force it: list it separately and suggest a sensible new collection name for it.\n\nFor more than about 50 items, run this as one batch job over all of them; below that, file them directly.\n\nWhen done, show a table of items and where each was filed, with the no-fit items and suggested new collections at the end; for a large set, give the counts per destination and a representative sample instead of every item.',
        targets: ['items', 'collection'],
        sortOrder: 150,
        deprecated: true,
    },

    {
        id: 'builtin-collection-organize-sub-collections',
        name: 'organize-sub-collections',
        title: 'Organize into thematic sub-collections',
        description: 'Propose and create thematic sub-collections for the items in this collection.',
        text: 'Organize the items in this collection into thematic sub-collections.\n\nSteps:\n1. Review existing sub-collections and whether they contain any items. Reuse existing sub-collections whenever they fit.\n2. Design a scheme of roughly 3-7 sub-collections with clear, mutually distinct themes and reasonably balanced sizes. Prefer themes that reflect how the material would actually be used, not surface keywords. If my message specifies an organizing principle (by method, by period, by debate), use it.\n3. Lay out the proposed scheme in your message first — each sub-collection with an item count and 2-3 example items. State it as your recommendation and keep going; do not stop to ask me to confirm it, since I approve the changes themselves as you call the tools. Ask me a question only if the scheme turns on a choice you genuinely cannot make for me (e.g. which organizing principle to use), and then ask that one question with the concrete alternatives as options.\n4. Create the new sub-collections first, then add each item to the one where it belongs — for more than about 40 items directly in this collection, as one batch job over them (not those already in a sub-collection). Items that fit nowhere stay where they are — list them at the end rather than forcing them in.\n\nFinish with a summary of the final structure.',
        argumentHint: 'By theme, method or period',
        targets: ['collection'],
        sortOrder: 430,
        deprecated: true,
    },

    // Covered by builtin-collection-literature-review, which writes a cited
    // note on a topic at the length asked for.
    {
        id: 'builtin-create-note',
        name: 'create-note',
        title: 'Create a Zotero note',
        description: 'Write a Zotero note on a topic, synthesized and cited from your library.',
        text: 'Write a Zotero note on the topic I describe, grounded in my library.\n\nSteps:\n1. If the topic is clear from my message, proceed. If it is unclear, restate your best interpretation in one line and continue unless it is genuinely ambiguous or missing — in which case ask one brief clarifying question first.\n2. Search my library from several angles. Use the extract tool (if available) to pull what each relevant paper says about the topic; otherwise read the most relevant passages. Do not write from titles and metadata alone.\n3. Write a clear, well-structured note that synthesizes what my library says about the topic: a short title, a brief opening that states the takeaway, then sections in prose. Cite specific papers and specific passages where possible for every substantive claim.\n4. Where my library\'s evidence is thin, conflicting, or missing, say so explicitly in the note instead of papering over it. Do not assert anything you cannot support from my library.\n5. Save the result as a new Zotero note.',
        argumentHint: 'What the note is about',
        targets: ['global'],
        sortOrder: 520,
        deprecated: true,
    },

    // Not a research task: a question typed without an action does the same.
    {
        id: 'builtin-quick',
        name: 'quick',
        title: 'Quick answer',
        description: 'Answer a quick question directly, with no tools or library search.',
        text: 'Answer my question directly from your own knowledge. Do not call any tools (no library search, no web search, no document reading, no metadata or file lookups). Keep the response concise and conversational rather than a full research answer.',
        argumentHint: 'Your quick question',
        targets: ['global'],
        sortOrder: 560,
        deprecated: true,
    },

];
