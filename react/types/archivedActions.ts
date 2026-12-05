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

    // Superseded by builtin-fit-research, which now accepts attachments too.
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

];
