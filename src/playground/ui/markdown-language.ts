// Lightweight zero-dependency Markdown tokenizer for CodeMirror 6.
// Maps headings, fenced code blocks, inline code, links, emphasis, lists,
// tables, and blockquotes onto standard @lezer/highlight tags styled by
// cassiniHighlighting in ./highlight.ts.
import { StreamLanguage, type StreamParser, type StringStream } from "@codemirror/language";

/** Whether `path` is a Markdown document edited with prose wrapping and Markdown highlighting. */
export function isMarkdownPath(path: string): boolean {
  return /\.(?:md|markdown)$/i.test(path);
}

interface MarkdownState {
  /** Active fenced code block delimiter character and opening run length. */
  fence: { char: string; len: number } | null;
  /** Whether the remainder of the current line is part of an ATX heading. */
  heading: boolean;
  /** Whether the current line is inside a blockquote (`>`). */
  quote: boolean;
  /** True immediately after a `[label]` token whose `(url)` target follows. */
  afterLink: boolean;
}

const HEADING = /^ {0,3}#{1,6}(?=\s|$)/;
const RULE = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const TABLE_SEP = /^ {0,3}\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;
const BLOCKQUOTE = /^ {0,3}(?:>\s*)+/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])(?:\s+\[[ xX]\])?(?=\s)/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const ESCAPE = /^\\[\\`*_{}[\]()#+\-.!|>~]/;
const LINK_LABEL = /^!?\[(?:[^\]\\]|\\.)+\](?=\([^)]*\))/;
const AUTOLINK = /^<https?:\/\/[^>\s]+>/;
const BOLD_ITALIC = /^\*\*\*(?=\S)(?:[^*\\]|\\.|\*(?!\*\*))+?\*\*\*/;
const BOLD_STAR = /^\*\*(?=\S)(?:[^*\\]|\\.|\*(?!\*))+?\*\*/;
const BOLD_UNDER = /^__(?=\S)(?:[^_\\]|\\.|_(?!_))+?__(?![A-Za-z0-9])/;
const ITALIC_STAR = /^\*(?=\S)(?:[^*\\]|\\.)+?\*/;
const ITALIC_UNDER = /^_(?=\S)(?:[^_\\]|\\.)+?_(?![A-Za-z0-9])/;
const WORD_CHAR = /[A-Za-z0-9]/;

function matchRegExp(stream: StringStream, pattern: RegExp): RegExpMatchArray | null {
  const match = stream.match(pattern);
  return typeof match === "object" ? match : null;
}

function consumeInlineCode(stream: StringStream, fallback: string): string {
  const open = matchRegExp(stream, /^`+/);
  if (!open) {
    stream.next();
    return fallback;
  }
  const delim = open[0];
  const rest = stream.string.slice(stream.pos);
  let searchFrom = 0;
  while (searchFrom < rest.length) {
    const idx = rest.indexOf(delim, searchFrom);
    if (idx === -1) break;
    const beforeOk = idx === 0 || rest[idx - 1] !== "`";
    const afterPos = idx + delim.length;
    const afterOk = afterPos >= rest.length || rest[afterPos] !== "`";
    if (beforeOk && afterOk) {
      stream.pos += afterPos;
      return "monospace";
    }
    searchFrom = idx + 1;
  }
  return fallback;
}

function tokenizeInline(stream: StringStream, state: MarkdownState): string | null {
  const plain = state.quote ? "quote" : null;

  if (state.afterLink) {
    state.afterLink = false;
    if (stream.match(/^\([^)]*\)/)) return "url";
  }

  if (state.heading) {
    if (stream.peek() === "`") return consumeInlineCode(stream, "heading");
    stream.match(/^[^`]+/);
    if (stream.pos === stream.start) stream.next();
    return "heading";
  }

  if (stream.match(ESCAPE)) return state.quote ? "quote" : "punctuation";
  if (stream.peek() === "`") return consumeInlineCode(stream, state.quote ? "quote" : "punctuation");

  if (stream.match(LINK_LABEL)) {
    state.afterLink = true;
    return "link";
  }
  if (stream.match(AUTOLINK)) return "url";

  if (stream.match(BOLD_ITALIC)) return "strong emphasis";
  if (stream.match(BOLD_STAR)) return "strong";
  if (stream.match(ITALIC_STAR)) return "emphasis";

  const wordBoundaryBefore = stream.pos === 0 || !WORD_CHAR.test(stream.string[stream.pos - 1]);
  if (wordBoundaryBefore) {
    if (stream.match(BOLD_UNDER)) return "strong";
    if (stream.match(ITALIC_UNDER)) return "emphasis";
  }

  if (stream.eat("|")) return "contentSeparator";

  if (!stream.match(/^[^*_`[!<\\|]+/)) stream.next();
  return plain;
}

const markdownParser: StreamParser<MarkdownState> = {
  name: "markdown",
  startState: () => ({ fence: null, heading: false, quote: false, afterLink: false }),
  copyState: (state) => ({ ...state, fence: state.fence && { ...state.fence } }),

  token(stream, state) {
    if (stream.sol()) {
      state.heading = false;
      state.quote = false;
      state.afterLink = false;

      if (state.fence) {
        const close = matchRegExp(stream, FENCE_CLOSE);
        if (close && close[1][0] === state.fence.char && close[1].length >= state.fence.len) {
          state.fence = null;
          return "meta";
        }
        stream.skipToEnd();
        return "monospace";
      }

      const open = matchRegExp(stream, FENCE_OPEN);
      if (open) {
        const marker = open[1];
        const info = open[2];
        // CommonMark forbids backticks in the info string of a backtick fence,
        // so inline triple-backtick spans at column 0 are not mistaken for fences.
        if (marker[0] !== "`" || !info.includes("`")) {
          state.fence = { char: marker[0], len: marker.length };
          return "meta";
        }
        // Backtrack to re-parse the line as inline content.
        stream.pos = stream.start;
      }

      if (stream.match(RULE) || stream.match(TABLE_SEP)) return "contentSeparator";
      if (stream.match(HEADING)) {
        state.heading = true;
        return "heading";
      }
      if (stream.match(BLOCKQUOTE)) {
        state.quote = true;
        return "quote";
      }
      if (stream.match(LIST_ITEM)) return "list";
    }

    return tokenizeInline(stream, state);
  },

  languageData: {
    commentTokens: { block: { open: "<!--", close: "-->" } },
  },
};

export const markdownLanguage = StreamLanguage.define(markdownParser);
