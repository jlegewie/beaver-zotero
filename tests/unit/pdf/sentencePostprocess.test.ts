/**
 * Unit tests for the sentence post-processing pipeline.
 *
 * These exercise `mergeLabelSentences` (the only step right now) by
 * feeding it hand-constructed `SentenceRange[]` that simulate what
 * sentencex returns when it (incorrectly) splits a label off from its
 * following sentence.
 *
 * Hermetic — no WASM, no Zotero, just pure functions.
 */

import { describe, it, expect } from "vitest";
import {
    applyPostProcessing,
    countInternalNumberedMarkers,
    dropLeadingGlyphBulletMarkerSentence,
    findReferenceBoundaries,
    hasContinuationTailEvidence,
    hasReferenceStart,
    hasReferenceTail,
    isReferenceParagraph,
    mergedRangesValid,
    mergeLowercaseEllipsisContinuations,
    mergeDecimalNumberSplits,
    mergeLabelSentences,
    mergeOrphanClosers,
    mergeReferenceListSentences,
    splitOnEnumeratedListAfterColon,
    splitNumberedListSentenceBoundaries,
    splitTrailingNumericSubsectionLabel,
} from "../../../src/beaver-extract/sentencePostprocess";
import type { SentenceRange } from "../../../src/beaver-extract/SentenceMapper";

/**
 * Build `SentenceRange[]` by walking pre-split chunks from left to
 * right. Each chunk corresponds to one range; the trailing whitespace
 * between chunks is consumed by the splitter (i.e. NOT part of any
 * range), matching the simpleRegexSentenceSplit / sentencex contract.
 */
function rangesFromChunks(
    text: string,
    chunks: ReadonlyArray<string>,
): SentenceRange[] {
    const ranges: SentenceRange[] = [];
    let cursor = 0;
    for (const chunk of chunks) {
        const idx = text.indexOf(chunk, cursor);
        if (idx === -1) {
            throw new Error(`chunk not found in text: ${JSON.stringify(chunk)}`);
        }
        ranges.push({ start: idx, end: idx + chunk.length });
        cursor = idx + chunk.length;
    }
    return ranges;
}

function slice(text: string, ranges: SentenceRange[]): string[] {
    return ranges.map((r) => text.slice(r.start, r.end));
}

function paragraphFromLines(lines: ReadonlyArray<string>): {
    text: string;
    source: Array<{ lineIndex: number; charIndex: number } | null>;
} {
    const textParts: string[] = [];
    const source: Array<{ lineIndex: number; charIndex: number } | null> = [];
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        if (lineIndex > 0) {
            textParts.push(" ");
            source.push(null);
        }
        const line = lines[lineIndex];
        for (let charIndex = 0; charIndex < line.length; charIndex++) {
            textParts.push(line[charIndex]);
            source.push({ lineIndex, charIndex });
        }
    }
    return { text: textParts.join(""), source };
}

describe("applyPostProcessing", () => {
    it("returns [] for empty input", () => {
        expect(applyPostProcessing([], "")).toEqual([]);
    });

    it("is a no-op when no labels are present", () => {
        const text = "First sentence. Second sentence.";
        const ranges = rangesFromChunks(text, [
            "First sentence.",
            "Second sentence.",
        ]);
        expect(slice(text, applyPostProcessing(ranges, text))).toEqual([
            "First sentence.",
            "Second sentence.",
        ]);
    });
});

describe("mergeLabelSentences", () => {
    it("merges 'Figure 1.' with the following sentence", () => {
        const text =
            "Figure 1. Effect of Operation Impact on English Language Arts.";
        const ranges = rangesFromChunks(text, [
            "Figure 1.",
            "Effect of Operation Impact on English Language Arts.",
        ]);
        const out = mergeLabelSentences(ranges, text);
        expect(slice(text, out)).toEqual([
            "Figure 1. Effect of Operation Impact on English Language Arts.",
        ]);
    });

    it("merges a bare numeric '2.' with the following sentence", () => {
        const text = "2. Research Method";
        const ranges = rangesFromChunks(text, ["2.", "Research Method"]);
        const out = mergeLabelSentences(ranges, text);
        expect(slice(text, out)).toEqual(["2. Research Method"]);
    });

    it("merges multi-segment numeric labels like '3.1.'", () => {
        const text = "3.1. Subsection title here.";
        const ranges = rangesFromChunks(text, [
            "3.1.",
            "Subsection title here.",
        ]);
        expect(slice(text, mergeLabelSentences(ranges, text))).toEqual([
            "3.1. Subsection title here.",
        ]);
    });

    it("merges German label 'Abbildung 4.'", () => {
        const text =
            "Abbildung 4. Effekt der Operation auf die Testergebnisse.";
        const ranges = rangesFromChunks(text, [
            "Abbildung 4.",
            "Effekt der Operation auf die Testergebnisse.",
        ]);
        expect(slice(text, mergeLabelSentences(ranges, text))).toEqual([
            "Abbildung 4. Effekt der Operation auf die Testergebnisse.",
        ]);
    });

    it("merges French label 'Tableau 5.'", () => {
        const text = "Tableau 5. Résultats principaux.";
        const ranges = rangesFromChunks(text, [
            "Tableau 5.",
            "Résultats principaux.",
        ]);
        expect(slice(text, mergeLabelSentences(ranges, text))).toEqual([
            "Tableau 5. Résultats principaux.",
        ]);
    });

    it("merges a CJK label '图 1' followed by content", () => {
        const text = "图 1 概述。";
        const ranges = rangesFromChunks(text, ["图 1", "概述。"]);
        expect(slice(text, mergeLabelSentences(ranges, text))).toEqual([
            "图 1 概述。",
        ]);
    });

    it.each([
        ["appendix-prefixed", "Table A1."],
        ["supplement-prefixed", "Fig. S2"],
        ["dotted appendix", "Table B.3:"],
        ["hyphenated appendix", "Figure A-1."],
        ["two-letter prefix", "Table SI2."],
        ["panel suffix", "Fig. 3a."],
        ["roman numeral", "Table IV."],
        ["upper-case keyword", "TABLE II."],
    ])("merges a %s caption label like '%s' with its caption", (_, label) => {
        const text = `${label} Impact of grants on suspensions.`;
        const ranges = rangesFromChunks(text, [label, "Impact of grants on suspensions."]);
        expect(slice(text, mergeLabelSentences(ranges, text, { captionLabels: true }))).toEqual([text]);
    });

    it("reads only plain-numbered labels without captionLabels (earlier PDF schemas)", () => {
        const text = "Table A1. Impact of grants on suspensions.";
        const ranges = rangesFromChunks(text, ["Table A1.", "Impact of grants on suspensions."]);
        expect(slice(text, mergeLabelSentences(ranges, text))).toEqual([
            "Table A1.",
            "Impact of grants on suspensions.",
        ]);
    });

    it.each([
        ["a lower-case word in place of a number prefix", "Table of 3."],
        ["a lower-case word made of roman-numeral letters", "Box mix."],
        ["a lower-case roman numeral", "Table iv."],
        ["a letter without a number", "Appendix A."],
    ])("does NOT treat %s as a label ('%s')", (_, first) => {
        const text = `${first} This is fine.`;
        const ranges = rangesFromChunks(text, [first, "This is fine."]);
        expect(slice(text, mergeLabelSentences(ranges, text, { captionLabels: true }))).toEqual([first, "This is fine."]);
    });

    it("does NOT merge 'OK.' with the following sentence", () => {
        const text = "OK. This is fine.";
        const ranges = rangesFromChunks(text, ["OK.", "This is fine."]);
        expect(slice(text, mergeLabelSentences(ranges, text))).toEqual([
            "OK.",
            "This is fine.",
        ]);
    });

    it("does NOT merge 'Yes. No.'", () => {
        const text = "Yes. No.";
        const ranges = rangesFromChunks(text, ["Yes.", "No."]);
        expect(slice(text, mergeLabelSentences(ranges, text))).toEqual([
            "Yes.",
            "No.",
        ]);
    });

    it("leaves a trailing label alone (nothing to merge into)", () => {
        // Single-range input where the only range looks like a label.
        // Should be left as-is — dropping it would lose offsets, and
        // bare labels can occur as legitimate captions in their own
        // paragraph.
        const text = "Figure 1.";
        const ranges = rangesFromChunks(text, ["Figure 1."]);
        expect(slice(text, mergeLabelSentences(ranges, text))).toEqual([
            "Figure 1.",
        ]);
    });

    it("merges multiple sequential numeric items in order", () => {
        // sentencex tends to split list items into [label, content,
        // label, content, ...]. Verify each label binds to its own
        // content rather than chaining across items.
        const text = "1. First. 2. Second. 3. Third.";
        const ranges = rangesFromChunks(text, [
            "1.",
            "First.",
            "2.",
            "Second.",
            "3.",
            "Third.",
        ]);
        expect(slice(text, mergeLabelSentences(ranges, text))).toEqual([
            "1. First.",
            "2. Second.",
            "3. Third.",
        ]);
    });

    it("does NOT match a long range that happens to start with 'Figure 1.'", () => {
        // The label regex is anchored on the trimmed range text. A
        // single splitter range that starts with "Figure 1." but is
        // long won't match the pattern and won't be treated as a
        // label.
        const text =
            "Figure 1. Effect of Operation Impact on English Language Arts. Following content.";
        const ranges = rangesFromChunks(text, [
            // Simulate sentencex correctly keeping the caption together
            "Figure 1. Effect of Operation Impact on English Language Arts.",
            "Following content.",
        ]);
        const out = mergeLabelSentences(ranges, text);
        // Already correctly split — post-processor should be a no-op.
        expect(slice(text, out)).toEqual([
            "Figure 1. Effect of Operation Impact on English Language Arts.",
            "Following content.",
        ]);
    });

    it("collapses two consecutive labels into one merged range", () => {
        // Pathological: 'Figure 1.' followed immediately by '2.'
        // followed by content. Both labels should bind to the trailing
        // content, producing one merged range covering all three.
        const text = "Figure 1. 2. Content here.";
        const ranges = rangesFromChunks(text, [
            "Figure 1.",
            "2.",
            "Content here.",
        ]);
        expect(slice(text, mergeLabelSentences(ranges, text))).toEqual([
            "Figure 1. 2. Content here.",
        ]);
    });

    it("returns an empty array for empty input", () => {
        expect(mergeLabelSentences([], "")).toEqual([]);
    });
});

describe("dropLeadingGlyphBulletMarkerSentence", () => {
    it("drops a leading marker-only period before bullet text", () => {
        const text = ". Limiting up-front expenditure.";
        const ranges = rangesFromChunks(text, [
            ".",
            "Limiting up-front expenditure.",
        ]);
        const out = dropLeadingGlyphBulletMarkerSentence(ranges, text);
        expect(slice(text, out)).toEqual([
            "Limiting up-front expenditure.",
        ]);
    });

    it("does not drop non-leading punctuation-only ranges", () => {
        const text = "First sentence. .";
        const ranges = rangesFromChunks(text, ["First sentence.", "."]);
        const out = dropLeadingGlyphBulletMarkerSentence(ranges, text);
        expect(slice(text, out)).toEqual(["First sentence.", "."]);
    });
});

