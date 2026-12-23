// Splits a TIR dump into highlightable tokens. The dump is the compiler's own
// text: `%1:type = opcode operands`, block labels, and quoted string constants,
// which can span lines and contain anything.

export type TirTokenKind = "keyword" | "type" | "string" | "number" | "block" | "slot" | "value";

/** Token text with its kind, or null for text between tokens. Joined, the texts are the dump. */
export type TirToken = [TirTokenKind | null, string];

const TOKEN = new RegExp(
  [
    String.raw`(?<string>"(?:[^"\\]|\\[^])*"?)`,
    String.raw`(?<value>%\d+)`,
    String.raw`(?<block>(?<![\w.])b\d+(?![\w.]))`,
    String.raw`(?<slot>(?<![\w.])[hr]\d+(?![\w.]))`,
    // An opcode starts a line or follows `=`; an invoke names a second one.
    String.raw`(?<keyword>(?<=^  |^  invoke |= )[a-z][\w.]*|^func\b|(?<= )entry(?= b\d)|(?<= )(?:normal|error|abandon)(?= [(b]))`,
    String.raw`(?<number>(?<![\w.%])-?(?:0x[\da-f.]+p[+-]?\d+|\d+)(?![\w.]))`,
  ].join("|"),
  "gm",
);

export function tirTokens(dump: string): TirToken[] {
  const tokens: TirToken[] = [];
  const push = (kind: TirTokenKind | null, from: number, to: number) => {
    if (to > from) tokens.push([kind, dump.slice(from, to)]);
  };
  let end = 0;
  TOKEN.lastIndex = 0;
  for (let match = TOKEN.exec(dump); match; match = TOKEN.exec(dump)) {
    push(null, end, match.index);
    end = TOKEN.lastIndex;
    const kind = Object.entries(match.groups!).find(([, text]) => text !== undefined)![0] as TirTokenKind;
    push(kind, match.index, end);
    if (kind === "value" && dump[end] === ":") {
      const typeEnd = scanType(dump, end + 1);
      push(null, end, end + 1);
      push("type", end + 1, typeEnd);
      TOKEN.lastIndex = end = typeEnd;
    }
  }
  push(null, end, dump.length);
  return tokens;
}

/** A type runs to the `,`, `)`, ` = ` or line end that is not inside its own brackets. */
function scanType(dump: string, from: number): number {
  let depth = 0;
  for (let i = from; i < dump.length; i++) {
    const char = dump[i];
    if (char === "\n" || (depth === 0 && (char === "," || char === ")" || dump.startsWith(" = ", i)))) return i;
    if (char === "(" || char === "{" || char === "[") depth++;
    else if (char === ")" || char === "}" || char === "]") depth--;
  }
  return dump.length;
}
