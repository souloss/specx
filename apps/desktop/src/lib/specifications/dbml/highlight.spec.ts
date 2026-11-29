import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree, highlightingFor, syntaxTree } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { dbml, dbmlStream } from "./highlight";

/** Collects (text, tokenName) pairs from the parsed tree. */
function tokensOf(document: string): Array<{ text: string; name: string }> {
  const state = EditorState.create({ doc: document, extensions: [dbml()] });
  const tree = ensureSyntaxTree(state, state.doc.length, 1_000_000) ?? syntaxTree(state);
  const tokens: Array<{ text: string; name: string }> = [];
  tree.iterate({
    from: 0,
    to: state.doc.length,
    enter: (node) => {
      if (node.name === "Document") return;
      const text = state.sliceDoc(node.from, node.to).trim();
      if (text) tokens.push({ text, name: node.name });
      return false;
    },
  });
  return tokens;
}

function namesFor(document: string, word: string): string[] {
  return tokensOf(document)
    .filter((token) => token.text === word)
    .map((token) => token.name);
}

const SAMPLE = `Project billing {
  database_type: 'PostgreSQL' // line comment
  Note: 'multi word note'
}

Table users as U {
  id integer [pk, increment]
  email varchar(255) [not null, unique]
  role user_role [default: 'member']
  created_at timestamp
  "quoted name" varchar(64)
  indexes {
    (email) [name: 'idx_email', unique]
  }
}

Enum user_role {
  member
  admin
}

Ref: users.role > user_role.member [delete: cascade]
/* block comment */
`;

describe("dbml highlight", () => {
  it("tokenizes block keywords", () => {
    for (const keyword of ["Project", "Table", "Enum", "Ref"]) {
      expect(namesFor(SAMPLE, keyword)).toContain("keyword");
    }
  });

  it("tokenizes strings, numbers, and comments", () => {
    expect(namesFor(SAMPLE, "'PostgreSQL'")).toContain("string");
    expect(namesFor(SAMPLE, "'member'")).toContain("string");
    expect(namesFor(SAMPLE, "255")).toContain("number");
    expect(namesFor(SAMPLE, "// line comment")).toContain("lineComment");
    expect(namesFor(SAMPLE, "/* block comment */")).toContain("blockComment");
  });

  it("tokenizes column types and annotations", () => {
    expect(namesFor(SAMPLE, "integer")).toContain("typeName");
    expect(namesFor(SAMPLE, "varchar")).toContain("typeName");
    expect(namesFor(SAMPLE, "timestamp")).toContain("typeName");
    expect(namesFor(SAMPLE, "pk")).toContain("attributeName");
    expect(namesFor(SAMPLE, "increment")).toContain("attributeName");
    expect(namesFor(SAMPLE, "unique")).toContain("attributeName");
    expect(namesFor(SAMPLE, "cascade")).toContain("attributeName");
  });

  it("leaves plain identifiers untokenized", () => {
    expect(namesFor(SAMPLE, "billing")).toEqual([]);
    expect(namesFor(SAMPLE, "users")).toEqual([]);
    expect(namesFor(SAMPLE, "member")).toEqual([]);
  });

  it("handles unterminated strings without throwing", () => {
    expect(() => tokensOf("Table t {\n  a varchar 'oops\n}")).not.toThrow();
  });

  it("keeps escaped quotes inside double-quoted names", () => {
    // The parser treats `\\\"` as an escaped quote; the tokenizer must agree
    // instead of ending the token at the escape.
    const tokens = tokensOf('Table "a\\"b" {\n  id int\n}');
    const quoted = tokens.find((token) => token.name === "variableName.special");
    expect(quoted?.text).toBe('"a\\"b"');
    // The remainder still tokenizes normally afterwards.
    expect(tokens.some((token) => token.text === "Table" && token.name === "keyword")).toBe(true);
  });

  it("exposes a stream parser named dbml", () => {
    expect(dbmlStream).toBeTruthy();
    expect(dbmlStream.name).toBe("dbml");
  });

  it("maps tags to the app syntax palette classes", () => {
    const state = EditorState.create({ doc: SAMPLE, extensions: [dbml()] });
    expect(highlightingFor(state, [t.keyword])).toContain("dbml-code-keyword");
    expect(highlightingFor(state, [t.attributeName])).toContain("dbml-code-annotation");
    expect(highlightingFor(state, [t.typeName])).toContain("dbml-code-type");
    expect(highlightingFor(state, [t.string])).toContain("dbml-code-string");
    expect(highlightingFor(state, [t.number])).toContain("dbml-code-number");
    expect(highlightingFor(state, [t.lineComment])).toContain("dbml-code-comment");
    expect(highlightingFor(state, [t.blockComment])).toContain("dbml-code-comment");
    expect(highlightingFor(state, [t.special(t.variableName)])).toContain("dbml-code-quoted");
  });
});