describe("splitNumberedListSentenceBoundaries", () => {
    it("splits a numbered-list item at an ordinary sentence boundary", () => {
        const text =
            "1. Open access has created incentives to increase the number of articles published. This trend towards quantity over quality risks reducing options.";
        const ranges = [{ start: 0, end: text.length }];
        const out = splitNumberedListSentenceBoundaries(ranges, text);
        expect(slice(text, out)).toEqual([
            "1. Open access has created incentives to increase the number of articles published.",
            "This trend towards quantity over quality risks reducing options.",
        ]);
    });

    it("does not split ordinary prose ranges", () => {
        const text =
            "Open access increased the number of articles published. This trend continued.";
        const ranges = [{ start: 0, end: text.length }];
        const out = splitNumberedListSentenceBoundaries(ranges, text);
        expect(slice(text, out)).toEqual([text]);
    });
});

describe("splitOnEnumeratedListAfterColon", () => {
    it("splits at ': (1) The...' when sentencex did not break there", () => {
        const text =
            "The NLS are surveys of men and women: (1) The NLSY97 consists of a sample.";
        const ranges = rangesFromChunks(text, [
            "The NLS are surveys of men and women: (1) The NLSY97 consists of a sample.",
        ]);
        expect(slice(text, splitOnEnumeratedListAfterColon(ranges, text))).toEqual(
            [
                "The NLS are surveys of men and women:",
                "(1) The NLSY97 consists of a sample.",
            ],
        );
    });

    it("splits at every ': (N) <Uppercase>' occurrence in a range", () => {
        const text =
            "We saw two patterns: (1) Apple is red. (2) Banana is yellow. Closing: (3) Cherry is dark.";
        const ranges = rangesFromChunks(text, [
            "We saw two patterns: (1) Apple is red.",
            "(2) Banana is yellow.",
            "Closing: (3) Cherry is dark.",
        ]);
        expect(slice(text, splitOnEnumeratedListAfterColon(ranges, text))).toEqual(
            [
                "We saw two patterns:",
                "(1) Apple is red.",
                "(2) Banana is yellow.",
                "Closing:",
                "(3) Cherry is dark.",
            ],
        );
    });

    it("does NOT split inline lists with lowercase items", () => {
        // Conventional inline list — items are short phrases starting
        // lowercase. Keeping them as one sentence is correct.
        const text =
            "We have three options: (1) the first, (2) the second, and (3) the third.";
        const ranges = rangesFromChunks(text, [
            "We have three options: (1) the first, (2) the second, and (3) the third.",
        ]);
        expect(slice(text, splitOnEnumeratedListAfterColon(ranges, text))).toEqual(
            [
                "We have three options: (1) the first, (2) the second, and (3) the third.",
            ],
        );
    });

    it("does NOT split when the parenthesized item contains non-digits", () => {
        // `(i)` Roman numerals and `(a)` alphabetic labels are common but
        // less reliable as sentence-break signals — keep the rule narrow.
        const text =
            "We have two options: (i) The first one. (ii) The second one.";
        const ranges = rangesFromChunks(text, [
            "We have two options: (i) The first one. (ii) The second one.",
        ]);
        expect(slice(text, splitOnEnumeratedListAfterColon(ranges, text))).toEqual(
            ["We have two options: (i) The first one. (ii) The second one."],
        );
    });

    it("does NOT split when there is no colon before the enumerator", () => {
        const text = "He said (1) The first. (2) The second.";
        // Pretend sentencex already split correctly on the periods.
        const ranges = rangesFromChunks(text, [
            "He said (1) The first.",
            "(2) The second.",
        ]);
        expect(slice(text, splitOnEnumeratedListAfterColon(ranges, text))).toEqual(
            ["He said (1) The first.", "(2) The second."],
        );
    });

    it("is a no-op when no enumerator pattern is present", () => {
        const text = "First sentence. Second sentence.";
        const ranges = rangesFromChunks(text, [
            "First sentence.",
            "Second sentence.",
        ]);
        expect(slice(text, splitOnEnumeratedListAfterColon(ranges, text))).toEqual(
            ["First sentence.", "Second sentence."],
        );
    });

    it("handles colon followed by a newline before the enumerator", () => {
        // Multi-line paragraph text uses `" "` line fillers, but the rule
        // should also be robust to other whitespace runs.
        const text =
            "Two cohorts:\n(1) The younger group consists of 5083 women.";
        const ranges = rangesFromChunks(text, [
            "Two cohorts:\n(1) The younger group consists of 5083 women.",
        ]);
        expect(slice(text, splitOnEnumeratedListAfterColon(ranges, text))).toEqual(
            ["Two cohorts:", "(1) The younger group consists of 5083 women."],
        );
    });

    it("returns an empty array for empty input", () => {
        expect(splitOnEnumeratedListAfterColon([], "")).toEqual([]);
    });
});

