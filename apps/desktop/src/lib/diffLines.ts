/**
 * Line-level diff for document comparison (sync previews and Git diffs).
 *
 * The algorithm trims the common prefix/suffix, then runs an LCS over line
 * hashes. Documents whose remaining middle is very large fall back to a
 * whole-block replacement so the UI stays responsive even for pathological
 * inputs (the backend caps documents at 8 MB).
 */

export type DiffRowType = "equal" | "add" | "remove" | "modify";

export type DiffRow = {
  type: DiffRowType;
  left: { number: number | null; text: string } | null;
  right: { number: number | null; text: string } | null;
};

export type DiffStats = { added: number; removed: number };

export type LineDiff = { rows: DiffRow[]; stats: DiffStats };

/** Pairs of adjacent remove/add runs are rendered as "modified" blocks. */
const MAX_LCS_LINES = 4000;

function hashLines(text: string): string[] {
  // An empty document has no lines; splitting "" would yield a phantom blank.
  return text === "" ? [] : text.split("\n");
}

function buildRows(oldLines: string[], newLines: string[]): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  // Walk both sequences against the LCS matrix.
  const matches = lcsMatches(oldLines, newLines);
  for (const [matchOld, matchNew] of matches) {
    // Emit removals before the match.
    const removed: string[] = oldLines.slice(oldIndex, matchOld);
    const added: string[] = newLines.slice(newIndex, matchNew);
    const paired = Math.min(removed.length, added.length);
    for (let index = 0; index < paired; index += 1) {
      rows.push({
        type: "modify",
        left: { number: oldIndex + index + 1, text: removed[index] ?? "" },
        right: { number: newIndex + index + 1, text: added[index] ?? "" },
      });
    }
    for (let index = paired; index < removed.length; index += 1) {
      rows.push({ type: "remove", left: { number: oldIndex + index + 1, text: removed[index] ?? "" }, right: null });
    }
    for (let index = paired; index < added.length; index += 1) {
      rows.push({ type: "add", left: null, right: { number: newIndex + index + 1, text: added[index] ?? "" } });
    }
    if (matchOld < oldLines.length && matchNew < newLines.length) {
      rows.push({
        type: "equal",
        left: { number: matchOld + 1, text: oldLines[matchOld] ?? "" },
        right: { number: matchNew + 1, text: newLines[matchNew] ?? "" },
      });
    }
    oldIndex = matchOld + 1;
    newIndex = matchNew + 1;
  }
  const removed = oldLines.slice(oldIndex);
  const added = newLines.slice(newIndex);
  const paired = Math.min(removed.length, added.length);
  for (let index = 0; index < paired; index += 1) {
    rows.push({
      type: "modify",
      left: { number: oldIndex + index + 1, text: removed[index] ?? "" },
      right: { number: newIndex + index + 1, text: added[index] ?? "" },
    });
  }
  for (let index = paired; index < removed.length; index += 1) {
    rows.push({ type: "remove", left: { number: oldIndex + index + 1, text: removed[index] ?? "" }, right: null });
  }
  for (let index = paired; index < added.length; index += 1) {
    rows.push({ type: "add", left: null, right: { number: newIndex + index + 1, text: added[index] ?? "" } });
  }
  return rows;
}

