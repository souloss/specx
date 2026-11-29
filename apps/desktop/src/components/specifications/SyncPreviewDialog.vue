<script setup lang="ts">
import { ArrowDownToLine, GitBranch } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogFooter, DialogHeader, DialogScrollContent, DialogTitle } from "@/components/ui/dialog";
import DiffViewer from "@/components/common/DiffViewer.vue";
import { translate } from "@/i18n";
import type { Specification } from "@/types/domain";
import type { SpecificationSyncPreviewResponse } from "@/types/api";

/**
 * Pre-sync confirmation: shows what the remote commit would change before the
 * managed specification is overwritten.
 */
const props = defineProps<{ specification: Specification; preview: SpecificationSyncPreviewResponse | null; loading: boolean; applying: boolean }>();
const open = defineModel<boolean>("open", { required: true });
const emit = defineEmits<{ apply: [] }>();
const t = translate;
</script>

<template>
  <Dialog :open="open" @update:open="(value) => !props.applying && (open = value)">
    <DialogScrollContent class="grid-rows-[auto_minmax(0,1fr)_auto] gap-0 p-0 max-h-[calc(var(--specx-viewport-height)-2rem)] sm:max-w-4xl">
      <DialogHeader class="border-b border-border px-5 py-4 pr-12">
        <DialogTitle class="flex items-center gap-2 text-base"><GitBranch class="size-4" />{{ t("specification.syncPreviewTitle") }}</DialogTitle>
      </DialogHeader>
      <div class="min-h-0 space-y-3 overflow-y-auto overscroll-contain px-5 py-4">
        <p v-if="!preview && props.loading" class="py-8 text-center text-sm text-muted-foreground">{{ t("specification.syncPreviewLoading") }}</p>
        <template v-else-if="preview">
          <div class="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
            <span class="font-medium text-foreground">{{ props.specification.title }}</span>
            <code class="font-mono">{{ preview.path }}</code>
            <span class="flex items-center gap-1"><GitBranch class="size-3" />{{ t("specification.syncPreviewCommit", { commit: preview.resolvedCommit.slice(0, 7) }) }}</span>
          </div>
          <DiffViewer class="min-h-[16rem]" :old-text="props.specification.content" :new-text="preview.remoteContent" :old-label="t('specification.syncPreviewCurrent')" :new-label="t('specification.syncPreviewRemote')" />
          <p class="text-xs text-muted-foreground">{{ t("specification.syncPreviewDescription") }}</p>
        </template>
      </div>
      <DialogFooter class="mx-0 mb-0 border-t border-border bg-muted/30 px-5 py-3 sm:flex-row">
        <Button variant="outline" :disabled="props.applying" @click="open = false">{{ t("common.cancel") }}</Button>
        <Button data-testid="sync-apply" :disabled="!preview || props.applying" @click="emit('apply')"> <ArrowDownToLine class="size-4" />{{ props.applying ? t("specification.syncing") : t("specification.syncPreviewApply") }} </Button>
      </DialogFooter>
    </DialogScrollContent>
  </Dialog>
</template>