describe("splitTrailingNumericSubsectionLabel", () => {
    it("splits a trailing '4.1.' off when the next range is a heading title", () => {
        // Two heading lines collapsed into one paragraph — sentencex
        // splits at the colon-less period and leaves the label glued to
        // the previous heading.
        const { text, source } = paragraphFromLines([
            "4. Discussion",
            "4.1.",
            "Academic Performance in Pennsylvania Schools",
        ]);
        const ranges = rangesFromChunks(text, [
            "4. Discussion 4.1.",
            "Academic Performance in Pennsylvania Schools",
        ]);
        expect(
            slice(
                text,
                splitTrailingNumericSubsectionLabel(ranges, text, { source }),
            ),
        ).toEqual([
            "4. Discussion",
            "4.1.",
            "Academic Performance in Pennsylvania Schools",
        ]);
    });

    it("integrates with the full pipeline to merge label and title", () => {
        const { text, source } = paragraphFromLines([
            "4. Discussion",
            "4.1.",
            "Academic Performance in Pennsylvania Schools",
        ]);
        const ranges = rangesFromChunks(text, [
            "4. Discussion 4.1.",
            "Academic Performance in Pennsylvania Schools",
        ]);
        expect(
            slice(text, applyPostProcessing(ranges, text, { source })),
        ).toEqual([
            "4. Discussion",
            "4.1. Academic Performance in Pennsylvania Schools",
        ]);
    });

    it("handles deeper labels like '1.2.3.'", () => {
        const { text, source } = paragraphFromLines([
            "Background",
            "1.2.3.",
            "Sub Sub Section Title",
        ]);
        const ranges = rangesFromChunks(text, [
            "Background 1.2.3.",
            "Sub Sub Section Title",
        ]);
        expect(
            slice(
                text,
                splitTrailingNumericSubsectionLabel(ranges, text, { source }),
            ),
        ).toEqual(["Background", "1.2.3.", "Sub Sub Section Title"]);
    });

    it("does NOT split same-line prose ending in a decimal before a title-like range", () => {
        const { text, source } = paragraphFromLines([
            "The estimated value was 1.5. Robustness Checks",
        ]);
        const ranges = rangesFromChunks(text, [
            "The estimated value was 1.5.",
            "Robustness Checks",
        ]);
        expect(
            slice(
                text,
                splitTrailingNumericSubsectionLabel(ranges, text, { source }),
            ),
        ).toEqual(["The estimated value was 1.5.", "Robustness Checks"]);
    });

    it("does NOT split when the next range ends with a period", () => {
        // Real prose: "...version 1.5." followed by a normal sentence.
        const text = "We use version 1.5. The new release adds telemetry.";
        const ranges = rangesFromChunks(text, [
            "We use version 1.5.",
            "The new release adds telemetry.",
        ]);
        expect(
            slice(text, splitTrailingNumericSubsectionLabel(ranges, text)),
        ).toEqual([
            "We use version 1.5.",
            "The new release adds telemetry.",
        ]);
    });

    it("does NOT split when the next range is a regular prose continuation", () => {
        // No terminal punct on next, but the next range isn't Title-Cased.
        const text =
            "Then we did test 1.1. After completing the test we moved on";
        const ranges = rangesFromChunks(text, [
            "Then we did test 1.1.",
            "After completing the test we moved on",
        ]);
        expect(
            slice(text, splitTrailingNumericSubsectionLabel(ranges, text)),
        ).toEqual([
            "Then we did test 1.1.",
            "After completing the test we moved on",
        ]);
    });

    it("does NOT split a single-segment trailing number ('4.')", () => {
        // Bare-trailing-numeric is too risky (collides with `version 4.`,
        // step counters, etc.) — only multi-segment labels are recognized.
        const text = "Discussion 4. Some Heading Like Words";
        const ranges = rangesFromChunks(text, [
            "Discussion 4.",
            "Some Heading Like Words",
        ]);
        expect(
            slice(text, splitTrailingNumericSubsectionLabel(ranges, text)),
        ).toEqual(["Discussion 4.", "Some Heading Like Words"]);
    });

    it("does NOT split when this is the last range (nothing to merge into)", () => {
        const text = "Conclusion 4.1.";
        const ranges = rangesFromChunks(text, ["Conclusion 4.1."]);
        expect(
            slice(text, splitTrailingNumericSubsectionLabel(ranges, text)),
        ).toEqual(["Conclusion 4.1."]);
    });

    it("returns an empty array for empty input", () => {
        expect(splitTrailingNumericSubsectionLabel([], "")).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
// Reference-list collapse / re-split
// ---------------------------------------------------------------------------

describe("isReferenceParagraph (A∧B classifier)", () => {
    // Each positive must hit BOTH a reference-start (A1–A4) and a
    // reference-tail (B1–B5). Comments tag the rule firing.
    it("APA-style: Surname, Initials. (year). Title. Journal v(i). DOI", () => {
        // A2 + B1 + B2
        const text =
            "Aldoseri, A., Al-Khalifa, K. N., & Hamouda, A. M. (2023). " +
            "Re-thinking data strategy and integration for artificial " +
            "intelligence: Concepts, opportunities, and challenges. " +
            "Applied Sciences, 13(12), 7082. " +
            "https://doi.org/10.3390/app13127082";
        expect(isReferenceParagraph(text)).toBe(true);
    });

    it("Tibshirani-style: Surname, R.J. (year) Title. Journal Series, V: pages.", () => {
        // A2 + B3
        const text =
            "Tibshirani, R.J. (1996) \"Regression Shrinkage and Selection " +
            "Via the LASSO.\" Journal of the Royal Statistical Society, " +
            "Series B, 25: 267–288.";
        expect(isReferenceParagraph(text)).toBe(true);
    });

    it("ASR-style: Surname, FirstName, and FirstName Surname. year. Title. Journal V(I):pages.", () => {
        // A2 + B2
        const text =
            "Brunson, Rod K., and Jody Miller. 2006. \"Young Black Men " +
            "and Urban Policing in the United States.\" British Journal " +
            "of Criminology 46(4):613–40.";
        expect(isReferenceParagraph(text)).toBe(true);
    });

    it("FirstName-Surname-year-Title-Pp.: A4 + B4", () => {
        const text =
            "Patrick Sharkey. 2011. \"Converging Evidence for Neighborhood " +
            "Effects on Children's Test Scores: An Experimental, Quasi-" +
            "Experimental, and Observational Comparison.\" Pp. 255–76 in " +
            "Whither Opportunity: Rising Inequality, Schools, and " +
            "Children's Life Chances, edited by G. J. Duncan and R. J. " +
            "Murnane.";
        expect(isReferenceParagraph(text)).toBe(true);
    });

    it("Numbered list: [12] Surname, Initial. (year). Title. Journal v(i), pages. DOI", () => {
        // A1 + B1 + B2
        const text =
            "[12] Lee, J. (2018). Some study title here. Journal Name " +
            "9(2), 100-110. https://doi.org/10.1234/abc";
        expect(isReferenceParagraph(text)).toBe(true);
    });

    it("Science-style numbered with bare DOI prefix and PMID: A1 + B1 + B6", () => {
        // Real-world shape from 7552DIBA / 2HWTUN94 page 11. The DOI
        // is written `doi: 10.1038/...` (no `doi.org/`); the PMID is a
        // strong biomedical reference signal.
        const text =
            "1. B. F. C. Kafsack et al., A transcriptional switch underlies " +
            "commitment to sexual development in malaria parasites. Nature " +
            "507, 248–252 (2014). doi: 10.1038/nature12920; pmid: 24572369";
        expect(isReferenceParagraph(text)).toBe(true);
    });

    it("Initials-Surname (no comma): T.M. and E.J. Atkinson...", () => {
        // A3 + B5 (Technical Report keyword in tail)
        const text =
            "T.M. and E.J. Atkinson (1997) \"An Introduction to Recursive " +
            "Partitioning Using the RPART Routines.\" Technical Report " +
            "# 61, Mayo Foundation.";
        expect(isReferenceParagraph(text)).toBe(true);
    });

    it("Book reference with University Press tail: A2 + B5", () => {
        const text =
            "Bourgois, Philippe. 2003. In Search of Respect: Selling Crack " +
            "in El Barrio. Cambridge, UK: Cambridge University Press.";
        expect(isReferenceParagraph(text)).toBe(true);
    });

    // Negatives: each must NOT be classified as a reference paragraph.
    it("does NOT classify normal prose with one inline citation", () => {
        const text =
            "Recent work by Smith et al. (2023) demonstrates that frontier " +
            "effects persist across regions, although Jones (2021) reports " +
            "null results in coastal samples.";
        expect(isReferenceParagraph(text)).toBe(false);
    });

    it("does NOT classify an acknowledgments paragraph", () => {
        const text =
            "We thank J. Smith, K. Jones, and the seminar participants at " +
            "NYU for comments. This work was supported by NSF grant " +
            "2017–01234.";
        expect(isReferenceParagraph(text)).toBe(false);
    });

    it("does NOT classify a cover-page author block", () => {
        const text =
            "Sunil Kumar Dogga, Jesse C. Rop, Juliana Cudini, Elias Farr, " +
            "Antoine Dara, Dinkorma Ouologuem";
        expect(isReferenceParagraph(text)).toBe(false);
    });

    it("does NOT classify methods text mentioning year & DOI but not reference-shaped", () => {
        const text =
            "We retrieved the corpus on 2023-01-12 from " +
            "https://example.org/data, then filtered to the 1997 cohort. " +
            "Standard errors are clustered at the school level.";
        expect(isReferenceParagraph(text)).toBe(false);
    });

    it("does NOT classify narrative beginning with formal-looking citation but no tail", () => {
        const text =
            "Smith, J. (2023). This study examines how teachers respond " +
            "to gradebook visibility in real classrooms across the country.";
        expect(isReferenceParagraph(text)).toBe(false);
    });

    it("does NOT classify prose that contains a colon-separated number pair", () => {
        // B3 must require an explicit page range; a bare `Vol:Page` form
        // could otherwise come from prose like ratios, time-of-day,
        // scores, or threshold values. Without the range guard, a
        // narrative paragraph beginning with an A2-shaped citation could
        // hit B3 spuriously and be collapsed.
        const text =
            "Smith, J. argues that the relevant threshold is 12:34 in " +
            "this analysis, and Jones (2021) confirms the result holds " +
            "across cohorts at every observation level we examined.";
        expect(isReferenceParagraph(text)).toBe(false);
    });

    it("does NOT classify a stub paragraph", () => {
        expect(isReferenceParagraph("See [12].")).toBe(false);
    });

    it("hasReferenceStart returns true for A2 with R.J. (no space)", () => {
        expect(hasReferenceStart("Tibshirani, R.J. (1996) ...")).toBe(true);
    });

    it("hasReferenceStart matches hyphenated surnames (Durán-Narucki)", () => {
        // Hyphenated compound surnames must match A2 — the second
        // component can start with an uppercase letter.
        expect(
            hasReferenceStart(
                "Durán-Narucki, Valkiria. 2008. \"School Building Condition...\"",
            ),
        ).toBe(true);
    });

    it("hasReferenceStart still rejects all-caps regions like 'Princeton, NJ:'", () => {
        // Regression guard for the NAME_TAIL change. `Princeton, NJ`
        // must not match A2 — `NJ` is all-caps after the comma.
        expect(hasReferenceStart("Princeton, NJ: Princeton University")).toBe(
            false,
        );
    });

    it("hasReferenceStart matches all-caps surnames (BOTTOMS, A.E)", () => {
        // European-style references (e.g. 2YWA8DTZ p17) typeset author
        // surnames in ALL CAPS. The 3+ caps SURNAME alternative must
        // match.
        expect(
            hasReferenceStart(
                "BOTTOMS, A.E & P. WILES (2002), Environmental Criminology.",
            ),
        ).toBe(true);
        expect(
            hasReferenceStart(
                "BUTLER, T. & G. ROBSON (2001), Social Capital.",
            ),
        ).toBe(true);
        expect(
            hasReferenceStart(
                "BRANTINGHAM, P. J., G. E. TITA, M. B. SHORT (2012)",
            ),
        ).toBe(true);
    });

    it("hasReferenceStart matches D'Augustino-style apostrophe surnames", () => {
        // UCZSE63I p30: 'D'Augustino, Ralph B. 1998. ...' — the surname
        // is Cap+apostrophe+Cap+lower, which the mixed-case alternative
        // accepts because the trailing 'ugustino' is lowercase.
        expect(
            hasReferenceStart("D’Augustino, Ralph B. 1998."),
        ).toBe(true);
        expect(
            hasReferenceStart("O’Neil, James. 2010."),
        ).toBe(true);
    });

    it("isReferenceParagraph fires on European all-caps style refs", () => {
        const text =
            "BOTTOMS, A.E & P. WILES (2002), Environmental Criminology. " +
            "In: M. Maguire, R. Morgan & R. Reiner, eds., The Oxford " +
            "Handbook of Criminology, Oxford: Oxford University Press, " +
            "pp. 620–656.";
        // A2 (BOTTOMS surname-comma-initial) + B5 (University Press in tail)
        expect(isReferenceParagraph(text)).toBe(true);
    });

    it("hasReferenceTail B2 fires with optional space between volume and parens", () => {
        // PZXKV348 p37: 'Statistical 84 (408): 862–74.' — the relaxed
        // B2 must match the spaced form.
        expect(hasReferenceTail("Statistical 84 (408): 862–74.")).toBe(true);
        // No-space form (Pediatrics-style) must continue to match.
        expect(
            hasReferenceTail("British Journal of Criminology 46(4):613–40."),
        ).toBe(true);
    });

    it("isReferenceParagraph fires on space-(Issue) APA-style refs", () => {
        const text =
            "Heckman, James J., Hidehiko Ichimura, Jeffrey Smith, and " +
            "Petra Todd. 1998. \"Characterizing Selection Bias Using " +
            "Experimental Data.\" Econometrica 66 (5): 1017–1098.";
        expect(isReferenceParagraph(text)).toBe(true);
    });

    it("does NOT classify acronym-led organization prose with URL tail", () => {
        // The all-caps SURNAME alternative looked like a citation entry
        // when paired with a full given name, e.g. `NASA, Johnson Space
        // Center`. Combined with a URL tail (B1), this would falsely
        // collapse normal prose into one reference. The fix: A2 requires
        // **initial-only** post-comma for all-caps surnames.
        const nasa =
            "NASA, Johnson Space Center provides extensive flight " +
            "training for new astronauts and continues to operate the " +
            "International Space Station; see https://www.nasa.gov/jsc/ " +
            "for current programs.";
        expect(hasReferenceStart(nasa)).toBe(false);
        expect(isReferenceParagraph(nasa)).toBe(false);

        // Variants with DOI in tail must also stay rejected.
        const cdc =
            "CDC, Atlanta Field Office released the new guidelines on " +
            "respiratory infection control in 2024; the formal report " +
            "is at https://doi.org/10.15585/mmwr.example with full " +
            "supplemental tables.";
        expect(hasReferenceStart(cdc)).toBe(false);
        expect(isReferenceParagraph(cdc)).toBe(false);

        // Acronym + acronym (e.g. `CDC, MMWR`) must also not match A2 —
        // the all-caps post-comma token isn't an initial.
        const cdcMmwr =
            "CDC, MMWR Quick Stats reports new findings on the rates " +
            "of seasonal influenza and pneumococcal disease; see the " +
            "interactive dashboard at https://www.cdc.gov/mmwr/.";
        expect(hasReferenceStart(cdcMmwr)).toBe(false);
        expect(isReferenceParagraph(cdcMmwr)).toBe(false);
    });

    it("still fires on real all-caps reference entries (initial post-comma)", () => {
        // Regression guard: the all-caps SURNAME path must still work
        // when the post-comma token is an initial pattern.
        expect(
            hasReferenceStart("BOTTOMS, A.E & P. WILES (2002), ..."),
        ).toBe(true);
        expect(
            hasReferenceStart("BUTLER, T. & G. ROBSON (2001), ..."),
        ).toBe(true);
        expect(
            hasReferenceStart("BRANTINGHAM, P. J., G. E. TITA, ..."),
        ).toBe(true);
    });

    it("hasReferenceStart returns false on a lowercase continuation paragraph", () => {
        expect(
            hasReferenceStart(
                "artificial intelligence: Concepts, opportunities, and challenges.",
            ),
        ).toBe(false);
    });

    it("hasReferenceTail B5 only fires in the trailing window", () => {
        // "Press" appears in normal prose far from the end — should NOT
        // count as a reference tail.
        const longProse = "We pressed Press release Z.".padEnd(400, "x");
        expect(hasReferenceTail(longProse)).toBe(false);
        // But a real publisher tail at the end should fire.
        const reference =
            "Bourgois, Philippe. 2003. In Search of Respect. Cambridge: " +
            "Cambridge University Press.";
        expect(hasReferenceTail(reference)).toBe(true);
    });

    it("hasReferenceTail B5 does not fire on lowercase prose publishing mentions", () => {
        const prose =
            "1. Open access can affect publishing options for researchers.";
        expect(hasReferenceTail(prose)).toBe(false);
        expect(isReferenceParagraph(prose)).toBe(false);
    });
});

describe("findReferenceBoundaries", () => {
    it("finds the 3 boundaries inside a 4-references-merged paragraph (NLNMPWNQ p25 para_p25_1)", () => {
        const text =
            "Angrist, Joshua D., and Jörn-Steffen Pischke. 2008. Mostly " +
            "Harmless Econometrics: An Empiricist's Companion. Princeton, " +
            "NJ: Princeton University Press. " +
            "Athey, Susan, and Guido W. Imbens. 2017. \"The State of " +
            "Applied Econometrics: Causality and Policy Evaluation.\" " +
            "Journal of Economic Perspectives 31(2):3–32. " +
            "Barrett, John Q. 1998. \"Deciding the Stop and Frisk " +
            "Cases: A Look Inside the Supreme Court's Conference.\" " +
            "St. John's Law Review 72(3):749–844. " +
            "Beck, Brenden. 2019. \"Broken Windows in the Cul-de-Sac? " +
            "Race/Ethnicity and Quality-of-Life Policing in the Changing " +
            "Suburbs.\" Crime & Delinquency 65(2):270–92.";
        const boundaries = findReferenceBoundaries(text);
        // Each boundary is the offset of the first character of the
        // *next* reference's opening token.
        expect(boundaries).toEqual([
            text.indexOf("Athey, Susan"),
            text.indexOf("Barrett, John"),
            text.indexOf("Beck, Brenden"),
        ]);
    });

    it("returns [] for a single-reference paragraph", () => {
        const text =
            "Aldoseri, A., Al-Khalifa, K. N., & Hamouda, A. M. (2023). " +
            "Re-thinking. Applied Sciences, 13(12), 7082. " +
            "https://doi.org/10.3390/app13127082";
        expect(findReferenceBoundaries(text)).toEqual([]);
    });

    it("finds a URL-ending boundary (no period before next reference)", () => {
        const text =
            "...corpora. https://doi.org/10.3390/app13127082 Smith, J. (2024). Title.";
        const boundaries = findReferenceBoundaries(text);
        expect(boundaries).toEqual([text.indexOf("Smith")]);
    });

    it("finds a URL-ending boundary with bare doi.org", () => {
        const text =
            "First reference body. doi.org/10.1234/abc Jones, K., & Lee, M. (2024). Title.";
        const boundaries = findReferenceBoundaries(text);
        expect(boundaries).toEqual([text.indexOf("Jones")]);
    });

    it("returns [] on negative-control prose", () => {
        const text = "...wonderfully written. New England, however, was different.";
        expect(findReferenceBoundaries(text)).toEqual([]);
    });

    it("non-numbered: in-reference middle-initial author lists do NOT split", () => {
        // Real shape from NLNMPWNQ p25 para_p25_3 (Bor reference): the
        // author list contains `Atheendar S. Venkataramani` where `S.`
        // is a middle initial. Without the lookbehind, the boundary
        // detector would split at `S. Venkataramani, David` (A2-like)
        // even though it's mid-author-list, not a reference boundary.
        const text =
            "Bor, Jacob, Atheendar S. Venkataramani, David R. Williams, " +
            "and Alexander C. Tsai. 2018. \"Police Killings and Their " +
            "Spillover Effects on the Mental Health of Black Americans: " +
            "A Population-Based, Quasi-Experimental Study.\" The Lancet " +
            "392(10144):302–10. " +
            "Bourgois, Philippe. 2003. In Search of Respect. Cambridge: " +
            "Cambridge University Press.";
        const boundaries = findReferenceBoundaries(text);
        // Only one boundary expected: between Bor's reference (ends at
        // 392(10144):302–10.) and Bourgois's reference.
        expect(boundaries).toEqual([text.indexOf("Bourgois, Philippe")]);
    });

    it("non-numbered: short middle-initial like 'Brame ... Michael G. Turner' does NOT split", () => {
        const text =
            "Brame, Robert, Michael G. Turner, Raymond Paternoster, and " +
            "Shawn D. Bushway. 2012. \"Cumulative Prevalence of Arrest " +
            "from Ages 8 to 23 in a National Sample.\" Pediatrics 129(1):21–27.";
        // Single reference; should produce no boundaries internally.
        expect(findReferenceBoundaries(text)).toEqual([]);
    });

    it("returns [] for empty input", () => {
        expect(findReferenceBoundaries("")).toEqual([]);
    });

    it("Science-style numbered references with PMID-then-number transitions", () => {
        // Real shape from 7552DIBA / 2HWTUN94 page 11: numbered refs where
        // each entry ends in `pmid: NNNNNNNN` (no period) and the next
        // entry starts with `<digit>. <Initial>. <Surname>...`.
        const text =
            "1. B. F. C. Kafsack et al., A transcriptional switch underlies " +
            "commitment to sexual development in malaria parasites. Nature " +
            "507, 248–252 (2014). doi: 10.1038/nature12920; pmid: 24572369 " +
            "2. A. Sinha et al., A cascade of DNA-binding proteins for " +
            "sexual commitment and development in Plasmodium. Nature 507, " +
            "253–257 (2014). doi: 10.1038/nature12970; pmid: 24572359 " +
            "3. N. M. B. Brancucci et al., Lysophosphatidylcholine.";
        const boundaries = findReferenceBoundaries(text);
        expect(boundaries).toEqual([
            text.indexOf("2. A. Sinha"),
            text.indexOf("3. N. M. B."),
        ]);
    });

    it("numbered-style paragraph: in-reference author lists do NOT split", () => {
        // Real shape from 7552DIBA p10 para_p10_X (ref 24): a numbered
        // reference whose author list has multiple `<Surname>, <Initial>.`
        // tokens internally. The boundary detector must NOT split inside
        // the author list — only at the next numbered marker.
        const text =
            "23. T. Nessel et al., EXP1 is required for organisation. " +
            "Cell. Microbiol. 22, e13168 (2020). doi: 10.1111/cmi.13168; " +
            "pmid: 31990132 " +
            "24. R. L. Coppel, S. Lustigman, L. Murray, R. F. Anders, " +
            "MESA is a Plasmodium falciparum phosphoprotein associated " +
            "with the erythrocyte membrane skeleton. Mol. Biochem. " +
            "Parasitol. 31, 223–231 (1988). doi: 10.1016/0166-6851(88)" +
            "90152-1; pmid: 3065643";
        const boundaries = findReferenceBoundaries(text);
        // Only one boundary expected: between ref 23 and ref 24.
        expect(boundaries).toEqual([text.indexOf("24. R. L. Coppel")]);
    });

    it("does NOT use the looser numbered-boundary on a non-numbered paragraph", () => {
        // A paragraph whose first reference starts with "Author, X." (not a
        // numbered list) should not trigger the loose `\s+ N. Capital`
        // pattern, so an in-text "see 12. Some" doesn't fire.
        const text =
            "Smith, John D. (2023). A study of effects, see 12. Some " +
            "results were observed in the second cohort. Applied " +
            "Sciences, 13(12), 7082. https://doi.org/10.3390/abc";
        // No reference boundary should be detected — the paragraph has
        // exactly one reference and is not numbered-style.
        expect(findReferenceBoundaries(text)).toEqual([]);
    });
});

describe("mergeReferenceListSentences", () => {
    it("non-reference ranges pass through unchanged", () => {
        const text =
            "Recent work by Smith et al. (2023) demonstrates the effect. " +
            "Jones (2021) reports null results.";
        const input = rangesFromChunks(text, [
            "Recent work by Smith et al. (2023) demonstrates the effect.",
            "Jones (2021) reports null results.",
        ]);
        const out = mergeReferenceListSentences(input, text);
        expect(out).toBe(input);
        expect(slice(text, out)).toEqual(slice(text, input));
    });

    it("para_p5_3 alone — A2 fires but no B-tail → unchanged", () => {
        // The first line of an APA reference, before the title/journal/DOI
        // continuation lands in a separate paragraph.
        const text =
            "Aldoseri, A., Al-Khalifa, K. N., & Hamouda, A. M. (2023). " +
            "Re-thinking data strategy and integration for";
        const input = rangesFromChunks(text, [
            "Aldoseri, A., Al-Khalifa, K. N., & Hamouda, A. M. (2023).",
            "Re-thinking data strategy and integration for",
        ]);
        const out = mergeReferenceListSentences(input, text);
        expect(out).toBe(input);
    });

    it("para_p5_4 alone — no A-pattern → unchanged", () => {
        // The continuation lines of an APA reference; starts lowercase.
        const text =
            "artificial intelligence: Concepts, opportunities, and " +
            "challenges. Applied Sciences, 13(12), 7082. " +
            "https://doi.org/10.3390/app13127082";
        const input = rangesFromChunks(text, [
            "artificial intelligence: Concepts, opportunities, and challenges.",
            "Applied Sciences, 13(12), 7082.",
            "https://doi.org/10.3390/app13127082",
        ]);
        const out = mergeReferenceListSentences(input, text);
        expect(out).toBe(input);
    });

    it("synthetic single-paragraph reference collapses to 1 range", () => {
        const text =
            "Aldoseri, A., Al-Khalifa, K. N., & Hamouda, A. M. (2023). " +
            "Re-thinking data strategy and integration for artificial " +
            "intelligence: Concepts, opportunities, and challenges. " +
            "Applied Sciences, 13(12), 7082. " +
            "https://doi.org/10.3390/app13127082";
        // Simulate sentencex's over-split.
        const input = rangesFromChunks(text, [
            "Aldoseri, A., Al-Khalifa, K. N., & Hamouda, A. M. (2023).",
            "Re-thinking data strategy and integration for artificial intelligence: Concepts, opportunities, and challenges.",
            "Applied Sciences, 13(12), 7082.",
            "https://doi.org/10.3390/app13127082",
        ]);
        const out = mergeReferenceListSentences(input, text);
        expect(out).toHaveLength(1);
        expect(slice(text, out)).toEqual([text.trim()]);
    });

    it("multi-reference paragraph splits into N ranges at boundaries", () => {
        const text =
            "Angrist, Joshua D., and Jörn-Steffen Pischke. 2008. Mostly " +
            "Harmless Econometrics: An Empiricist's Companion. Princeton, " +
            "NJ: Princeton University Press. " +
            "Athey, Susan, and Guido W. Imbens. 2017. \"The State of " +
            "Applied Econometrics: Causality and Policy Evaluation.\" " +
            "Journal of Economic Perspectives 31(2):3–32. " +
            "Barrett, John Q. 1998. \"Deciding the Stop and Frisk " +
            "Cases.\" St. John's Law Review 72(3):749–844. " +
            "Beck, Brenden. 2019. \"Broken Windows in the Cul-de-Sac?\" " +
            "Crime & Delinquency 65(2):270–92.";
        // Pretend sentencex over-split into many fragments.
        const input = rangesFromChunks(text, [
            "Angrist, Joshua D., and Jörn-Steffen Pischke.",
            "2008. Mostly Harmless Econometrics: An Empiricist's Companion.",
            "Princeton, NJ: Princeton University Press.",
            "Athey, Susan, and Guido W. Imbens.",
            "2017. \"The State of Applied Econometrics: Causality and Policy Evaluation.\"",
            "Journal of Economic Perspectives 31(2):3–32.",
            "Barrett, John Q. 1998.",
            "\"Deciding the Stop and Frisk Cases.\"",
            "St. John's Law Review 72(3):749–844.",
            "Beck, Brenden.",
            "2019. \"Broken Windows in the Cul-de-Sac?\"",
            "Crime & Delinquency 65(2):270–92.",
        ]);
        const out = mergeReferenceListSentences(input, text);
        expect(out).toHaveLength(4);
        const sliced = slice(text, out);
        expect(sliced[0].startsWith("Angrist, Joshua D.")).toBe(true);
        expect(sliced[0].endsWith("Princeton University Press.")).toBe(true);
        expect(sliced[1].startsWith("Athey, Susan")).toBe(true);
        expect(sliced[1].endsWith("31(2):3–32.")).toBe(true);
        expect(sliced[2].startsWith("Barrett, John Q.")).toBe(true);
        expect(sliced[2].endsWith("72(3):749–844.")).toBe(true);
        expect(sliced[3].startsWith("Beck, Brenden")).toBe(true);
        expect(sliced[3].endsWith("65(2):270–92.")).toBe(true);
    });

    it("URL-ending reference boundary splits into 2 ranges", () => {
        const text =
            "Smith, J. (2023). Title One. doi.org/10.1234/abc " +
            "Jones, K., & Lee, M. (2024). Title Two. " +
            "https://example.org/xyz";
        // sentencex would split on every period.
        const input = rangesFromChunks(text, [
            "Smith, J. (2023).",
            "Title One.",
            "doi.org/10.1234/abc Jones, K., & Lee, M. (2024).",
            "Title Two.",
            "https://example.org/xyz",
        ]);
        const out = mergeReferenceListSentences(input, text);
        expect(out).toHaveLength(2);
        const sliced = slice(text, out);
        expect(sliced[0].startsWith("Smith, J.")).toBe(true);
        expect(sliced[0]).toContain("doi.org/10.1234/abc");
        expect(sliced[1].startsWith("Jones, K.")).toBe(true);
    });

    it("returns input unchanged when paragraph is too short", () => {
        const text = "See [12].";
        const input = rangesFromChunks(text, ["See [12]."]);
        const out = mergeReferenceListSentences(input, text);
        expect(out).toBe(input);
    });

    it("integrates through applyPostProcessing for a single-reference paragraph", () => {
        const text =
            "Aldoseri, A., Al-Khalifa, K. N., & Hamouda, A. M. (2023). " +
            "Re-thinking. Applied Sciences, 13(12), 7082. " +
            "https://doi.org/10.3390/app13127082";
        const input = rangesFromChunks(text, [
            "Aldoseri, A., Al-Khalifa, K. N., & Hamouda, A. M. (2023).",
            "Re-thinking.",
            "Applied Sciences, 13(12), 7082.",
            "https://doi.org/10.3390/app13127082",
        ]);
        const out = applyPostProcessing(input, text);
        expect(out).toHaveLength(1);
        expect(slice(text, out)).toEqual([text.trim()]);
    });

    it("collapses a numbered reference ending in journal year-volume metadata", () => {
        const text =
            "[48] Mian SA, Rouault-Pierre K, Smith AE, et al. SF3B1 mutant " +
            "MDS-initiating cells may arise from the haematopoietic stem " +
            "cell compartment. Nat Commun 2015;6:10004.";
        const input = rangesFromChunks(text, [
            "[48] Mian SA, Rouault-Pierre K, Smith AE, et al.",
            "SF3B1 mutant MDS-initiating cells may arise from the haematopoietic stem cell compartment.",
            "Nat Commun 2015;6:10004.",
        ]);
        const out = mergeReferenceListSentences(input, text);
        expect(slice(text, out)).toEqual([text.trim()]);
    });

    it("collapses a reference ending in news source-date metadata", () => {
        const text =
            "Smith, J. (2024). Market reactions after the announcement. " +
            "Forbes Magazine (2024 May 2)";
        const input = rangesFromChunks(text, [
            "Smith, J. (2024).",
            "Market reactions after the announcement.",
            "Forbes Magazine (2024 May 2)",
        ]);
        const out = mergeReferenceListSentences(input, text);
        expect(slice(text, out)).toEqual([text.trim()]);
    });
});

describe("mergedRangesValid (sanity invariant for the fallback path)", () => {
    // The reference text used for these ranges is a real
    // multi-reference paragraph; the test cases craft different
    // candidate `newRanges` arrays to drive each failure mode.
    const text =
        "Smith, J. (2023). Title One. Applied Sciences, 13(12), 7082-7090. " +
        "https://doi.org/10.1234/abc " +
        "Jones, K. (2024). Title Two. Applied Sciences, 14(1), 8000-8010. " +
        "https://doi.org/10.5678/xyz";

    it("accepts well-formed reference ranges", () => {
        const start1 = 0;
        const end1 = text.indexOf("Jones, K.") - 1; // before the boundary space
        const start2 = text.indexOf("Jones, K.");
        const end2 = text.length;
        expect(
            mergedRangesValid(
                [
                    { start: start1, end: end1 },
                    { start: start2, end: end2 },
                ],
                text,
            ),
        ).toBe(true);
    });

    it("rejects an empty range (end <= start)", () => {
        // Second range collapsed to zero length.
        expect(
            mergedRangesValid(
                [
                    { start: 0, end: 10 },
                    { start: 50, end: 50 },
                ],
                text,
            ),
        ).toBe(false);
    });

    it("rejects out-of-order ranges (overlap with previous)", () => {
        // Third range starts inside the second.
        const end1 = text.indexOf("Jones, K.") - 1;
        const start2 = text.indexOf("Jones, K.");
        expect(
            mergedRangesValid(
                [
                    { start: 0, end: end1 },
                    { start: start2, end: text.length },
                    { start: start2 + 5, end: text.length }, // overlaps with previous
                ],
                text,
            ),
        ).toBe(false);
    });

    it("rejects a range whose text does not start with a reference-start", () => {
        // Cover the text starting at "Title One" (mid-reference; no
        // A-pattern matches "Title One.").
        const titleStart = text.indexOf("Title One");
        expect(
            mergedRangesValid(
                [{ start: titleStart, end: titleStart + 30 }],
                text,
            ),
        ).toBe(false);
    });

    it("rejects an empty list of ranges as trivially valid? — no, accepts (no checks fire)", () => {
        // Documenting current behaviour: an empty list passes the
        // invariant. The callers don't rely on this branch (they
        // bail earlier with `if (newRanges.length === 0) return
        // ranges as SentenceRange[]`).
        expect(mergedRangesValid([], text)).toBe(true);
    });
});

describe("mergeReferenceListSentences fallback path", () => {
    // End-to-end: when the boundary detector finds a boundary but the
    // resulting first segment somehow doesn't start with a reference-
    // start, the step must return the original splitter ranges
    // unchanged. We construct a paragraph that triggers detection
    // (A2 + B1) but whose only viable boundary partition would put a
    // non-reference-start fragment first, exercising the fallback.
    //
    // In practice this is hard to trigger from real input — the
    // boundary regex is left-anchored on a reference-start prefix, and
    // the first range starts at the (already-reference-shaped)
    // paragraph trim-start. So the fallback is defense-in-depth, and
    // we mostly verify it via `mergedRangesValid` above. The
    // end-to-end test below at least confirms a clean pass-through on
    // a normal-prose input that doesn't trigger detection.
    it("leaves normal prose unchanged (detection fails)", () => {
        const text =
            "Recent work by Smith et al. (2023) demonstrates that frontier " +
            "effects persist across regions, although Jones (2021) reports " +
            "null results in coastal samples.";
        const input = rangesFromChunks(text, [
            "Recent work by Smith et al. (2023) demonstrates that frontier effects persist across regions, although Jones (2021) reports null results in coastal samples.",
        ]);
        const out = mergeReferenceListSentences(input, text);
        // Should be the exact same array (no detection → early return).
        expect(out).toBe(input);
    });
});

// ---------------------------------------------------------------------------
// New behavior: B7 tail (old-style journal-abbrev), continuation paragraphs,
// and false-positive guards.
// ---------------------------------------------------------------------------

describe("hasReferenceTail B2 — closed-list issue tokens (months, seasons, Suppl./Pt.)", () => {
    it("fires on `…Economica 47 (November): 387–406` (PZXKV348 Hendry-style)", () => {
        const text =
            "Hendry, David. 1980. \"Econometrices: Alchemy or Science?\" " +
            "Economica 47 (November): 387–406.";
        expect(hasReferenceTail(text)).toBe(true);
    });

    it("fires on `…Quarterly Journal 9 (Spring): 100–120`", () => {
        const text =
            "Author, A. 2024. \"Title.\" Quarterly Journal 9 (Spring): 100–120.";
        expect(hasReferenceTail(text)).toBe(true);
    });

    it("fires on supplement / part / abbreviated-month forms", () => {
        expect(
            hasReferenceTail("...Annu. Rev. 7 (Suppl.): 50–60."),
        ).toBe(true);
        expect(
            hasReferenceTail("...Journal X 5 (Suppl. 2): 100–110."),
        ).toBe(true);
        expect(
            hasReferenceTail("...Journal Y 12 (Pt. 2): 50–80."),
        ).toBe(true);
        expect(
            hasReferenceTail("...Journal Z 1 (Nov): 5–10."),
        ).toBe(true);
    });

    it("still fires on canonical digit-issue tails (regression)", () => {
        // Existing B2 cases must still match.
        expect(
            hasReferenceTail(
                "Smith, J. (2023). Title. Applied Sciences, 13(12), 7082.",
            ),
        ).toBe(true);
        expect(
            hasReferenceTail(
                "...Journal of Economic Perspectives 31(2):3–32.",
            ),
        ).toBe(true);
        expect(hasReferenceTail("...84 (408): 862–74")).toBe(true);
    });

    it("does NOT fire on the reviewer-flagged prose shape", () => {
        // Reviewer-flagged: numbered/list prose like
        // `[1] Use bus 4 (red): 50–60 passengers` would have been
        // accepted by a wildcard `[^)]+` letter arm. The closed token
        // list rejects `(red)` because it isn't a known issue token.
        expect(
            hasReferenceTail("[1] Use bus 4 (red): 50–60 passengers"),
        ).toBe(false);
        expect(
            hasReferenceTail("Bus 4 (red): 50–60 passengers"),
        ).toBe(false);
    });

    it("does NOT fire on capital-token prose tokens that aren't real issue markers", () => {
        // `(Bus 1)` and `(Conference Hall)` start with capitals but aren't
        // in the citation issue-token list, so they're rejected.
        expect(
            hasReferenceTail("see Bus 4 (Bus 1): 50–60 passengers"),
        ).toBe(false);
        expect(
            hasReferenceTail(
                "conference 4 (Conference Hall): 50–60 attendees",
            ),
        ).toBe(false);
    });

    it("does NOT fire on contrived prose with letters in parens but no page range", () => {
        // Even if the parens content matches an issue token, the page
        // range is REQUIRED for the letter arm — `(November): 50` (no
        // range) doesn't fire.
        expect(
            hasReferenceTail("issue 47 (November): 50 cards remained"),
        ).toBe(false);
    });

    it("does NOT fire on letters in parens without colon/comma after", () => {
        expect(
            hasReferenceTail("we visited 5 (no really) and saw 50 things"),
        ).toBe(false);
    });
});

describe("hasReferenceTail B7 (old-style journal-abbrev tail)", () => {
    it("fires on `…J. Chem. Phys. 128 114114`", () => {
        const text =
            "[1] Giurleo J T and Talaga D S 2008 Global ﬁtting without a " +
            "global model J. Chem. Phys. 128 114114";
        expect(hasReferenceTail(text)).toBe(true);
    });

    it("fires on `…Chem. Phys. 95 1–28` (en-dash page range)", () => {
        const text =
            "[2] Landl G, Langthaler T 1991 Distribution of event times in " +
            "time-resolved fluorescence Chem. Phys. 95 1–28";
        expect(hasReferenceTail(text)).toBe(true);
    });

    it("does NOT fire on prose ending in a single abbreviation", () => {
        const text =
            "He retired in Oct. 2008 and 50 papers were published since then.";
        expect(hasReferenceTail(text)).toBe(false);
    });

    it("does NOT fire on numbered historical prose", () => {
        const text =
            "[1] In 2008, X happened across the field. " +
            "[2] In 2010, Y happened in the same region.";
        expect(hasReferenceTail(text)).toBe(false);
    });

    it("does NOT fire on prose ending with `Mr. Smith was born. 50 papers`", () => {
        const text = "Mr. Smith was born. 50 papers were published.";
        expect(hasReferenceTail(text)).toBe(false);
    });
});

describe("hasReferenceTail B8 (journal year-semicolon-volume tail)", () => {
    it("fires on biomedical journal publication metadata", () => {
        expect(hasReferenceTail("Clin Chem 1998;44(1):61–7.")).toBe(true);
        expect(hasReferenceTail("Nat Commun 2015;6:10004.")).toBe(true);
        expect(hasReferenceTail("Nature 2014;506(7488):328–33.")).toBe(true);
        expect(hasReferenceTail("Nature 2014;506(7487):240–4.")).toBe(true);
        expect(hasReferenceTail("Blood Cells 1994;20(2-3):364–9.")).toBe(true);
    });

    it("does NOT fire on prose with a semicolon and colon but no journal token", () => {
        const text =
            "The summary for 2015;6:10004 was recorded in the audit log.";
        expect(hasReferenceTail(text)).toBe(false);
    });
});

describe("hasReferenceTail B9 (source plus parenthesized publication date)", () => {
    it("fires on news and magazine source-date metadata", () => {
        expect(hasReferenceTail("CNN (2024 April 5)")).toBe(true);
        expect(hasReferenceTail("Forbes Magazine (2024 May 2)")).toBe(true);
        expect(hasReferenceTail("ABC News (2024 March 27)")).toBe(true);
        expect(hasReferenceTail("Fortune (2024 May 19)")).toBe(true);
    });

    it("does NOT fire on a parenthesized year-month without a source name", () => {
        expect(
            hasReferenceTail("The update was published (2024 May 2)"),
        ).toBe(false);
    });
});

describe("countInternalNumberedMarkers", () => {
    it("counts internal markers but excludes the start-of-text marker", () => {
        const text = "[1] Foo. [2] Bar. [3] Baz.";
        expect(countInternalNumberedMarkers(text)).toBe(2);
    });

    it("counts whitespace-preceded `N. Capital` and `N) Capital` forms", () => {
        const text = "1. First. 2. Second 3) Third 4. Fourth";
        // The leading `1.` has no preceding whitespace → excluded.
        // The remaining 3 markers are counted.
        expect(countInternalNumberedMarkers(text)).toBe(3);
    });

    it("returns 0 for plain prose without numbered markers", () => {
        const text =
            "Smith and Jones (2023) reported a strong effect across all groups.";
        expect(countInternalNumberedMarkers(text)).toBe(0);
    });
});

describe("hasContinuationTailEvidence (DOI/PMID only — strict)", () => {
    it("fires on bare `doi.org/<...>`", () => {
        expect(
            hasContinuationTailEvidence("trailing tail doi.org/10.1234/abcde"),
        ).toBe(true);
    });

    it("fires on canonical DOI URL", () => {
        expect(
            hasContinuationTailEvidence(
                "trailing tail https://doi.org/10.1038/nature12920",
            ),
        ).toBe(true);
    });

    it("fires on CrossRef DOI prefix `10.<digits>/...`", () => {
        expect(
            hasContinuationTailEvidence("doi: 10.1038/s41598-019-50768-y"),
        ).toBe(true);
    });

    it("fires on `pmid: <digits>`", () => {
        expect(hasContinuationTailEvidence("pmid: 31601834")).toBe(true);
    });

    it("does NOT fire on a plain `https://example.com` URL", () => {
        expect(
            hasContinuationTailEvidence(
                "discussed at length online; see https://example.com/page",
            ),
        ).toBe(false);
    });

    it("does NOT fire on a publisher keyword tail", () => {
        expect(
            hasContinuationTailEvidence("New York: Springer."),
        ).toBe(false);
    });
});

describe("isReferenceParagraph — multi-numbered with B7 tail", () => {
    it("accepts DPKD3QHI multi-numbered paragraph (`[1] … [2] … Chem. Phys. 95 1–28`)", () => {
        const text =
            "[1] Giurleo J T and Talaga D S 2008 Global ﬁtting without a " +
            "global model J. Chem. Phys. 128 114114 " +
            "[2] Landl G, Langthaler T 1991 Distribution of event times in " +
            "time-resolved fluorescence Chem. Phys. 95 1–28";
        expect(isReferenceParagraph(text)).toBe(true);
    });

    it("accepts DPKD3QHI single-ref paragraph ending with chained abbreviations", () => {
        const text =
            "[4] McKinnon A E, Szabo A G and Miller D R 1977 The deconvolution " +
            "of photoluminescence data J. Phys. Chem. 81 1564–70";
        expect(isReferenceParagraph(text)).toBe(true);
    });

    it("does NOT accept numbered historical prose with year tokens but no B-tail", () => {
        // The case the reviewer flagged: numbered prose with multiple year
        // tokens but no journal abbreviations + vol-pages. B7's
        // chained-abbrev requirement keeps this rejected.
        const text =
            "[1] In 2008, X happened across the region. " +
            "[2] In 2010, Y happened in the next study.";
        expect(isReferenceParagraph(text)).toBe(false);
    });

    it("does NOT accept numbered prose with `Mr. / Dr.` honorifics", () => {
        const text =
            "[1] Mr. Smith was born in 1950 and lived a productive life. " +
            "[2] Dr. Jones was born in 1955 and made important discoveries.";
        expect(isReferenceParagraph(text)).toBe(false);
    });
});

describe("isReferenceParagraph — multi-numbered with body-level evidence (path 2)", () => {
    it("accepts DPKD3QHI [10]/[11] paragraph (trailing ref ends `pp 271–82`)", () => {
        // Real shape from DPKD3QHI page 18 `para_p17_11`. The trailing
        // reference [11] ends with `pp 271–82` which doesn't match any
        // B-tail pattern (B7 anchored to end fails because the very last
        // token is `pp` not `Word.`). But ref [10]'s tail `Chem. Phys.
        // Lett. 120 455–9` sits in the body and matches the body-position
        // chained-abbrev guard.
        const text =
            "[10] James D R and Ware W R 1985 A fallacy in the interpretation " +
            "of fluorescence decay parameters Chem. Phys. Lett. 120 455–9 " +
            "[11] Bradley J V 1968 Distribution-Free Statistical Tests " +
            "(Englewood Cliffs, NJ: Prentice-Hall) pp 271–82";
        expect(isReferenceParagraph(text)).toBe(true);
    });

    it("does NOT accept numbered prose without a chained-abbrev + vol-pages anywhere", () => {
        // The body-position guard distinguishes real reference lists from
        // numbered prose that happens to have multiple year tokens.
        const text =
            "[1] In 2008, X happened across the region. " +
            "[2] In 2010, Y happened in the next study.";
        expect(isReferenceParagraph(text)).toBe(false);
    });

    it("does NOT accept numbered treatment-group prose", () => {
        const text =
            "[1] Treatment group received 100mg dose orally and was " +
            "monitored for 6 weeks. " +
            "[2] Control group received placebo and was monitored " +
            "for the same duration.";
        expect(isReferenceParagraph(text)).toBe(false);
    });

    it("does NOT accept numbered prose with chained abbrevs + numbers but no page range", () => {
        // The reviewer-flagged false-positive shape: a numbered prose
        // paragraph that contains chained `Word. Word.` followed by two
        // numbers (`Test. Cont. 100 200 ...`). Path 2's pattern requires
        // the trailing numerics to form a page range (digit + dash +
        // digit) — real reference tails always do, numbered prose does
        // not — so this is rejected.
        const text =
            "[1] In trial 1, Test. Cont. 100 200 outcomes were measured " +
            "across the cohort over a six-week period of observation. " +
            "[2] In trial 2, Test. Cont. 50 60 outcomes were measured " +
            "across the same cohort with a different intervention.";
        expect(isReferenceParagraph(text)).toBe(false);
    });

    it("does NOT accept numbered prose with `Item A. 12 345` shape", () => {
        // The single-letter `A.` is too short to satisfy the
        // `\p{L}{2,}` (≥3-char abbrev) requirement, so the chain
        // breaks at `A.` and Path 2 doesn't fire.
        const text =
            "[1] First step uses Item A. 12 345 measurements per cohort " +
            "with the appropriate calibration applied. " +
            "[2] Second step uses Item B. 67 890 measurements per cohort " +
            "with the same calibration.";
        expect(isReferenceParagraph(text)).toBe(false);
    });

    it("does NOT accept numbered prose with year-shaped 4-digit numbers + range", () => {
        // Reviewer-flagged: a 4-digit-year token following two chained
        // abbreviations and preceding a page range would have been
        // accepted by a `\d{1,4}` volume slot. The 3-digit volume cap
        // specifically prevents `2023`, `2008`, etc. from satisfying
        // the volume slot and avoids classifying numbered prose as
        // reference paragraphs.
        const t1 =
            "[1] The Dept. Agric. 2023 50-60 survey demonstrated reduced " +
            "yield across the four-county trial region. " +
            "[2] The Dept. Energy. 2024 70-80 survey extended the same " +
            "methodology to a different sector.";
        expect(isReferenceParagraph(t1)).toBe(false);

        const t2 =
            "[1] In trial, Test. Cont. 2008 100-200 outcomes were measured " +
            "across the cohort. [2] Foo. Bar. 2010 50-60 outcomes followed.";
        expect(isReferenceParagraph(t2)).toBe(false);
    });
});

describe("mergeReferenceListSentences — body-evidence multi-numbered (path 2)", () => {
    it("collapses DPKD3QHI [10]/[11] paragraph at the internal numbered marker", () => {
        const text =
            "[10] James D R and Ware W R 1985 A fallacy in the interpretation " +
            "of fluorescence decay parameters Chem. Phys. Lett. 120 455–9 " +
            "[11] Bradley J V 1968 Distribution-Free Statistical Tests " +
            "(Englewood Cliffs, NJ: Prentice-Hall) pp 271–82";
        // Simulate sentencex's over-split inside the paragraph.
        const input = rangesFromChunks(text, [
            "[10] James D R and Ware W R 1985 A fallacy in the interpretation of fluorescence decay parameters Chem. Phys.",
            "Lett. 120 455–9 [11] Bradley J V 1968 Distribution-Free Statistical Tests (Englewood Cliffs, NJ: Prentice-Hall) pp 271–82",
        ]);
        const out = mergeReferenceListSentences(input, text);
        const sliced = slice(text, out);
        expect(out).toHaveLength(2);
        expect(sliced[0].startsWith("[10] James")).toBe(true);
        expect(sliced[0].endsWith("Chem. Phys. Lett. 120 455–9")).toBe(true);
        expect(sliced[1].startsWith("[11] Bradley")).toBe(true);
        expect(sliced[1].endsWith("pp 271–82")).toBe(true);
    });
});

describe("isReferenceParagraph — continuation path", () => {
    it("accepts a 2HWTUN94-style column-wrap continuation paragraph", () => {
        const text =
            "quantification of sexual conversion rates in the malaria " +
            "parasite Plasmodium falciparum. Sci. Rep. 9, 14595 (2019). " +
            "doi: 10.1038/s41598-019-50768-y; pmid: 31601834 " +
            "20. G. A. Josling et al., Dissecting the role of PfAP2-G in " +
            "malaria gametocytogenesis. Nat. Commun. 11, 1503 (2020). " +
            "doi: 10.1038/s41467-020-15026-0; pmid: 32198457 " +
            "21. F. Silvestrini et al., Title here. Mol. Biochem. Parasitol. " +
            "33, 100-110 (1989).";
        expect(isReferenceParagraph(text)).toBe(true);
    });

    it("accepts a 2HWTUN94-style ref-37 paragraph (1 internal marker, DOI+PMID at start)", () => {
        const text =
            "doi: 10.12688/wellcomeopenres.11896.2; pmid: 28748223 " +
            "37. S. Kumar, S. H. I. Kappe, PfHMGB2 has a role in " +
            "Plasmodium falciparum sporozoite development.";
        expect(isReferenceParagraph(text)).toBe(true);
    });

    it("accepts a lowercase wrapped reference ending in journal metadata", () => {
        const text =
            "of assays involving DNA methylation and transcript polymorphisms. " +
            "Clin Chem 1998;44(1):61–7.";
        expect(isReferenceParagraph(text)).toBe(true);
    });

    it("does NOT accept a continuation candidate with only a generic URL", () => {
        // No DOI / PMID anywhere → continuation evidence threshold not met.
        const text =
            "discussed at length online; see https://example.com/page. " +
            "20. Smith J. (2023) Title One. Applied Sciences, 13(12), 7082.";
        expect(isReferenceParagraph(text)).toBe(false);
    });

    it("does NOT accept normal prose with one stray numbered token", () => {
        const text =
            "The analysis proceeds across multiple stages of model selection. " +
            "Step 12. Some additional considerations apply to the design.";
        expect(isReferenceParagraph(text)).toBe(false);
    });
});

describe("findReferenceBoundaries — continuation paragraphs", () => {
    it("finds boundaries at internal numbered markers in a 2HWTUN94 continuation", () => {
        const text =
            "quantification of sexual conversion rates in the malaria " +
            "parasite Plasmodium falciparum. Sci. Rep. 9, 14595 (2019). " +
            "doi: 10.1038/s41598-019-50768-y; pmid: 31601834 " +
            "20. G. A. Josling et al., Dissecting the role of PfAP2-G in " +
            "malaria gametocytogenesis. Nat. Commun. 11, 1503 (2020). " +
            "doi: 10.1038/s41467-020-15026-0; pmid: 32198457 " +
            "21. F. Silvestrini et al., Title here. Mol. Biochem. Parasitol. " +
            "33, 100-110 (1989). doi: 10.1234/abc; pmid: 12686607 " +
            "22. T. Spielmann, Membrane proteins. Mol. Biol. Cell 14, 1529–1544 (2003).";
        const boundaries = findReferenceBoundaries(text);
        expect(boundaries).toEqual([
            text.indexOf("20. G."),
            text.indexOf("21. F."),
            text.indexOf("22. T."),
        ]);
    });

    it("does not throw on a continuation candidate that lacks DOI/PMID evidence", () => {
        // Generic URL only → the continuation gate inside
        // `findReferenceBoundaries` does NOT fire (no DOI/PMID evidence)
        // so the helper falls through to the period-boundary regex. That
        // can still match — the period-boundary gate doesn't have its own
        // tail-evidence check — so the boundary count is non-deterministic
        // here. The actual end-to-end safety against a false-positive
        // re-split is enforced one layer up in
        // `mergeReferenceListSentences` (via `isReferenceParagraph`'s
        // gate and `mergedRangesValid`'s `allowContinuationFirst` check).
        // The lone guarantee at this level is that the function doesn't
        // crash on such input.
        const text =
            "discussed at length online; see https://example.com/page. " +
            "20. Smith J. (2023) Title One. Applied Sciences.";
        expect(() => findReferenceBoundaries(text)).not.toThrow();
    });
});

describe("mergeReferenceListSentences — multi-numbered + continuation", () => {
    it("collapses DPKD3QHI multi-numbered paragraph into 2 ranges", () => {
        const text =
            "[1] Giurleo J T and Talaga D S 2008 Global ﬁtting without a " +
            "global model J. Chem. Phys. 128 114114 " +
            "[2] Landl G, Langthaler T 1991 Distribution of event times in " +
            "time-resolved fluorescence Chem. Phys. 95 1–28";
        // Simulate sentencex's over-split.
        const input = rangesFromChunks(text, [
            "[1] Giurleo J T and Talaga D S 2008 Global ﬁtting without a global model J. Chem. Phys.",
            "128 114114 [2] Landl G, Langthaler T 1991 Distribution of event times in time-resolved fluorescence Chem. Phys.",
            "95 1–28",
        ]);
        const out = mergeReferenceListSentences(input, text);
        const sliced = slice(text, out);
        expect(out).toHaveLength(2);
        expect(sliced[0].startsWith("[1] Giurleo")).toBe(true);
        expect(sliced[0].endsWith("128 114114")).toBe(true);
        expect(sliced[1].startsWith("[2] Landl")).toBe(true);
        expect(sliced[1].endsWith("95 1–28")).toBe(true);
    });

    it("collapses 2HWTUN94 column-wrap continuation into 4 ranges (tail + 3 refs)", () => {
        const text =
            "quantification of sexual conversion rates in the malaria " +
            "parasite Plasmodium falciparum. Sci. Rep. 9, 14595 (2019). " +
            "doi: 10.1038/s41598-019-50768-y; pmid: 31601834 " +
            "20. G. A. Josling et al., Dissecting the role of PfAP2-G in " +
            "malaria gametocytogenesis. Nat. Commun. 11, 1503 (2020). " +
            "doi: 10.1038/s41467-020-15026-0; pmid: 32198457 " +
            "21. F. Silvestrini et al., Title here. Mol. Biochem. Parasitol. " +
            "33, 100-110 (1989). doi: 10.1234/abc; pmid: 12686607 " +
            "22. T. Spielmann, Membrane proteins. Mol. Biol. Cell 14, 1529–1544 (2003).";
        // Simulate sentencex's heavy over-split inside the paragraph.
        const input = rangesFromChunks(text, [
            "quantification of sexual conversion rates in the malaria parasite Plasmodium falciparum.",
            "Sci.",
            "Rep. 9, 14595 (2019).",
            "doi: 10.1038/s41598-019-50768-y; pmid: 31601834 20. G. A. Josling et al., Dissecting the role of PfAP2-G in malaria gametocytogenesis.",
            "Nat.",
            "Commun. 11, 1503 (2020).",
            "doi: 10.1038/s41467-020-15026-0; pmid: 32198457 21. F. Silvestrini et al., Title here.",
            "Mol. Biochem. Parasitol. 33, 100-110 (1989).",
            "doi: 10.1234/abc; pmid: 12686607 22. T. Spielmann, Membrane proteins.",
            "Mol. Biol. Cell 14, 1529–1544 (2003).",
        ]);
        const out = mergeReferenceListSentences(input, text);
        expect(out).toHaveLength(4);
        const sliced = slice(text, out);
        expect(sliced[0].startsWith("quantification")).toBe(true);
        expect(sliced[0].endsWith("pmid: 31601834")).toBe(true);
        expect(sliced[1].startsWith("20. G. A. Josling")).toBe(true);
        expect(sliced[2].startsWith("21. F. Silvestrini")).toBe(true);
        expect(sliced[3].startsWith("22. T. Spielmann")).toBe(true);
    });

    it("collapses 2HWTUN94 ref-37 paragraph into 2 ranges (tail + ref 37)", () => {
        const text =
            "doi: 10.12688/wellcomeopenres.11896.2; pmid: 28748223 " +
            "37. S. Kumar, S. H. I. Kappe, PfHMGB2 has a role in " +
            "Plasmodium falciparum sporozoite development. Mol. Biochem. " +
            "Parasitol. 33, 100-110 (2018). doi: 10.5678/xyz; pmid: 99999999";
        const input = rangesFromChunks(text, [
            "doi: 10.12688/wellcomeopenres.11896.2; pmid: 28748223 37. S. Kumar, S. H. I. Kappe, PfHMGB2 has a role in Plasmodium falciparum sporozoite development.",
            "Mol. Biochem. Parasitol. 33, 100-110 (2018).",
            "doi: 10.5678/xyz; pmid: 99999999",
        ]);
        const out = mergeReferenceListSentences(input, text);
        expect(out).toHaveLength(2);
        const sliced = slice(text, out);
        expect(sliced[0].startsWith("doi: 10.12688")).toBe(true);
        expect(sliced[0].endsWith("pmid: 28748223")).toBe(true);
        expect(sliced[1].startsWith("37. S. Kumar")).toBe(true);
    });

    it("leaves continuation candidate with only a generic URL unchanged", () => {
        // Belt-and-suspenders: classifier rejects, validator would also
        // reject, fallback returns the original ranges.
        const text =
            "discussed at length online; see https://example.com/page. " +
            "20. Smith J. (2023) Title One. Applied Sciences, 13(12), 7082.";
        const input = rangesFromChunks(text, [
            "discussed at length online; see https://example.com/page.",
            "20. Smith J. (2023) Title One.",
            "Applied Sciences, 13(12), 7082.",
        ]);
        const out = mergeReferenceListSentences(input, text);
        expect(out).toBe(input);
    });

    it("collapses a lowercase wrapped reference ending in journal metadata", () => {
        const text =
            "of assays involving DNA methylation and transcript polymorphisms. " +
            "Clin Chem 1998;44(1):61–7.";
        const input = rangesFromChunks(text, [
            "of assays involving DNA methylation and transcript polymorphisms.",
            "Clin Chem 1998;44(1):61–7.",
        ]);
        const out = mergeReferenceListSentences(input, text);
        expect(slice(text, out)).toEqual([text.trim()]);
    });
});

describe("mergedRangesValid with allowContinuationFirst", () => {
    const text =
        "doi: 10.12688/wellcomeopenres.11896.2; pmid: 28748223 " +
        "37. S. Kumar, S. H. I. Kappe, PfHMGB2 has a role.";

    it("default mode rejects a first range without reference-start", () => {
        const r1 = { start: 0, end: text.indexOf("37. S.") - 1 };
        const r2 = { start: text.indexOf("37. S."), end: text.length };
        expect(mergedRangesValid([r1, r2], text)).toBe(false);
    });

    it("with allowContinuationFirst=true accepts a first range carrying DOI+PMID", () => {
        const r1 = { start: 0, end: text.indexOf("37. S.") - 1 };
        const r2 = { start: text.indexOf("37. S."), end: text.length };
        expect(
            mergedRangesValid([r1, r2], text, { allowContinuationFirst: true }),
        ).toBe(true);
    });

    it("with allowContinuationFirst=true rejects a first range that lacks DOI/PMID", () => {
        const proseText =
            "discussed at length online; see https://example.com/page. " +
            "37. S. Kumar et al.";
        const r1 = { start: 0, end: proseText.indexOf("37. S.") - 1 };
        const r2 = { start: proseText.indexOf("37. S."), end: proseText.length };
        // Generic URL is not DOI/PMID evidence → first-range check fails.
        expect(
            mergedRangesValid([r1, r2], proseText, {
                allowContinuationFirst: true,
            }),
        ).toBe(false);
    });

    it("with allowContinuationFirst=true still rejects subsequent ranges without reference-start", () => {
        // Build a text where the second range mid-content doesn't start
        // with any A-pattern (no initials, no surname-comma, no numbered
        // marker). "has a role" is plain prose continuation.
        const t =
            "doi: 10.12688/wellcomeopenres.11896.2; pmid: 28748223 " +
            "has a role in Plasmodium falciparum sporozoite development.";
        const r1 = { start: 0, end: t.indexOf("has a role") - 1 };
        const r2 = { start: t.indexOf("has a role"), end: t.length };
        expect(
            mergedRangesValid([r1, r2], t, { allowContinuationFirst: true }),
        ).toBe(false);
    });
});

describe("mergeDecimalNumberSplits", () => {
    it("merges a single decimal split", () => {
        // sentencex sees "1413. 74 kt" and emits two ranges either side of
        // the period.
        const text = "天然源VOCs 的排放量为 1413. 74 kt，主要来源是植物。";
        const ranges = rangesFromChunks(text, [
            "天然源VOCs 的排放量为 1413.",
            "74 kt，主要来源是植物。",
        ]);
        const merged = mergeDecimalNumberSplits(ranges, text);
        expect(slice(text, merged)).toEqual([
            "天然源VOCs 的排放量为 1413. 74 kt，主要来源是植物。",
        ]);
    });

    it("merges multiple decimals in one paragraph", () => {
        const text = "占比29. 4%、 30. 2%。 人为源VOCs 总排放量为923. 6 kt。";
        const ranges = rangesFromChunks(text, [
            "占比29.",
            "4%、 30.",
            "2%。",
            "人为源VOCs 总排放量为923.",
            "6 kt。",
        ]);
        const merged = mergeDecimalNumberSplits(ranges, text);
        expect(slice(text, merged)).toEqual([
            "占比29. 4%、 30. 2%。",
            "人为源VOCs 总排放量为923. 6 kt。",
        ]);
    });

    it("leaves a non-numeric boundary alone", () => {
        // Right side starts with a Chinese character, not a digit → no merge.
        const text = "末端处理是目前主要方法。 国内外不同的VOCs 处理技术。";
        const ranges = rangesFromChunks(text, [
            "末端处理是目前主要方法。",
            "国内外不同的VOCs 处理技术。",
        ]);
        const merged = mergeDecimalNumberSplits(ranges, text);
        expect(slice(text, merged)).toEqual([
            "末端处理是目前主要方法。",
            "国内外不同的VOCs 处理技术。",
        ]);
    });

    it("leaves an ordered-list marker alone (digit. + capital letter)", () => {
        // "1. Apples" — left ends in digit-period but right starts with
        // a letter, not a digit, so no merge.
        const text = "Items are: 1. Apples 2. Pears.";
        const ranges = rangesFromChunks(text, [
            "Items are: 1.",
            "Apples 2.",
            "Pears.",
        ]);
        const merged = mergeDecimalNumberSplits(ranges, text);
        expect(slice(text, merged)).toEqual([
            "Items are: 1.",
            "Apples 2.",
            "Pears.",
        ]);
    });

    it("returns input unchanged when only one range", () => {
        const text = "single sentence.";
        const ranges = rangesFromChunks(text, ["single sentence."]);
        const merged = mergeDecimalNumberSplits(ranges, text);
        expect(slice(text, merged)).toEqual(["single sentence."]);
    });

    it("merges across more than two ranges of digit-period boundaries", () => {
        // 1.2.3 split into three ranges → one merged range.
        const text = "version 1. 2. 3 released.";
        const ranges = rangesFromChunks(text, [
            "version 1.",
            "2.",
            "3 released.",
        ]);
        const merged = mergeDecimalNumberSplits(ranges, text);
        expect(slice(text, merged)).toEqual(["version 1. 2. 3 released."]);
    });

    // Documented limitation: a sentence that legitimately ends with a
    // digit-period followed by a sentence that starts with a digit
    // ("…cited as 1996. 2 also relevant…") will be merged. Rare in
    // practice; the merge is preferable to the over-split.
    it("documents the false-positive merge for digit-ending sentence followed by digit-starting sentence", () => {
        const text = "cited as 1996. 2 also relevant.";
        const ranges = rangesFromChunks(text, [
            "cited as 1996.",
            "2 also relevant.",
        ]);
        const merged = mergeDecimalNumberSplits(ranges, text);
        expect(slice(text, merged)).toEqual(["cited as 1996. 2 also relevant."]);
    });
});

describe("mergeOrphanClosers", () => {
    it("merges a lone ']' onto a period-terminated previous range", () => {
        const text =
            "effect of .3 corresponds to a 35% increase in the probability of being stopped.]";
        const ranges = rangesFromChunks(text, [
            "effect of .3 corresponds to a 35% increase in the probability of being stopped.",
            "]",
        ]);
        const merged = mergeOrphanClosers(ranges, text);
        expect(slice(text, merged)).toEqual([
            "effect of .3 corresponds to a 35% increase in the probability of being stopped.]",
        ]);
    });

    it("merges a lone ')' onto a question-mark-terminated previous range", () => {
        const text = "Was the experiment reproducible?)";
        const ranges = rangesFromChunks(text, [
            "Was the experiment reproducible?",
            ")",
        ]);
        const merged = mergeOrphanClosers(ranges, text);
        expect(slice(text, merged)).toEqual([
            "Was the experiment reproducible?)",
        ]);
    });

    it("merges a multi-closer tail '])' onto a period-terminated previous range", () => {
        const text = "the model converges quickly.])";
        const ranges = rangesFromChunks(text, [
            "the model converges quickly.",
            "])",
        ]);
        const merged = mergeOrphanClosers(ranges, text);
        expect(slice(text, merged)).toEqual([
            "the model converges quickly.])",
        ]);
    });

    it("merges a CJK closer '」' onto a CJK terminator '。' previous range", () => {
        const text = "彼は驚いて見た。」";
        const ranges = rangesFromChunks(text, [
            "彼は驚いて見た。",
            "」",
        ]);
        const merged = mergeOrphanClosers(ranges, text);
        expect(slice(text, merged)).toEqual(["彼は驚いて見た。」"]);
    });

    it("merges punctuation-only fragments even when the previous range is not sentence-final", () => {
        const text = "an unfinished phrase ]";
        const ranges = rangesFromChunks(text, [
            "an unfinished phrase",
            "]",
        ]);
        const merged = mergeOrphanClosers(ranges, text);
        expect(slice(text, merged)).toEqual(["an unfinished phrase ]"]);
    });

    it("merges a citation tail split into closing punctuation", () => {
        const text = "prior studies (see for example Ref. [9]).";
        const ranges = rangesFromChunks(text, [
            "prior studies (see for example Ref. [9]",
            ").",
        ]);
        const merged = mergeOrphanClosers(ranges, text);
        expect(slice(text, merged)).toEqual([
            "prior studies (see for example Ref. [9]).",
        ]);
    });

    it("collapses spaced ellipsis punctuation fragments onto the previous range", () => {
        const text = "a clear risk . . . it continues";
        const ranges = rangesFromChunks(text, [
            "a clear risk .",
            ".",
            ".",
            "it continues",
        ]);
        const merged = mergeOrphanClosers(ranges, text);
        expect(slice(text, merged)).toEqual([
            "a clear risk . . .",
            "it continues",
        ]);
    });

    it("does NOT merge a closer-only first range (no previous to absorb into)", () => {
        const text = "] orphan at start.";
        const ranges = rangesFromChunks(text, [
            "]",
            "orphan at start.",
        ]);
        const merged = mergeOrphanClosers(ranges, text);
        expect(slice(text, merged)).toEqual([
            "]",
            "orphan at start.",
        ]);
    });

    it("does NOT merge when the second range carries text beyond the closer", () => {
        const text = "First sentence. ] then more text follows here.";
        const ranges = rangesFromChunks(text, [
            "First sentence.",
            "] then more text follows here.",
        ]);
        const merged = mergeOrphanClosers(ranges, text);
        expect(slice(text, merged)).toEqual([
            "First sentence.",
            "] then more text follows here.",
        ]);
    });

    it("is a no-op when no closer-only ranges are present", () => {
        const text = "First sentence. Second sentence.";
        const ranges = rangesFromChunks(text, [
            "First sentence.",
            "Second sentence.",
        ]);
        const merged = mergeOrphanClosers(ranges, text);
        expect(slice(text, merged)).toEqual([
            "First sentence.",
            "Second sentence.",
        ]);
    });

    it("integrates through applyPostProcessing for the production over-split shape", () => {
        const text =
            "effect of .3 corresponds to a multiplicative effect of exp(.3) = 1.35, or a 35% increase in the probability of being stopped.]";
        const ranges = rangesFromChunks(text, [
            "effect of .3 corresponds to a multiplicative effect of exp(.3) = 1.35, or a 35% increase in the probability of being stopped.",
            "]",
        ]);
        const out = applyPostProcessing(ranges, text);
        expect(slice(text, out)).toEqual([
            "effect of .3 corresponds to a multiplicative effect of exp(.3) = 1.35, or a 35% increase in the probability of being stopped.]",
        ]);
    });
});

describe("mergeLowercaseEllipsisContinuations", () => {
    it("merges a lowercase continuation after a spaced ellipsis", () => {
        const text = "a clear risk . . . it is not a simple issue";
        const ranges = rangesFromChunks(text, [
            "a clear risk . . .",
            "it is not a simple issue",
        ]);
        const merged = mergeLowercaseEllipsisContinuations(ranges, text);
        expect(slice(text, merged)).toEqual([
            "a clear risk . . . it is not a simple issue",
        ]);
    });

    it("keeps an uppercase continuation after a spaced ellipsis split", () => {
        const text = "support resources . . . The greater business issue follows.";
        const ranges = rangesFromChunks(text, [
            "support resources . . .",
            "The greater business issue follows.",
        ]);
        const merged = mergeLowercaseEllipsisContinuations(ranges, text);
        expect(slice(text, merged)).toEqual([
            "support resources . . .",
            "The greater business issue follows.",
        ]);
    });

    it("integrates punctuation collapse and lowercase ellipsis continuation", () => {
        const text = "a clear risk . . . it is not a simple issue";
        const ranges = rangesFromChunks(text, [
            "a clear risk .",
            ".",
            ".",
            "it is not a simple issue",
        ]);
        const out = applyPostProcessing(ranges, text);
        expect(slice(text, out)).toEqual([
            "a clear risk . . . it is not a simple issue",
        ]);
    });
});

describe("reference tail detection on long name lists", () => {
    // Overlapping alternatives inside a repeated group make this exponential.
    it("stays fast when the text never matches", () => {
        const names = `see ${"Alvarez-Castillo McDonald Fernandez Rodriguez ".repeat(12)}and others`;
        const started = performance.now();
        expect(hasReferenceTail(names)).toBe(false);
        expect(performance.now() - started).toBeLessThan(1000);
    });
});
