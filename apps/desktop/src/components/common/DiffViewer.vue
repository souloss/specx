<script setup lang="ts">
import { computed } from "vue";
import { translate } from "@/i18n";
import { computeLineDiff } from "@/lib/diffLines";

/**
 * Shared split-view line diff used by the sync preview dialog and the
 * workspace Git panel. Both sides scroll together; changed rows pair the old
 * and new line so edits read left-to-right.
 */
const props = withDefaults(defineProps<{ oldText: string; newText: string; oldLabel?: string; newLabel?: string }>(), {
  oldLabel: "",
  newLabel: "",
});
const t = translate;
const diff = computed(() => computeLineDiff(props.oldText, props.newText));
const rows = computed(() => diff.value.rows);
const added = computed(() => diff.value.stats.added);
const removed = computed(() => diff.value.stats.removed);
</script>

<template>
  <div class="diff-viewer flex min-h-0 flex-col overflow-hidden rounded-md border border-border bg-background" role="region" :aria-label="t('diff.region')">
    <div class="flex items-center justify-between gap-3 border-b border-border bg-muted/30 px-3 py-1.5 text-xs">
      <div class="flex min-w-0 items-center gap-3">
        <span class="truncate font-medium text-muted-foreground">{{ props.oldLabel || t("diff.previous") }}</span>
        <span class="text-muted-foreground/60">→</span>
        <span class="truncate font-medium text-foreground">{{ props.newLabel || t("diff.next") }}</span>
      </div>
      <div class="flex shrink-0 items-center gap-2 font-mono">
        <span class="rounded-full bg-success/10 px-2 py-0.5 text-success">+{{ added }}</span>
        <span class="rounded-full bg-destructive/10 px-2 py-0.5 text-destructive">-{{ removed }}</span>
      </div>
    </div>
    <div class="diff-scroll min-h-0 flex-1 overflow-auto">
      <div class="diff-grid font-mono text-xs leading-5">
        <div class="diff-row diff-head text-muted-foreground"><span class="diff-gutter">#</span><span class="diff-line" /> <span class="diff-gutter">#</span><span class="diff-line" /></div>
        <div
          v-for="(row, index) in rows"
          :key="index"
          class="diff-row"
          :class="{
            'diff-row-add': row.type === 'add',
            'diff-row-remove': row.type === 'remove',
            'diff-row-modify': row.type === 'modify',
          }"
        >
          <span class="diff-gutter" :class="{ 'diff-gutter-remove': row.type === 'remove' || row.type === 'modify' }">{{ row.left?.number ?? "" }}</span>
          <span class="diff-line" :class="{ 'diff-line-remove': row.type === 'remove' || row.type === 'modify' }"><span v-if="row.type === 'remove' || row.type === 'modify'" class="diff-marker" aria-hidden="true">-</span>{{ row.left?.text ?? "" }}</span>
          <span class="diff-gutter" :class="{ 'diff-gutter-add': row.type === 'add' || row.type === 'modify' }">{{ row.right?.number ?? "" }}</span>
          <span class="diff-line" :class="{ 'diff-line-add': row.type === 'add' || row.type === 'modify' }"><span v-if="row.type === 'add' || row.type === 'modify'" class="diff-marker" aria-hidden="true">+</span>{{ row.right?.text ?? "" }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.diff-grid {
  min-width: 100%;
  width: max-content;
}

.diff-row {
  display: grid;
  grid-template-columns: 3rem minmax(14rem, 1fr) 3rem minmax(14rem, 1fr);
  align-items: stretch;
}

.diff-head {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--muted);
  font-size: 0.65rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.diff-gutter {
  border-right: 1px solid var(--border);
  padding: 0 0.5rem;
  text-align: right;
  color: var(--muted-foreground);
  user-select: none;
  white-space: nowrap;
}

.diff-line {
  padding: 0 0.5rem 0 0.75rem;
  white-space: pre-wrap;
  word-break: break-all;
  min-height: 1.25rem;
}

.diff-marker {
  display: inline-block;
  width: 0.75rem;
  margin-left: -0.75rem;
  color: var(--muted-foreground);
  user-select: none;
}

.diff-line-add {
  background: color-mix(in srgb, var(--success) 12%, transparent);
}

.diff-line-remove {
  background: color-mix(in srgb, var(--destructive) 12%, transparent);
}

.diff-gutter-add {
  color: var(--success);
}

.diff-gutter-remove {
  color: var(--destructive);
}
</style>
