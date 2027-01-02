/** What the words of a heading say about it, in a few languages. */

import { pattern } from "./python";

export const TEXT = {
    /** The heading of a contents page. */
    contents: pattern("^\\W*(?:table of )?contents\\W*$|^目\\s*录$|^inhalt|^índice$|^sommaire$", "i"),
    /** Front and end matter: a preface, references, an index. */
    matter: pattern(
        "^\\W*(?:\\d+\\W+)?(?:preface|foreword|introduction|conclusions?|references|bibliography|index" +
            "|appendix|appendices|annex|acknowledge?ments?|contents|table of contents|abstract|summary" +
            "|executive summary|notes|glossary|list of .*|funding|vorwort|literatur.*|anhang|einleitung" +
            "|参考文献|摘\\s*要|目\\s*录|致\\s*谢|附\\s*录)\\b",
        "i",
    ),
    /** A figure or table caption. */
    caption: pattern(
        "^\\W*(?:(?:extended data|suppl(?:ement(?:ary|al))?)\\b\\.?\\s*)?" +
            "(?:fig(?:ure|ura)?|table(?:au)?|tab|tabla|tabela|tabelle|abb(?:ildung)?)\\b\\.?\\s*" +
            "(?:[A-Z]{1,2}[.\\-]?)?\\d" +
            "|^\\W*[图圖表]\\s*(?:[A-Z][.\\-]?)?\\d",
        "i",
    ),
    /** Dot leaders of a contents row. */
    leaders: pattern("(?:[.·•]\\s?){5,}|…{2,}|(?:…\\s?){3,}"),
    /** The label of an example, theorem, exercise. */
    label: pattern(
        "^\\W*(?:sample |worked |practice )?(?:examples?|problems?|exercises?|theorem|lemma|definition" +
            "|proposition|corollary|remark|proof|solution|question|answer|box|step|case|scheme|algorithm" +
            "|activity|assumption|hypothesis|panel|plate|map|beispiel|(?:übungs)?aufgabe|satz|frage|lösung" +
            "|ejemplo|ejercicio|exemple|exercice|例|练习|定理|定义|问题)\\b[\\s.:]*(?:\\d|[A-Z]?[.:]|$)",
        "i",
    ),
    /** Words of a title page or a masthead. */
    publication: pattern(
        "\\b(?:key\\s?words?|article info|articleinfo|university|universit[àäé]t?|press|verlag|series|" +
            "journal|publisher|publishing|isbn|issn|doi|https?|www|department|institute|faculty|edited by" +
            "|editors?|herausgegeben|translated by|copyright|rights reserved|downloaded|digitized" +
            "|accepted|received|published|volume|vol|issue|edition|working paper|discussion paper" +
            "|corresponding author|e-?mail|contact|citation|cite this|logo|by)\\b|@|©" +
            "|关键词|关键字|作者",
        "i",
    ),
    /** A cross-reference in an index. */
    seeAlso: pattern("(?:\\.|→|,)\\s*(?:see|see also|siehe|s\\.|vgl\\.|voir|véase)\\s+\\S|→", "i"),
    continued: pattern("\\b(?:continued|cont['’.]?d?|fortsetzung|suite)\\b", "i"),
    initials: pattern("(?:^|\\s)[A-ZÀ-Þ]\\.(?:\\s?-?[A-ZÀ-Þ]\\.)*(?:\\s|$)"),
    year: pattern("\\b(?:1[5-9]|20)\\d\\d\\b"),
    trailingNumber: pattern("\\s\\d{1,4}$"),
} as const;

/** The text is a caption or a contents row, not a heading. */
export const isCaptionOrLeaders = (text: string): boolean => TEXT.caption.test(text) || TEXT.leaders.test(text);

export const SMALL_WORDS: ReadonlySet<string> = new Set(
    ("the of and in on for to a an with from by as at is are how what why when der die das und im " +
        "des den von zur zum für mit auf ein eine de la le les el los las y en du del un una e di da " +
        "do dos das o per il").split(" "),
);
/** Small words inside names ("van de Berg"). */
export const PARTICLES: ReadonlySet<string> = new Set("von van de der den di da del la le du dos al el bin ibn ter".split(" "));
/** What stands between the names of several people. */
export const BETWEEN_NAMES = pattern("\\s+(?:and|und|et|y|e|og|och|with|&)\\s+|\\s*[,;，、]\\s*", "i");
/** Normalized texts of a keywords heading. */
export const KEYWORDS: ReadonlySet<string> = new Set(["keywords", "keyword", "keywordsandphrases", "关键词", "关键字"]);

/** Digits beyond the decimal ones: superscripts, circled numbers (`str.isdigit`). */
export const ANY_DIGIT =
    /[\p{Nd}\u00b2\u00b3\u00b9\u1369-\u1371\u19da\u2070\u2074-\u2079\u2080-\u2089\u2460-\u2468\u2474-\u247c\u2488-\u2490\u24ea\u24f5-\u24fd\u24ff\u2776-\u277e\u2780-\u2788\u278a-\u2792\u{10a40}-\u{10a43}\u{10e60}-\u{10e68}\u{11052}-\u{1105a}\u{1f100}-\u{1f10a}]/gu;
