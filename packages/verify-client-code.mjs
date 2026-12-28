import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Match wire names, client ids, imports, SDK references and type names. Plain
// prose about words and CSS wordBreak are unrelated to a document client.
const clientCode = /\b(?:Word\b|WORD_|Office\b|OOXML\b|word-addin|office-js)|Word[A-Z]|\bword(?!Break\b)[A-Z]|(?:\b|_)word_|["'`]word["'`]/;

// Exact source lines only. These describe a file kind, a text matching score
// and a cursor movement unit, respectively.
const allowed = new Map([
  ["extract/document/shared/contentKinds.ts", "| 'word'"],
  ["protocol/agentProtocol.ts", "| 'word_overlap'"],
  ["composer/LexicalEditorInput.tsx", "else if ((isMac && e.altKey) || (!isMac && e.ctrlKey)) modifySkippingPills(fwd ? 'right' : 'left', 'word');"],
]);

export function clientCodeErrors(srcDir) {
  const errors = [];
  for (const file of readdirSync(srcDir, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const absolute = path.join(file.parentPath, file.name);
    const relative = path.relative(srcDir, absolute).split(path.sep).join("/");
    if (clientCode.test(relative) || /(?:^|\/)word[.-]/i.test(relative)) {
      errors.push(`${relative} is a client-specific filename. Keep it in the client.`);
    }
    const lines = readFileSync(absolute, "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      if (clientCode.test(line) && allowed.get(relative) !== line.trim()) {
        errors.push(`${relative}:${index + 1} contains client-specific code. Keep it in the client.`);
      }
    });
  }
  return errors;
}
