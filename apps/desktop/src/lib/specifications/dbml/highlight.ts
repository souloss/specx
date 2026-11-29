/**
 * DBML syntax highlighting for CodeMirror.
 *
 * A lightweight StreamLanguage tokenizer for the DBML dialect popularised by
 * dbdiagram.io: Project / Table / Enum / Ref / TableGroup blocks, column
 * annotations, SQL-ish types, notes, and three comment styles. The tokenizer
 * is intentionally flat — context-free word classes cover the dialect well
 * without a full grammar.
 */
import { StreamLanguage } from "@codemirror/language";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

const BLOCK_KEYWORDS = new Set(["project", "table", "enum", "ref", "tablegroup", "note", "indexes", "settings"]);

const ANNOTATION_KEYWORDS = new Set(["pk", "primary", "key", "increment", "not", "null", "unique", "default", "note", "ref", "name", "delete", "update", "insert", "cascade", "restrict", "set", "no", "action", "hidden", "as", "database_type"]);

const TYPE_NAMES = new Set(["int", "integer", "bigint", "smallint", "tinyint", "float", "double", "real", "decimal", "numeric", "char", "varchar", "text", "uuid", "bool", "boolean", "date", "datetime", "timestamp", "timestamptz", "time", "json", "jsonb", "blob", "bytea", "enum"]);

type Token = string | null;

function wordToken(word: string): Token {
  const lowered = word.toLowerCase();
  if (BLOCK_KEYWORDS.has(lowered)) return "keyword";
  if (ANNOTATION_KEYWORDS.has(lowered)) return "attributeName";
  if (TYPE_NAMES.has(lowered)) return "typeName";
  return null;
}

/** Splits a word char-by-char is never needed; here we only need its class. */
const dbmlStream = StreamLanguage.define({
  name: "dbml",
  startState: () => ({ inBlockComment: false }),
  token(stream, state: { inBlockComment: boolean }) {
    if (state.inBlockComment) {
      if (stream.skipTo("*/")) {
        stream.next();
        stream.next();
        state.inBlockComment = false;
      } else {
        stream.skipToEnd();
      }
      return "blockComment";
    }
    if (stream.eatSpace()) return null;
    if (stream.match("//")) {
      stream.skipToEnd();
      return "lineComment";
    }
    if (stream.match("/*")) {
      state.inBlockComment = true;
      return "blockComment";
    }
    const quote = stream.peek();
    if (quote === "'" || quote === "`") {
      stream.next();
      let escaped = false;
      while (!stream.eol()) {
        const next = stream.next();
        if (escaped) {
          escaped = false;
        } else if (next === "\\") {
          escaped = true;
        } else if (next === quote) {
          break;
        }
      }
      return "string";
    }
    if (stream.peek() === '"') {
      stream.next();
      let escaped = false;
      while (!stream.eol()) {
        const next = stream.next();
        if (escaped) {
          escaped = false;
        } else if (next === "\\") {
          escaped = true;
        } else if (next === '"') {
          break;
        }
      }
      return "variableName.special";
    }
    if (stream.match(/[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/)) return "number";
    if (stream.match(/<>|>=|<=|[-<>.|]/)) return "operator";
    if (stream.eat("{") || stream.eat("}")) return "brace";
    if (stream.eat("[") || stream.eat("]")) return "squareBracket";
    if (stream.eat("(") || stream.eat(")")) return "paren";
    if (stream.match(/[\w\u00c0-\uffff]+/)) {
      return wordToken(stream.current());
    }
    stream.next();
    return null;
  },
  languageData: { commentTokens: { line: "//", block: { open: "/*", close: "*/" } } },
});

const dbmlHighlightStyle = HighlightStyle.define([
  { tag: t.keyword, class: "dbml-code-keyword" },
  { tag: [t.attributeName], class: "dbml-code-annotation" },
  { tag: t.typeName, class: "dbml-code-type" },
  { tag: t.string, class: "dbml-code-string" },
  { tag: t.number, class: "dbml-code-number" },
  { tag: [t.lineComment, t.blockComment], class: "dbml-code-comment" },
  { tag: [t.brace, t.squareBracket, t.paren], class: "dbml-code-bracket" },
  { tag: t.operator, class: "dbml-code-operator" },
  { tag: t.special(t.variableName), class: "dbml-code-quoted" },
]);

/** DBML language support with the app's token-palette highlight style. */
export function dbml() {
  return [dbmlStream, syntaxHighlighting(dbmlHighlightStyle)];
}

export { dbmlStream, dbmlHighlightStyle };
