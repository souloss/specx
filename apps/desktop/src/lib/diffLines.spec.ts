import { describe, expect, it } from "vitest";
import { computeLineDiff } from "./diffLines";

describe("computeLineDiff", () => {
  it("marks identical documents as fully equal", () => {
    const result = computeLineDiff("# Title\nBody", "# Title\nBody");
    expect(result.stats).toEqual({ added: 0, removed: 0 });
    expect(result.rows).toHaveLength(2);
    expect(result.rows.every((row) => row.type === "equal")).toBe(true);
  });

  it("pairs a modified line and reports the counts", () => {
    const result = computeLineDiff("# Title\nold body\nfooter", "# Title\nnew body\nfooter");
    expect(result.stats).toEqual({ added: 1, removed: 1 });
    const modified = result.rows.find((row) => row.type === "modify");
    expect(modified?.left?.text).toBe("old body");
    expect(modified?.right?.text).toBe("new body");
    // Line numbers survive the pairing.
    expect(modified?.left?.number).toBe(2);
    expect(modified?.right?.number).toBe(2);
  });

  it("reports pure insertions and deletions with correct numbering", () => {
    const insertion = computeLineDiff("a\nb", "a\ninserted\nb");
    expect(insertion.stats).toEqual({ added: 1, removed: 0 });
    expect(insertion.rows[1]).toMatchObject({ type: "add", right: { number: 2, text: "inserted" } });

    const deletion = computeLineDiff("a\ndropped\nb", "a\nb");
    expect(deletion.stats).toEqual({ added: 0, removed: 1 });
    expect(deletion.rows[1]).toMatchObject({ type: "remove", left: { number: 2, text: "dropped" } });
  });

  it("keeps suffix line numbers aligned after a middle change", () => {
    const result = computeLineDiff("keep-a\nold\nkeep-b", "keep-a\nnew\nkeep-b");
    const last = result.rows.at(-1);
    expect(last).toMatchObject({ type: "equal", left: { number: 3, text: "keep-b" }, right: { number: 3, text: "keep-b" } });
  });

  it("falls back to a whole-block diff for very large middles without hanging", () => {
    const oldText = Array.from({ length: 5000 }, (_, index) => `old-${index}`).join("\n");
    const newText = Array.from({ length: 5000 }, (_, index) => `new-${index}`).join("\n");
    const result = computeLineDiff(oldText, newText);
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.stats.added).toBe(5000);
    expect(result.stats.removed).toBe(5000);
  });

  it("handles empty sides", () => {
    const fromEmpty = computeLineDiff("", "a\nb");
    expect(fromEmpty.stats).toEqual({ added: 2, removed: 0 });
    const toEmpty = computeLineDiff("a\nb", "");
    expect(toEmpty.stats).toEqual({ added: 0, removed: 2 });
  });
});
