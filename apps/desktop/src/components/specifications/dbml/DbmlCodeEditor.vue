<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { basicSetup, EditorView } from "codemirror";
import { Compartment, EditorState, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet } from "@codemirror/view";
import { dbml } from "@/lib/specifications/dbml/highlight";

const props = defineProps<{ modelValue: string; label: string; compact?: boolean; rows?: number; readonly?: boolean }>();
const emit = defineEmits<{ "update:modelValue": [value: string] }>();

const editorHost = ref<HTMLElement>();
let editor: EditorView | undefined;
const access = new Compartment();
const accessibleName = new Compartment();
let flashTimer: ReturnType<typeof setTimeout> | undefined;

/** Line-flash effects used when the preview jumps to a parse issue. */
const flashLine = StateEffect.define<number>();
const clearFlash = StateEffect.define<void>();
const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    let next = value.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(flashLine)) {
        const line = transaction.state.doc.line(Math.min(Math.max(1, effect.value), transaction.state.doc.lines));
        next = Decoration.set([Decoration.line({ class: "cm-dbml-flash-line" }).range(line.from)]);
      } else if (effect.is(clearFlash)) {
        next = Decoration.none;
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const editorTheme = EditorView.theme({
  "&": { height: "100%", color: "var(--foreground)", backgroundColor: "transparent" },
  ".cm-gutters": { backgroundColor: "transparent", color: "var(--muted-foreground)", borderRight: "1px solid var(--border)" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--accent) 40%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "color-mix(in srgb, var(--accent) 40%, transparent)" },
  ".cm-selectionBackground": { backgroundColor: "color-mix(in srgb, var(--primary) 22%, transparent) !important" },
  ".cm-cursor": { borderLeftColor: "var(--foreground)" },
});

function editability() {
  return [EditorState.readOnly.of(Boolean(props.readonly)), EditorView.editable.of(!props.readonly)];
}

onMounted(() => {
  if (!editorHost.value) return;
  editor = new EditorView({
    state: EditorState.create({
      doc: props.modelValue,
      extensions: [
        basicSetup,
        dbml(),
        flashField,
        editorTheme,
        EditorView.lineWrapping,
        access.of(editability()),
        accessibleName.of(EditorView.contentAttributes.of({ "aria-label": props.label })),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) emit("update:modelValue", update.state.doc.toString());
        }),
      ],
    }),
    parent: editorHost.value,
  });
});

watch(
  () => props.modelValue,
  (value) => {
    if (editor && value !== editor.state.doc.toString()) editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } });
  },
);

watch(
  () => props.readonly,
  () => editor?.dispatch({ effects: access.reconfigure(editability()) }),
);
watch(
  () => props.label,
  (label) => editor?.dispatch({ effects: accessibleName.reconfigure(EditorView.contentAttributes.of({ "aria-label": label })) }),
);

function revealAt(offset: number) {
  if (!editor) return;
  const position = Math.min(Math.max(0, offset), editor.state.doc.length);
  const line = editor.state.doc.lineAt(position);
  editor.dispatch({ selection: { anchor: position }, effects: [EditorView.scrollIntoView(position, { y: "center" }), flashLine.of(line.number)] });
  editor.focus();
  if (flashTimer !== undefined) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => editor?.dispatch({ effects: [clearFlash.of()] }), 1800);
}

defineExpose({ revealAt });

onBeforeUnmount(() => {
  if (flashTimer !== undefined) clearTimeout(flashTimer);
  editor?.destroy();
  editor = undefined;
});
</script>

<template>
  <div class="flex h-full min-h-0 flex-col gap-2" :style="props.rows ? { height: `${props.rows * 1.4}rem` } : undefined">
    <span class="text-xs font-medium text-muted-foreground">{{ props.label }}</span>
    <div ref="editorHost" class="dbml-code-editor min-h-0 w-full flex-1 overflow-hidden rounded-md border border-border bg-muted/10 outline-none focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20" />
  </div>
</template>

<style scoped>
.dbml-code-editor :deep(.cm-editor) {
  height: 100%;
  background: transparent;
}
.dbml-code-editor :deep(.cm-scroller) {
  overflow: auto;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 0.8125rem;
  line-height: 1.7;
}
.dbml-code-editor :deep(.cm-gutters) {
  background: transparent;
  border-right: 1px solid var(--border);
}
.dbml-code-editor :deep(.cm-dbml-flash-line) {
  background: color-mix(in srgb, var(--primary) 18%, transparent);
  animation: dbml-flash-fade 1.8s ease-out forwards;
}
@keyframes dbml-flash-fade {
  0%,
  40% {
    background: color-mix(in srgb, var(--primary) 26%, transparent);
  }
  100% {
    background: transparent;
  }
}
</style>