/** Returns the aligned index pairs of the longest common subsequence. */
function lcsMatches(oldLines: string[], newLines: string[]): Array<[number, number]> {
  const oldSize = oldLines.length;
  const newSize = newLines.length;
  if (oldSize === 0 || newSize === 0) return [];
  if (oldSize > MAX_LCS_LINES || newSize > MAX_LCS_LINES) return [];
  // Dense LCS over hashes; MAX_LCS_LINES bounds keep this tractable.
  const table: number[][] = Array.from({ length: oldSize + 1 }, () => Array.from({ length: newSize + 1 }, () => 0));
  for (let i = oldSize - 1; i >= 0; i -= 1) {
    for (let j = newSize - 1; j >= 0; j -= 1) {
      table[i]![j] = oldLines[i] === newLines[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const matches: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < oldSize && j < newSize) {
    if (oldLines[i] === newLines[j]) {
      matches.push([i, j]);
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return matches;
}

function wholeBlock(oldText: string, newText: string): DiffRow[] {
  const oldLines = hashLines(oldText);
  const newLines = hashLines(newText);
  const rows: DiffRow[] = [];
  const paired = Math.min(oldLines.length, newLines.length);
  for (let index = 0; index < paired; index += 1) {
    if (oldLines[index] === newLines[index]) {
      rows.push({
        type: "equal",
        left: { number: index + 1, text: oldLines[index] ?? "" },
        right: { number: index + 1, text: newLines[index] ?? "" },
      });
    } else {
      rows.push({
        type: "modify",
        left: { number: index + 1, text: oldLines[index] ?? "" },
        right: { number: index + 1, text: newLines[index] ?? "" },
      });
    }
  }
  for (let index = paired; index < oldLines.length; index += 1) {
    rows.push({ type: "remove", left: { number: index + 1, text: oldLines[index] ?? "" }, right: null });
  }
  for (let index = paired; index < newLines.length; index += 1) {
    rows.push({ type: "add", left: null, right: { number: index + 1, text: newLines[index] ?? "" } });
  }
  return rows;
}

/** Computes a paired, split-view line diff between two documents. */
export function computeLineDiff(oldText: string, newText: string): LineDiff {
  if (oldText === newText) {
    const lines = hashLines(oldText);
    return {
      rows: lines.map((text, index) => ({
        type: "equal" as const,
        left: { number: index + 1, text },
        right: { number: index + 1, text },
      })),
      stats: { added: 0, removed: 0 },
    };
  }
  const oldLines = hashLines(oldText);
  const newLines = hashLines(newText);
  // Trim the common prefix and suffix to keep the LCS matrix small.
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) {
    suffix += 1;
  }
  const oldMiddle = oldLines.slice(prefix, oldLines.length - suffix);
  const newMiddle = newLines.slice(prefix, newLines.length - suffix);
  const rows: DiffRow[] = [];
  for (let index = 0; index < prefix; index += 1) {
    rows.push({ type: "equal", left: { number: index + 1, text: oldLines[index] ?? "" }, right: { number: index + 1, text: oldLines[index] ?? "" } });
  }
  const useWholeBlock = oldMiddle.length > MAX_LCS_LINES || newMiddle.length > MAX_LCS_LINES;
  const middleRows = useWholeBlock ? wholeBlock(oldMiddle.join("\n"), newMiddle.join("\n")).map((row) => offsetRow(row, prefix)) : buildRows(oldMiddle, newMiddle).map((row) => offsetRow(row, prefix));
  rows.push(...middleRows);
  for (let index = 0; index < suffix; index += 1) {
    const oldNumber = oldLines.length - suffix + index + 1;
    const newNumber = newLines.length - suffix + index + 1;
    const text = oldLines[oldLines.length - suffix + index] ?? "";
    rows.push({ type: "equal", left: { number: oldNumber, text }, right: { number: newNumber, text } });
  }
  const stats = rows.reduce<DiffStats>(
    (accumulator, row) => {
      if (row.type === "add") accumulator.added += 1;
      if (row.type === "remove") accumulator.removed += 1;
      if (row.type === "modify") {
        accumulator.added += 1;
        accumulator.removed += 1;
      }
      return accumulator;
    },
    { added: 0, removed: 0 },
  );
  return { rows, stats };
}

function offsetRow(row: DiffRow, offset: number): DiffRow {
  return {
    type: row.type,
    left: row.left ? { ...row.left, number: row.left.number === null ? null : row.left.number + offset } : null,
    right: row.right ? { ...row.right, number: row.right.number === null ? null : row.right.number + offset } : null,
  };
}
