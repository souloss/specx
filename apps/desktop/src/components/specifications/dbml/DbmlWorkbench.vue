<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { ArrowDown, ArrowUp, Code2, Network, Plus } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import AppSelect from "@/components/ui/AppSelect.vue";
import { translate as t, type MessageKey } from "@/i18n";
import { specxApi } from "@/lib/backend/client";
import { useWorkspaceStore } from "@/stores/workspace";
import type { DbmlColumn, DbmlDefinition, DbmlEnum, DbmlModel, DbmlRelation, DbmlTable } from "@/types/api";
import type { Specification } from "@/types/domain";
import { applyDbmlEdits, dbmlAppend, dbmlDiagnosticText, dbmlIdentifier, dbmlInsertion, dbmlObjectKey, dbmlObjectName, dbmlText, endpointText, relationText } from "@/lib/specifications/dbml/model";
import { appendColumn, declarationName, moveColumn, referencesTo, removeDbmlDefinition, renameColumn, renameTable, tableTemplate, updateSection } from "@/lib/specifications/dbml/edit";
import DbmlCodeEditor from "./DbmlCodeEditor.vue";
import DbmlDiagram from "./DbmlDiagram.vue";

const props = defineProps<{ specification: Specification; workspaceId: string; editable?: boolean; editing?: boolean }>();
const emit = defineEmits<{ close: [] }>();
const workspace = useWorkspaceStore();
const draft = computed(() => workspace.specificationDraft(props.specification.id));
const dirty = computed(() => workspace.hasUnsavedSpecification(props.specification.id));
const content = computed({
  get: () => (props.editing ? (draft.value?.content ?? props.specification.content) : props.specification.content),
  set: (content) => workspace.updateSpecificationDraft(props.specification.id, { title: draft.value?.title ?? props.specification.title, content }),
});
const title = computed({
  get: () => draft.value?.title ?? props.specification.title,
  set: (title) => workspace.updateSpecificationDraft(props.specification.id, { title, content: content.value }),
});
const view = ref<"diagram" | "source">("diagram");
const query = ref("");
const selection = ref("");
const model = ref<DbmlModel>();
const validSource = ref<{ content: string; model: DbmlModel }>();
const diagnostic = ref("");
const loading = ref(false);
const actionError = ref("");
const closeOpen = ref(false);
const sourceEditor = ref<InstanceType<typeof DbmlCodeEditor>>();
const mutationRevision = ref(0);
const adjusting = ref(false);
const canEdit = computed(() => props.editable && props.editing && !adjusting.value && draft.value?.status !== "saving");
const canStructure = computed(() => canEdit.value && validSource.value?.content === content.value);
const selectedTable = computed(() => model.value?.tables.find((item) => dbmlObjectKey(item) === selection.value));
const selectedEnum = computed(() => model.value?.enums.find((item) => dbmlObjectKey(item) === selection.value));
const selectedRelations = computed(() => (selectedTable.value && model.value ? referencesTo(model.value, selectedTable.value) : []));
const objects = computed(() => [...(model.value?.tables ?? []), ...(model.value?.enums ?? [])]);
const visibleObjects = computed(() => objects.value.filter((item) => dbmlObjectName(item).toLocaleLowerCase().includes(query.value.trim().toLocaleLowerCase())));
const schemas = computed(() => [...new Set(visibleObjects.value.map((item) => item.schema))]);
const graphSource = computed(() => validSource.value?.content ?? "");

watch(
  () => props.editing,
  (editing) => {
    if (editing) workspace.beginSpecificationEdit(props.specification.id);
  },
  { immediate: true },
);

