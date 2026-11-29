import type { DbmlColumn, DbmlModel, DbmlRange, DbmlRelation, DbmlTable } from "@/types/api";
import { emptyDbml } from "./definition";
import { applyDbmlEdits, dbmlAppend, dbmlIdentifier, dbmlInsertion, dbmlText, type DbmlEdit } from "./model";

type NamedObject = { schema: string; name: string };
const sameObject = (left: NamedObject, right: NamedObject) => left.schema === right.schema && left.name === right.name;
const endpointObject = (endpoint: DbmlRelation["from"]) => ({ schema: endpoint.schema, name: endpoint.table });

export function referencesTo(model: DbmlModel, object: NamedObject, column?: string) {
  return model.relations.filter((relation) => [relation.from, relation.to].some((endpoint) => sameObject(endpointObject(endpoint), object) && (column === undefined || endpoint.columns.some((field) => field.name === column))));
}

export function declarationName(schema: string, name: string) {
  return schema === "public" ? dbmlIdentifier(name) : [schema, name].map(dbmlIdentifier).join(".");
}

export function renameTable(content: string, model: DbmlModel, table: DbmlTable, schema: string, name: string) {
  if (table.schema === schema && table.name === name) return content;
  const qualified = declarationName(schema, name);
  const edits: DbmlEdit[] = [{ range: table.nameRange, text: qualified }];
  for (const relation of referencesTo(model, table)) {
    for (const endpoint of relation.inline ? [relation.to] : [relation.from, relation.to]) {
      if (!sameObject(endpointObject(endpoint), table)) continue;
      if (relation.inherited) return null;
      edits.push({ range: endpoint.nameRange, text: qualified });
    }
  }
  return applyDbmlEdits(content, edits);
}

export function renameColumn(content: string, model: DbmlModel, table: DbmlTable, column: DbmlColumn, name: string, dataType: string, settings: string) {
  const text = dbmlIdentifier(name) + " " + dataType + (settings ? " " + settings : "");
  if (name === column.name) return applyDbmlEdits(content, [{ range: column.range, text }]);
  if (table.indexes.length || table.checks.length) return null;
  const edits: DbmlEdit[] = [{ range: column.range, text }];
  for (const relation of referencesTo(model, table, column.name)) {
    for (const endpoint of relation.inline ? [relation.to] : [relation.from, relation.to]) {
      if (!sameObject(endpointObject(endpoint), table)) continue;
      if (relation.inherited) return null;
      for (const field of endpoint.columns.filter((item) => item.name === column.name)) {
        if (field.range.start >= column.range.start && field.range.end <= column.range.end) return null;
        edits.push({ range: field.range, text: dbmlIdentifier(name) });
      }
    }
  }
  return applyDbmlEdits(content, edits);
}

export function appendColumn(content: string, table: DbmlTable, name: string, dataType: string, settings: string) {
  const definition = dbmlIdentifier(name) + " " + dataType + (settings ? " " + settings : "");
  const offset = table.indexBlock?.start ?? table.checkBlock?.start ?? table.body.end - 1;
  return applyDbmlEdits(content, [dbmlInsertion(offset, "\n  " + definition + "\n  ")]);
}

export function removeDbmlDefinition(content: string, range: DbmlRange, relations: DbmlRelation[] = []) {
  const edits: DbmlEdit[] = [{ range, text: "" }];
  for (const relation of relations) {
    if (relation.range.start >= range.start && relation.range.end <= range.end && !relation.inherited) continue;
    if (relation.inline) return null;
    edits.push({ range: relation.range, text: "" });
  }
  const updated = applyDbmlEdits(content, edits);
  return updated.trim() ? updated : emptyDbml;
}

export function updateSection(content: string, table: DbmlTable, section: "indexes" | "checks", definition: string, range?: DbmlRange) {
  if (range) return applyDbmlEdits(content, [{ range, text: definition }]);
  const block = section === "indexes" ? table.indexBlock : table.checkBlock;
  return applyDbmlEdits(content, [block ? dbmlInsertion(block.end - 1, "\n    " + definition + "\n  ") : dbmlInsertion(table.body.end - 1, "\n  " + section + " {\n    " + definition + "\n  }\n")]);
}

export function moveColumn(content: string, table: DbmlTable, column: DbmlColumn, direction: -1 | 1) {
  const index = table.columns.indexOf(column);
  const other = table.columns[index + direction];
  if (!other || other.inherited || column.inherited) return null;
  return applyDbmlEdits(content, [
    { range: other.range, text: dbmlText(content, column.range) },
    { range: column.range, text: dbmlText(content, other.range) },
  ]);
}

export function tableTemplate(content: string, schema: string, name: string) {
  return dbmlAppend(content, "Table " + declarationName(schema, name) + " {\n  id bigint [pk]\n}");
}
