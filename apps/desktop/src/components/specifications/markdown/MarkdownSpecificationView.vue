<script setup lang="ts">
import { ref, shallowRef, watch } from "vue";
import { ListTree } from "@lucide/vue";
import MarkdownPreview from "./MarkdownPreview.vue";
import { translate } from "@/i18n";
import type { SpecificationViewProps } from "@/lib/specifications/definition";

const props = defineProps<SpecificationViewProps>();
const t = translate;
const body = ref<HTMLElement>();
const headings = shallowRef<HTMLElement[]>([]);
watch(
  [body, () => props.specification.content],
  () => {
    headings.value = Array.from(body.value?.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6") ?? []).filter((element) => element.textContent?.trim());
  },
  { flush: "post" },
);

function jumpTo(heading: HTMLElement) {
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
  heading.scrollIntoView({ block: "start" });
}
</script>

<template>
  <div class="markdown-reader mt-5 min-w-0">
    <div class="reading-layout" :class="{ 'with-outline': headings.length > 1 }">
      <nav v-if="headings.length > 1" class="reading-outline" :aria-label="t('specification.documentOutline')">
        <details open>
          <summary class="cursor-pointer py-2 text-xs font-semibold"><ListTree class="mx-1 inline size-4" aria-hidden="true" />{{ t("specification.documentOutline") }}</summary>
          <ol class="max-h-44 overflow-auto py-1">
            <li v-for="(heading, index) in headings" :key="index">
              <button
                type="button"
                class="w-full rounded py-1.5 pe-2 text-start text-xs break-words text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                :style="{ paddingInlineStart: (Number(heading.tagName.slice(1)) - 1) * 0.5 + 0.5 + 'rem' }"
                @click="jumpTo(heading)"
              >
                {{ heading.textContent }}
              </button>
            </li>
          </ol>
        </details>
      </nav>
      <div ref="body" class="min-w-0"><MarkdownPreview :content="props.specification.content" /></div>
    </div>
  </div>
</template>

<style scoped>
.markdown-reader {
  container-type: inline-size;
}
.reading-layout {
  display: grid;
  gap: 1rem;
}
.reading-outline {
  align-self: start;
  border-block-end: 1px solid var(--border);
}
@container (min-width: 47rem) {
  .with-outline {
    grid-template-columns: minmax(10rem, 14rem) minmax(0, 1fr);
  }
  .reading-outline {
    position: sticky;
    inset-block-start: 0.5rem;
    padding-inline-end: 0.75rem;
    border-block-end: 0;
    border-inline-end: 1px solid var(--border);
  }
  .reading-outline ol {
    max-block-size: 65vh;
  }
}
</style>