watch(
  () => [content.value, props.specification.version, props.editing] as const,
  ([source, version, editing], _previous, onCleanup) => {
    const stop = new AbortController();
    onCleanup(() => stop.abort());
    diagnostic.value = "";
    if (validSource.value?.content === source) {
      loading.value = false;
      return;
    }
    loading.value = true;
    const timer = setTimeout(
      async () => {
        try {
          const result = editing ? await specxApi.validateDbml(props.workspaceId, props.specification.serviceId, source) : await specxApi.getDbmlModel(props.workspaceId, props.specification.id, version);
          if (stop.signal.aborted) return;
          if (result.model) acceptModel(source, result.model);
          else diagnostic.value = dbmlDiagnosticText(result.diagnostics[0]);
        } catch (cause) {
          if (!stop.signal.aborted) diagnostic.value = cause instanceof Error ? cause.message : t("apiError.invalidDbml");
        } finally {
          if (!stop.signal.aborted) loading.value = false;
        }
      },
      editing && source !== props.specification.content ? 250 : 0,
    );
    onCleanup(() => clearTimeout(timer));
  },
  { immediate: true },
);

watch(objects, (items) => {
  if (!items.some((item) => dbmlObjectKey(item) === selection.value)) selection.value = items[0] ? dbmlObjectKey(items[0]) : "";
});

function acceptModel(source: string, parsed: DbmlModel) {
  validSource.value = { content: source, model: parsed };
  model.value = parsed;
  diagnostic.value = "";
}

async function applyCandidate(candidate: string | null, nextSelection?: string) {
  if (candidate == null) {
    actionError.value = t("dbml.unsafeChange");
    return false;
  }
  const original = content.value;
  const revision = ++mutationRevision.value;
  adjusting.value = true;
  actionError.value = "";
  try {
    const result = await specxApi.validateDbml(props.workspaceId, props.specification.serviceId, candidate);
    if (revision !== mutationRevision.value || original !== content.value || !props.editing) return false;
    if (!result.model) {
      actionError.value = dbmlDiagnosticText(result.diagnostics[0]);
      return false;
    }
    acceptModel(candidate, result.model);
    content.value = candidate;
    if (nextSelection) selection.value = nextSelection;
    return true;
  } catch (cause) {
    actionError.value = cause instanceof Error ? cause.message : t("apiError.invalidDbml");
    return false;
  } finally {
    adjusting.value = false;
  }
}

async function save(close = false) {
  if (!canEdit.value || draft.value?.status === "conflict" || !dirty.value || !title.value.trim() || validSource.value?.content !== content.value) return;
  if (await workspace.saveSpecification(props.specification.id)) {
    closeOpen.value = false;
    await workspace.loadSpecificationRevisions(props.specification.id).catch(() => {});
    if (close) emit("close");
  }
}

function requestClose() {
  if (dirty.value) closeOpen.value = true;
  else emit("close");
}

function discard() {
  workspace.discardSpecificationDraft(props.specification.id);
  closeOpen.value = false;
  emit("close");
}

async function locate(offset: number) {
  view.value = "source";
  await nextTick();
  const characters = dbmlText(graphSource.value, { start: 0, end: offset }).length;
  sourceEditor.value?.revealAt(characters);
}

type Entity = "table" | "column" | "enum" | "enumValue" | "index" | "check" | "relation";
type EntityValue = DbmlTable | DbmlColumn | DbmlEnum | DbmlDefinition | DbmlRelation;
type EntityDialog = { kind: Entity; name: string; deleting: boolean; item?: EntityValue };
const form = ref<EntityDialog>();
const editorOpen = ref(false);
const fields = ref({ name: "", schema: "public", type: "", settings: "", definition: "", from: "", to: "", operator: ">" });
const objectKeys: Record<Entity, MessageKey> = {
  table: "dbml.table",
  column: "dbml.column",
  enum: "dbml.enum",
  enumValue: "dbml.enumValue",
  index: "dbml.index",
  check: "dbml.check",
  relation: "dbml.relation",
};
const operators = [
  { value: "-", key: "dbml.oneToOne" },
  { value: "<", key: "dbml.oneToMany" },
  { value: ">", key: "dbml.manyToOne" },
  { value: "<>", key: "dbml.manyToMany" },
] as const;
const nameInput = computed(() => form.value && ["table", "column", "enum", "enumValue"].includes(form.value.kind));
const tableEntry = computed(() => form.value?.kind === "table" || form.value?.kind === "enum");
const columnEndpoints = computed(() => model.value?.tables.flatMap((table) => table.columns.map((column) => endpointText({ schema: table.schema, table: table.name, columns: [column], nameRange: table.nameRange }))) ?? []);
const dependencies = computed(() => {
  const item = form.value?.item;
  if (!model.value || !item) return [];
  if (form.value?.kind === "table") return referencesTo(model.value, item as DbmlTable);
  if (form.value?.kind === "column" && selectedTable.value) return referencesTo(model.value, selectedTable.value, (item as DbmlColumn).name);
  return [];
});

