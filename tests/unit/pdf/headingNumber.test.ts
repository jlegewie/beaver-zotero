import { describe, expect, it } from "vitest";

import { parseHeadingNumber } from "../../../src/beaver-extract/features/headingNumber";

/** "kind path" of a reading, with its word and parentheses. */
const read = (text: string) => {
    const number = parseHeadingNumber(text);
    return number && `${number.word ? `${number.word} ` : ""}${number.kind} ${number.path.join(".")}${number.parenthesized ? " ()" : ""}`;
};

describe("parseHeadingNumber", () => {
    it.each([
        ["2 Methods", "decimal 2"],
        ["2. Methods", "decimal 2"],
        ["2.3.1 Results", "decimal 2.3.1"],
        ["2. 2 Data", "decimal 2.2"],
        ["12.4", "decimal 12.4"],
        ["4.3.2.1.2.1.1. Details", "decimal 4.3.2.1.2.1.1"],
        ["1Introduction", "decimal 1"],
        ["IV. DISCUSSION", "roman 4"],
        ["II Results", "roman 2"],
        ["I. Overview", "roman 1"],
        ["B. Data", "letter 2"],
        ["C. Data", "letter 3"],
        ["A.1 Proofs", "letter 1.1"],
        ["B2 Proofs", "letter 2.2"],
        ["(a) Setting", "letter 1 ()"],
        ["(iii) Setting", "roman 3 ()"],
        ["2) Setting", "decimal 2 ()"],
        ["Chapter 3: The House", "chapter decimal 3"],
        ["CHAPTER XIV", "chapter roman 14"],
        ["Chapter Two", "chapter decimal 2"],
        ["Kapitel 2.1", "chapter decimal 2.1"],
        ["Partie II", "part roman 2"],
        ["Appendix B", "appendix letter 2"],
        ["Appendix A.2 Tables", "appendix letter 1.2"],
        ["§ 12 Definitions", "section decimal 12"],
        ["第三章 方法", "chapter chinese 3"],
        ["第 12 节", "section decimal 12"],
        ["제2장 이론", "chapter decimal 2"],
        ["二十一、结论", "chinese 21"],
        ["（一）背景", "chinese 1 ()"],
        ["2. 2 膜分离法", "decimal 2.2"],
        ["１．１方法", "decimal 1.1"],
    ])("reads %s", (text, expected) => {
        expect(read(text)).toBe(expected);
    });

    it.each(["Introduction", "1990 Census", "100 years", "V O L U M E", "3D Imaging", "Parts of Speech", "Civil War", "Section on Methods", "A Study", "I am", "5% of cases", "2nd Wave", "一般", ""])(
        "finds no numbering in %j",
        (text) => {
            expect(parseHeadingNumber(text)).toBeNull();
        },
    );

    it("keeps the printed label", () => {
        expect(parseHeadingNumber("Chapter IV: Results")?.label).toBe("Chapter IV:");
        expect(parseHeadingNumber("3. Results")?.label).toBe("3.");
    });
});
