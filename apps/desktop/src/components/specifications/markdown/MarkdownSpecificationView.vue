<script setup lang="ts">
import { computed } from "vue";
import MarkdownPreview from "./MarkdownPreview.vue";
import { useWorkspaceStore } from "@/stores/workspace";
import { translate } from "@/i18n";
import type { SpecificationViewProps } from "@/lib/specifications/definition";

const props = defineProps<SpecificationViewProps>();
const workspace = useWorkspaceStore();
const t = translate;
const service = computed(() => workspace.catalog?.services.find((item) => item.id === props.serviceId) ?? null);
</script>

<template>
  <div class="spec-layout">
    <MarkdownPreview :content="props.specification.content" />
    <aside v-if="service" class="spec-meta">
      <span class="eyebrow">{{ t("service.serviceLabel") }}</span>
      <strong>{{ service.name }}</strong>
      <span>{{ service.slug }}</span>
      <span class="mt-3 text-xs">{{ t("specification.currentVersion", { version: props.specification.version }) }}</span>
    </aside>
  </div>
</template>
