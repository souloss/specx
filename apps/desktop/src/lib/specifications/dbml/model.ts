import { translate, type MessageKey } from "@/i18n";
import type { DbmlDiagnostic, DbmlEndpoint, DbmlModel, DbmlRange, DbmlRelation } from "@/types/api";

const diagnosticKeys = {
  syntax: "dbml.diagnostics.syntax",
  document_too_large: "dbml.diagnostics.document_too_large",
  model_too_large: "dbml.diagnostics.model_too_large",
  duplicate_project: "dbml.diagnostics.duplicate_project",
  duplicate_object: "dbml.diagnostics.duplicate_object",
  duplicate_column: "dbml.diagnostics.duplicate_column",
  duplicate_value: "dbml.diagnostics.duplicate_value",
  unknown_partial: "dbml.diagnostics.unknown_partial",
  invalid_partial: "dbml.diagnostics.invalid_partial",
  unknown_table: "dbml.diagnostics.unknown_table",
  unknown_column: "dbml.diagnostics.unknown_column",
  invalid_relation: "dbml.diagnostics.invalid_relation",
} as const satisfies Record<string, MessageKey>;

export function dbmlDiagnosticText(diagnostic?: DbmlDiagnostic) {
  if (!diagnostic) return translate("apiError.invalidDbml");
  const key = diagnosticKeys[diagnostic.code as keyof typeof diagnosticKeys] ?? "dbml.diagnostics.syntax";
  return translate("dbml.diagnostic", { line: diagnostic.line, column: diagnostic.column, message: translate(key) });
}

export function dbmlIdentifier(name: string) {
  return /^[\p{XID_Start}_]\p{XID_Continue}*$/u.test(name) ? name : '"' + name.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
}

export function dbmlObjectKey(object: { schema: string; name: string }) {
  return JSON.stringify([object.schema, object.name]);
}

export function dbmlObjectName(object: { schema: string; name: string }) {
  return [object.schema, object.name].map(dbmlIdentifier).join(".");
}

export function endpointText(endpoint: DbmlEndpoint) {
  const columns = endpoint.columns.map((column) => dbmlIdentifier(column.name));
  return dbmlObjectName({ schema: endpoint.schema, name: endpoint.table }) + "." + (columns.length === 1 ? columns[0] : "(" + columns.join(", ") + ")");
}

export function relationText(relation: DbmlRelation) {
  return [endpointText(relation.from), relation.operator, endpointText(relation.to)].join(" ");
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
export type DbmlEdit = { range: DbmlRange; text: string };

export function dbmlText(content: string, range: DbmlRange | null) {
  return range ? decoder.decode(encoder.encode(content).subarray(range.start, range.end)) : "";
}

export function applyDbmlEdits(content: string, edits: DbmlEdit[]) {
  const bytes = encoder.encode(content);
  const pieces = [];
  let cursor = 0;
  for (const { range, text } of [...edits].sort((left, right) => left.range.start - right.range.start)) {
    if (range.start < cursor || range.end < range.start || range.end > bytes.length) throw new RangeError("DBML source range");
    pieces.push(decoder.decode(bytes.subarray(cursor, range.start)), text);
    cursor = range.end;
  }
  pieces.push(decoder.decode(bytes.subarray(cursor)));
  return pieces.join("");
}

export function dbmlInsertion(offset: number, text: string): DbmlEdit {
  return { range: { start: offset, end: offset }, text };
}

export function dbmlAppend(content: string, definition: string) {
  return content.trimEnd() + "\n\n" + definition + "\n";
}

function structure(model: DbmlModel, source: string) {
  const facts = new Map<string, string>();
  for (const table of model.tables) {
    const name = dbmlObjectName(table);
    facts.set(name, dbmlText(source, table.nameRange));
    for (const column of table.columns) {
      facts.set(name + "." + dbmlIdentifier(column.name), column.dataType + dbmlText(source, column.settings));
    }
    for (const definition of [...table.indexes, ...table.checks]) {
      facts.set(name + " / " + definition.name, definition.name);
    }
  }
  for (const item of model.enums) {
    const name = dbmlObjectName(item);
    facts.set(name, item.values.map((value) => dbmlText(source, value.range)).join("\n"));
  }
  for (const item of model.relations) {
    facts.set(relationText(item), dbmlText(source, item.settings));
  }
  return facts;
}

export function compareDbml(previous: DbmlModel, previousSource: string, current: DbmlModel, currentSource: string) {
  const before = structure(previous, previousSource);
  const after = structure(current, currentSource);
  return {
    added: [...after.keys()].filter((name) => !before.has(name)),
    removed: [...before.keys()].filter((name) => !after.has(name)),
    changed: [...after.keys()].filter((name) => before.has(name) && before.get(name) !== after.get(name)),
  };
}

export function exportDbml(title: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = title.replace(/[<>:"/\\|?*\p{Cc}]/gu, "_") + ".dbml";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