function openEntity(kind: Entity, item?: EntityValue, deleting = false) {
  if (!canStructure.value) return;
  if (item && "inherited" in item && item.inherited) return;
  if (item && "inline" in item && item.inline) {
    void locate(item.range.start);
    return;
  }
  const display = item ? ("operator" in item ? relationText(item) : item.name) : "";
  fields.value = {
    name: display,
    schema: item && "schema" in item ? item.schema : (selectedTable.value?.schema ?? "public"),
    type: item && "dataType" in item ? item.dataType : "bigint",
    settings: item && "settings" in item ? dbmlText(content.value, item.settings) : "",
    definition: item && "name" in item && !("operator" in item) ? dbmlText(content.value, item.range).trim() : "",
    from: item && "from" in item ? endpointText(item.from) : (columnEndpoints.value[0] ?? ""),
    to: item && "to" in item ? endpointText(item.to) : (columnEndpoints.value[1] ?? ""),
    operator: item && "operator" in item ? item.operator : ">",
  };
  form.value = { kind, deleting, item, name: display };
  actionError.value = "";
  editorOpen.value = true;
}

function updateEnumName(value: DbmlEnum, schema: string, name: string) {
  const previous = dbmlObjectName(value);
  const oldType = declarationName(value.schema, value.name);
  const replacement = declarationName(schema, name);
  const edits = [{ range: value.nameRange, text: replacement }];
  for (const table of model.value?.tables ?? []) {
    for (const column of table.columns) {
      if (![oldType, previous].includes(column.dataType) && !(table.schema === value.schema && column.dataType === value.name)) continue;
      if (column.inherited) return null;
      edits.push({ range: column.dataTypeRange, text: replacement });
    }
  }
  return applyDbmlEdits(content.value, edits);
}

async function submitEntity() {
  const current = form.value;
  const parsed = model.value;
  if (!current || !parsed || !canStructure.value) return;
  const source = content.value;
  const values = fields.value;
  const name = values.name.trim();
  const schema = values.schema.trim() || "public";
  const range = current.item?.range;
  const table = selectedTable.value;
  const item = current.item;
  let result: string | null = null;
  let newSelection: string | undefined;
  if (current.deleting && range) {
    if (current.kind === "column" && (table?.indexes.length || table?.checks.length)) {
      actionError.value = t("dbml.unsafeChange");
      return;
    }
    result = removeDbmlDefinition(source, range, dependencies.value);
  } else if (current.kind === "table") {
    result = item ? renameTable(source, parsed, item as DbmlTable, schema, name) : tableTemplate(source, schema, name);
    newSelection = dbmlObjectKey({ schema, name });
  } else if (current.kind === "column" && table) {
    result = item ? renameColumn(source, parsed, table, item as DbmlColumn, name, values.type.trim(), values.settings.trim()) : appendColumn(source, table, name, values.type.trim(), values.settings.trim());
  } else if (current.kind === "enum") {
    result = item ? updateEnumName(item as DbmlEnum, schema, name) : dbmlAppend(source, "Enum " + declarationName(schema, name) + " {\n  pending\n}");
    newSelection = dbmlObjectKey({ schema, name });
  } else if (current.kind === "enumValue" && selectedEnum.value) {
    const original = item && "name" in item ? dbmlText(source, item.range).trim() : "";
    const raw = original.match(/^"(?:\\.|[^"\\])+"|^[^\s[]+/u)?.[0] ?? "";
    const replacement = dbmlIdentifier(name) + original.slice(raw.length);
    result = applyDbmlEdits(source, [range ? { range, text: replacement } : dbmlInsertion(selectedEnum.value.range.end - 1, "\n  " + replacement + "\n")]);
  } else if ((current.kind === "index" || current.kind === "check") && table) {
    result = updateSection(source, table, current.kind === "index" ? "indexes" : "checks", values.definition.trim(), range);
  } else if (current.kind === "relation") {
    const from = values.from.trim();
    const to = values.to.trim();
    if (from === to) {
      actionError.value = t("dbml.sameEndpoint");
      return;
    }
    const relation = item as DbmlRelation | undefined;
    const name = relation?.name ? " " + dbmlIdentifier(relation.name.name) : "";
    const line = "Ref" + name + ": " + [from, values.operator, to, values.settings.trim()].filter(Boolean).join(" ");
    result = range ? applyDbmlEdits(source, [{ range, text: line }]) : dbmlAppend(source, line);
  }
  if (await applyCandidate(result, newSelection)) editorOpen.value = false;
}
</script>

