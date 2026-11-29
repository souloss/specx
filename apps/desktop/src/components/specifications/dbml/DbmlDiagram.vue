<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Button } from "@/components/ui/button";
import { translate as t } from "@/i18n";
import { dbmlObjectKey, dbmlObjectName } from "@/lib/specifications/dbml/model";
import type { DbmlEndpoint, DbmlModel } from "@/types/api";

const props = defineProps<{ model: DbmlModel; selection: string }>();
const emit = defineEmits<{ select: [key: string] }>();
const canvas = ref<HTMLCanvasElement>();
const surface = ref<HTMLElement>();
const index = computed(() => new Map(props.model.tables.map((table, position) => [dbmlObjectKey(table), position])));
const cards = computed(() => props.model.tables.slice(0, visibleCount.value));
const visibleCount = ref(60);
let observer: ResizeObserver | undefined;

function draw() {
  const element = surface.value;
  const drawing = canvas.value;
  if (!element || !drawing) return;
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  drawing.width = Math.ceil(element.clientWidth * scale);
  drawing.height = Math.ceil(element.clientHeight * scale);
  const context = drawing.getContext("2d");
  if (!context) return;
  context.scale(scale, scale);
  const rects = [...element.querySelectorAll<HTMLElement>("[data-dbml-card]")].map((card) => ({
    x: card.offsetLeft,
    y: card.offsetTop,
    width: card.offsetWidth,
    height: card.offsetHeight,
  }));
  function locate(endpoint: DbmlEndpoint) {
    const key = dbmlObjectKey({ name: endpoint.table, schema: endpoint.schema });
    const position = index.value.get(key);
    if (position === undefined) return;
    const rect = rects[position];
    if (!rect) return;
    const column = cards.value[position]?.columns.findIndex((item) => item.name === endpoint.columns[0]?.name) ?? -1;
    return { rect, key, y: rect.y + (column < 0 || column >= 6 ? 18 : 39 + 22 * column) };
  }
  for (const relation of props.model.relations) {
    const source = locate(relation.from);
    const target = locate(relation.to);
    if (!source || !target) continue;
    const straight = source.rect.x !== target.rect.x;
    const right = !straight || source.rect.x < target.rect.x;
    const startX = source.rect.x + (right ? source.rect.width : 0);
    const endX = target.rect.x + (!right || !straight ? target.rect.width : 0);
    const middle = straight ? (startX + endX) / 2 : Math.max(startX, endX) + 12;
    const selected = [source.key, target.key].includes(props.selection);
    context.strokeStyle = selected ? "#537df0" : "#8796af";
    context.fillStyle = context.strokeStyle;
    context.lineWidth = selected ? 2 : 1.25;
    context.beginPath();
    context.moveTo(startX, source.y);
    context.lineTo(middle, source.y);
    context.lineTo(middle, target.y);
    context.lineTo(endX, target.y);
    context.stroke();
    for (const [x, y] of [
      [startX, source.y],
      [endX, target.y],
    ]) {
      context.beginPath();
      context.arc(x!, y!, 2.5, 0, 2 * Math.PI);
      context.fill();
    }
  }
}

watch([() => props.model, () => props.selection, canvas, visibleCount], draw, { flush: "post" });
onMounted(() => {
  if (!surface.value) return;
  observer = new ResizeObserver(draw);
  observer.observe(surface.value);
  draw();
});
onBeforeUnmount(() => observer?.disconnect());
</script>

<template>
  <section class="min-w-0 rounded-lg border border-border bg-muted/15" :aria-label="t('dbml.diagram')">
    <p v-if="!model.tables.length" class="p-4 text-sm text-muted-foreground">{{ t("dbml.noObjects") }}</p>
    <div v-else class="dbml-graph" tabindex="0" :aria-label="t('dbml.diagram')">
      <div ref="surface" class="dbml-surface">
        <canvas ref="canvas" class="pointer-events-none absolute inset-0 size-full" aria-hidden="true" />
        <button
          v-for="table in cards"
          :key="dbmlObjectKey(table)"
          type="button"
          data-dbml-card
          class="relative min-w-0 self-start rounded-lg border border-border bg-background text-start shadow-sm focus-visible:ring-2 focus-visible:ring-ring"
          :class="selection === dbmlObjectKey(table) ? 'border-primary ring-1 ring-primary' : ''"
          :aria-pressed="selection === dbmlObjectKey(table)"
          @click="emit('select', dbmlObjectKey(table))"
        >
          <span class="flex h-8 items-center truncate rounded-t-lg bg-muted px-2 font-mono text-xs font-semibold" :title="dbmlObjectName(table)">{{ dbmlObjectName(table) }}</span>
          <span v-for="column in table.columns.slice(0, 6)" :key="column.name" class="flex h-[22px] min-w-0 items-center gap-2 border-t border-border/60 px-2 font-mono text-[11px]">
            <span class="truncate">{{ column.name }}</span
            ><span class="ms-auto truncate text-muted-foreground">{{ column.dataType }}</span>
          </span>
          <span v-if="table.columns.length > 6" class="block border-t border-border/60 px-2 py-1 text-xs text-muted-foreground">+{{ table.columns.length - 6 }}</span>
        </button>
      </div>
    </div>
    <Button v-if="model.tables.length > visibleCount" size="sm" variant="ghost" class="m-2" @click="visibleCount += 60">{{ t("dbml.loadMore") }}</Button>
  </section>
</template>

<style scoped>
.dbml-graph {
  max-block-size: 34rem;
  min-block-size: 22rem;
  overflow: auto;
  background-image: radial-gradient(circle, color-mix(in srgb, var(--muted-foreground) 25%, transparent) 1px, transparent 1px);
  background-size: 15px 15px;
}
.dbml-surface {
  position: relative;
  display: grid;
  gap: 1.75rem;
  grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr));
  padding: 1.25rem 1.5rem;
  min-inline-size: 13rem;
}
</style>