<template>
  <section class="dbml-workbench min-w-0 space-y-3" :aria-label="t('dbml.title')">
    <header class="flex flex-wrap items-center gap-2">
      <Button size="sm" :variant="view === 'diagram' ? 'secondary' : 'ghost'" :aria-pressed="view === 'diagram'" @click="view = 'diagram'"><Network class="size-4" />{{ t("dbml.diagram") }}</Button>
      <Button size="sm" :variant="view === 'source' ? 'secondary' : 'ghost'" :aria-pressed="view === 'source'" @click="view = 'source'"><Code2 class="size-4" />{{ t("dbml.content") }}</Button>
      <span v-if="model" class="text-xs text-muted-foreground">{{ t("dbml.modelCounts", { tables: model.tables.length, relations: model.relations.length, enums: model.enums.length }) }}</span>
      <template v-if="editing">
        <span class="ms-auto text-xs text-muted-foreground" role="status">{{ t(draft?.status === "saving" ? "common.saving" : dirty ? "specification.unsavedChanges" : "common.saved") }}</span>
        <Button size="sm" :disabled="!canEdit || draft?.status === 'conflict' || !dirty || !title.trim() || loading || Boolean(diagnostic)" @click="save()">{{ t("common.save") }}</Button>
        <Button size="sm" variant="outline" :disabled="draft?.status === 'saving'" @click="requestClose">{{ t("common.close") }}</Button>
      </template>
    </header>
    <label v-if="editing" class="settings-field">
      {{ t("specification.title") }}
      <input v-model="title" class="settings-input" :disabled="!canEdit" />
    </label>
    <div v-if="draft?.status === 'conflict' && editing" class="space-y-2 rounded-md border border-border p-3" role="alert">
      <strong>{{ t("specification.saveConflict") }}</strong>
      <p>{{ t("specification.conflictDescription") }}</p>
      <pre v-if="draft.remote" class="max-h-52 overflow-auto whitespace-pre-wrap break-words text-xs">{{ draft.remote.content }}</pre>
      <div class="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" @click="workspace.discardSpecificationDraft(specification.id)">{{ t("specification.useRemote") }}</Button>
        <Button v-if="draft.remote" size="sm" variant="outline" @click="workspace.rebaseSpecificationDraft(specification.id)">{{ t("dbml.rebase") }}</Button>
      </div>
    </div>
    <p v-if="editing && draft?.error" class="text-sm text-destructive" role="alert">{{ draft.error }}</p>
    <p v-if="diagnostic" class="text-sm text-destructive" role="status">
      {{ diagnostic }} <template v-if="view === 'diagram' && model">{{ t("dbml.invalidPreview") }}</template>
    </p>
    <p v-if="actionError && !editorOpen" class="text-sm text-destructive" role="alert">{{ actionError }}</p>
    <DbmlCodeEditor v-if="view === 'source'" ref="sourceEditor" v-model="content" :readonly="!canEdit" :label="t('dbml.content')" :rows="24" />
    <p v-else-if="loading && !model" class="p-4 text-sm text-muted-foreground" role="status">{{ t("common.loading") }}</p>
    <div v-else-if="model" class="dbml-columns">
      <nav class="dbml-objects min-w-0 space-y-2 rounded-lg border border-border bg-muted/20 p-3" :aria-label="t('dbml.objects')">
        <input v-model="query" type="search" class="settings-input" :placeholder="t('dbml.searchObjects')" :aria-label="t('dbml.searchObjects')" />
        <div v-if="canStructure" class="flex flex-wrap gap-1">
          <Button size="sm" variant="outline" @click="openEntity('table')"><Plus class="size-3.5" />{{ t("dbml.table") }}</Button>
          <Button size="sm" variant="outline" @click="openEntity('enum')"><Plus class="size-3.5" />{{ t("dbml.enum") }}</Button>
        </div>
        <p v-if="!schemas.length" class="text-xs text-muted-foreground">{{ t("dbml.noObjects") }}</p>
        <details v-for="schema in schemas" :key="schema" open>
          <summary class="cursor-pointer break-all px-1 py-1 font-mono text-xs">{{ schema }}</summary>
          <button
            v-for="object in visibleObjects.filter((item) => item.schema === schema)"
            :key="dbmlObjectKey(object)"
            type="button"
            class="block w-full break-all rounded px-2 py-1 text-start font-mono text-xs hover:bg-accent"
            :class="{ 'bg-accent text-accent-foreground': selection === dbmlObjectKey(object) }"
            :aria-current="selection === dbmlObjectKey(object) ? 'true' : undefined"
            @click="selection = dbmlObjectKey(object)"
          >
            {{ object.name }}
          </button>
        </details>
      </nav>
      <DbmlDiagram :model="model" :selection="selection" @select="selection = $event" />
      <aside class="dbml-inspector min-w-0 space-y-4 rounded-lg border border-border bg-background p-3">
        <template v-if="selectedTable">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="break-all font-mono text-sm font-semibold">{{ dbmlObjectName(selectedTable) }}</h3>
            <div v-if="canStructure" class="flex flex-wrap gap-1">
              <Button size="sm" variant="outline" @click="openEntity('table', selectedTable)">{{ t("common.edit") }}</Button>
              <Button size="sm" variant="ghost" class="text-destructive" @click="openEntity('table', selectedTable, true)">{{ t("common.delete") }}</Button>
            </div>
          </div>
          <section class="space-y-1">
            <div class="flex items-center justify-between gap-2">
              <h4 class="text-xs font-semibold">{{ t("dbml.columns") }}</h4>
              <Button v-if="canStructure" size="sm" variant="ghost" @click="openEntity('column')">{{ t("dbml.addObject", { object: t("dbml.column") }) }}</Button>
            </div>
            <div v-for="(column, index) in selectedTable.columns" :key="column.name" class="rounded-md border border-border px-2 py-1">
              <div class="flex flex-wrap items-center justify-between gap-2 break-all font-mono text-xs">
                <strong>{{ column.name }}</strong
                ><span class="text-muted-foreground">{{ column.dataType }}</span>
              </div>
              <p v-if="column.settings" class="break-all font-mono text-xs text-muted-foreground">{{ dbmlText(graphSource, column.settings) }}</p>
              <p v-if="column.inherited" class="text-xs text-muted-foreground">{{ t("dbml.inherited") }}</p>
              <div v-else-if="canStructure" class="flex flex-wrap gap-1">
                <Button size="sm" variant="ghost" @click="openEntity('column', column)">{{ t("common.edit") }}</Button>
                <Button size="sm" variant="ghost" class="text-destructive" @click="openEntity('column', column, true)">{{ t("common.delete") }}</Button>
                <Button size="icon-sm" variant="ghost" :aria-label="t('dbml.columnUp')" :disabled="index === 0 || selectedTable.columns[index - 1]?.inherited" @click="applyCandidate(moveColumn(content, selectedTable, column, -1))"><ArrowUp class="size-3.5" /></Button>
                <Button size="icon-sm" variant="ghost" :aria-label="t('dbml.columnDown')" :disabled="index === selectedTable.columns.length - 1 || selectedTable.columns[index + 1]?.inherited" @click="applyCandidate(moveColumn(content, selectedTable, column, 1))"
                  ><ArrowDown class="size-3.5"
                /></Button>
              </div>
            </div>
          </section>
          <section
            v-for="detail in [
              { key: 'indexes', kind: 'index' },
              { key: 'checks', kind: 'check' },
            ] as const"
            :key="detail.key"
            class="space-y-1"
          >
            <div class="flex items-center justify-between gap-2">
              <h4 class="text-xs font-semibold">{{ t(detail.key === "indexes" ? "dbml.indexes" : "dbml.checks") }}</h4>
              <Button v-if="canStructure" size="sm" variant="ghost" @click="openEntity(detail.kind)">{{ t("dbml.addObject", { object: t(objectKeys[detail.kind]) }) }}</Button>
            </div>
            <div v-for="entry in selectedTable[detail.key]" :key="entry.range.start" class="rounded-md border border-border px-2 py-1">
              <code class="break-all text-xs">{{ entry.name }}</code>
              <div v-if="canStructure" class="flex flex-wrap gap-1">
                <Button size="sm" variant="ghost" @click="openEntity(detail.kind, entry)">{{ t("common.edit") }}</Button>
                <Button size="sm" variant="ghost" class="text-destructive" @click="openEntity(detail.kind, entry, true)">{{ t("common.delete") }}</Button>
              </div>
            </div>
          </section>
          <section class="space-y-1">
            <div class="flex items-center justify-between gap-2">
              <h4 class="text-xs font-semibold">{{ t("dbml.relations") }}</h4>
              <Button v-if="canStructure" size="sm" variant="ghost" :disabled="columnEndpoints.length < 2" @click="openEntity('relation')">{{ t("dbml.addObject", { object: t("dbml.relation") }) }}</Button>
            </div>
            <p v-if="!selectedRelations.length" class="text-xs text-muted-foreground">{{ t("dbml.noRelations") }}</p>
            <div v-for="relation in selectedRelations" :key="relation.range.start" class="rounded-md border border-border px-2 py-1">
              <code class="break-all text-xs">{{ relationText(relation) }}</code>
              <div class="flex flex-wrap gap-1">
                <Button size="sm" variant="ghost" @click="locate(relation.range.start)">{{ t("dbml.content") }}</Button>
                <template v-if="canStructure && !relation.inline">
                  <Button size="sm" variant="ghost" @click="openEntity('relation', relation)">{{ t("common.edit") }}</Button>
                  <Button size="sm" variant="ghost" class="text-destructive" @click="openEntity('relation', relation, true)">{{ t("common.delete") }}</Button>
                </template>
              </div>
            </div>
          </section>
        </template>
        <template v-else-if="selectedEnum">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="break-all font-mono text-sm font-semibold">{{ dbmlObjectName(selectedEnum) }}</h3>
            <div v-if="canStructure" class="flex flex-wrap gap-1">
              <Button size="sm" variant="outline" @click="openEntity('enum', selectedEnum)">{{ t("common.edit") }}</Button>
              <Button size="sm" variant="ghost" class="text-destructive" @click="openEntity('enum', selectedEnum, true)">{{ t("common.delete") }}</Button>
            </div>
          </div>
          <Button v-if="canStructure" size="sm" variant="outline" @click="openEntity('enumValue')">{{ t("dbml.addObject", { object: t("dbml.enumValue") }) }}</Button>
          <div v-for="value in selectedEnum.values" :key="value.name" class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-2 py-1 text-xs">
            <code class="break-all">{{ value.name }}</code>
            <div v-if="canStructure" class="flex flex-wrap gap-1">
              <Button size="sm" variant="ghost" @click="openEntity('enumValue', value)">{{ t("common.edit") }}</Button>
              <Button size="sm" variant="ghost" class="text-destructive" @click="openEntity('enumValue', value, true)">{{ t("common.delete") }}</Button>
            </div>
          </div>
        </template>
      </aside>
    </div>
    <Dialog v-model:open="editorOpen">
      <DialogContent v-if="form">
        <DialogHeader
          ><DialogTitle>{{ t(form.deleting ? "dbml.deleteObject" : form.item ? "dbml.editObject" : "dbml.addObject", { object: t(objectKeys[form.kind]) }) }}</DialogTitle></DialogHeader
        >
        <form class="space-y-3" @submit.prevent="submitEntity">
          <template v-if="form.deleting">
            <p class="break-words text-sm">{{ t(dependencies.length ? "dbml.confirmDelete" : "dbml.confirmDeleteDefinition", { name: form.name, relations: dependencies.length }) }}</p>
            <ul v-if="dependencies.length" class="space-y-1 break-all font-mono text-xs">
              <li v-for="relation in dependencies" :key="relation.range.start">{{ relationText(relation) }}</li>
            </ul>
          </template>
          <template v-else>
            <label v-if="tableEntry" class="settings-field">{{ t("dbml.schema") }}<input v-model="fields.schema" class="settings-input" required /></label>
            <label v-if="nameInput" class="settings-field">{{ t("dbml.name") }}<input v-model="fields.name" class="settings-input" required /></label>
            <label v-if="form.kind === 'column'" class="settings-field">{{ t("dbml.dataType") }}<input v-model="fields.type" class="settings-input" required /></label>
            <label v-if="form.kind === 'index' || form.kind === 'check'" class="settings-field">{{ t("dbml.definition") }}<textarea v-model="fields.definition" class="settings-input min-h-20 font-mono" required /></label>
            <template v-if="form.kind === 'relation'">
              <datalist id="dbml-column-endpoints"><option v-for="endpoint in columnEndpoints" :key="endpoint" :value="endpoint" /></datalist>
              <label class="settings-field">{{ t("dbml.from") }}<input v-model="fields.from" list="dbml-column-endpoints" class="settings-input font-mono" required /></label>
              <label class="settings-field"
                >{{ t("dbml.operator")
                }}<AppSelect v-model="fields.operator" size="form" class="settings-input" :aria-label="t('dbml.operator')"
                  ><option v-for="operator in operators" :key="operator.value" :value="operator.value">{{ t(operator.key) }}</option></AppSelect
                ></label
              >
              <label class="settings-field">{{ t("dbml.to") }}<input v-model="fields.to" list="dbml-column-endpoints" class="settings-input font-mono" required /></label>
            </template>
            <label v-if="form.kind === 'column' || form.kind === 'relation'" class="settings-field">{{ t("dbml.settings") }}<input v-model="fields.settings" class="settings-input font-mono" placeholder="[ ... ]" /></label>
          </template>
          <p v-if="actionError" class="text-sm text-destructive" role="alert">{{ actionError }}</p>
          <DialogFooter>
            <Button type="button" variant="outline" :disabled="adjusting" @click="editorOpen = false">{{ t("common.cancel") }}</Button>
            <Button type="submit" :variant="form.deleting ? 'destructive' : 'default'" :disabled="adjusting">{{ t(form.deleting ? "common.delete" : "dbml.applyDraft") }}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    <Dialog v-model:open="closeOpen">
      <DialogContent>
        <DialogHeader
          ><DialogTitle>{{ t("specification.unsavedChanges") }}</DialogTitle></DialogHeader
        >
        <DialogFooter>
          <Button variant="outline" @click="closeOpen = false">{{ t("common.cancel") }}</Button>
          <Button variant="destructive" @click="discard">{{ t("common.discard") }}</Button>
          <Button :disabled="loading || Boolean(diagnostic) || !title.trim()" @click="save(true)">{{ t("common.save") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </section>
</template>

<style scoped>
.dbml-workbench {
  container-type: inline-size;
}
.dbml-columns {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.75rem;
}
.dbml-objects {
  max-block-size: 13rem;
  overflow: auto;
}
@container (min-width: 43rem) {
  .dbml-columns {
    grid-template-columns: minmax(8rem, 10rem) minmax(0, 1fr);
  }
  .dbml-objects {
    max-block-size: none;
  }
  .dbml-inspector {
    grid-column: 1 / -1;
  }
}
@container (min-width: 68rem) {
  .dbml-columns {
    grid-template-columns: minmax(9rem, 12rem) minmax(0, 1fr) minmax(14rem, 18rem);
  }
  .dbml-inspector {
    grid-column: auto;
  }
}
</style>
