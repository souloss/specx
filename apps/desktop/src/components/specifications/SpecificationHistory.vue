<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { Clock3, Eye, RotateCcw } from "@lucide/vue";
import DiffViewer from "@/components/common/DiffViewer.vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useWorkspaceStore } from "@/stores/workspace";
import type { Specification } from "@/types/domain";
import { createId, formatDate } from "@/lib/core";
import { i18n, translate } from "@/i18n";
import { specxApi } from "@/lib/backend/client";
import { compareDbml, exportDbml } from "@/lib/specifications/dbml/model";
import type { DbmlSyncAttempt } from "@/types/api";
import { specificationType } from "@/lib/specifications/registry";

const props = defineProps<{ specification: Specification; managed?: boolean; readOnly?: boolean }>();
const open = defineModel<boolean>("open", { required: true });
const workspace = useWorkspaceStore();
const t = translate;
const selectedVersion = ref<number | null>(null);
const restoreVersion = ref<number | null>(null);
const error = ref("");
const busy = ref(false);
const confirmationText = ref<HTMLElement | null>(null);
const restoreButton = ref<InstanceType<typeof Button> | null>(null);
const locale = computed(() => i18n.global.locale.value as "zh-CN" | "en");
const revisions = computed(() => workspace.specificationRevisions(props.specification.id));
const selected = computed(() => revisions.value.find((item) => item.version === selectedVersion.value));
const loading = computed(() => workspace.specificationRevisionsLoading(props.specification.id));
const hasDraft = computed(() => workspace.hasUnsavedSpecification(props.specification.id));
const dbmlDiff = ref<ReturnType<typeof compareDbml>>();
const dbmlSource = ref<DbmlSyncAttempt>();
const dbmlCompareError = ref("");
const copying = ref(false);
const copyPending = ref<{ version: number; id: string }>();
const copyTitle = ref("");
const copyOpen = ref(false);
watch(
  () => [open.value, selected.value, props.specification.version] as const,
  async ([visible, revision, version], _old, onCleanup) => {
    let current = true;
    onCleanup(() => {
      current = false;
    });
    dbmlDiff.value = undefined;
    dbmlSource.value = undefined;
    dbmlCompareError.value = "";
    const workspaceId = workspace.catalog?.workspace.id;
    const id = props.specification.id;
    if (!visible || !revision || props.specification.kind !== "dbml" || !workspaceId) return;
    try {
      const evidence = await specxApi.getSpecificationRevision(workspaceId, id, revision.version);
      if (!current) return;
      dbmlSource.value = evidence.dbmlSource;
      if (revision.version === version) return;
      const [previous, latest] = await Promise.all([specxApi.getDbmlModel(workspaceId, id, revision.version), specxApi.getDbmlModel(workspaceId, id, version)]);
      if (!current) return;
      if (previous.model && latest.model) dbmlDiff.value = compareDbml(previous.model, evidence.content, latest.model, props.specification.content);
      else dbmlCompareError.value = t("apiError.invalidDbml");
    } catch {
      if (current) dbmlCompareError.value = t("specification.historyLoadFailed");
    }
  },
);

function openCopy() {
  copyPending.value = undefined;
  copyTitle.value = t("dbml.copyTitle", { name: props.specification.title });
  copyOpen.value = true;
}

async function copyRevision() {
  const revision = selected.value;
  const title = copyTitle.value.trim();
  const workspaceId = workspace.catalog?.workspace.id;
  if (!revision || !title || !workspaceId || copying.value) return;
  copying.value = true;
  error.value = "";
  try {
    if (copyPending.value?.version !== revision.version) copyPending.value = { version: revision.version, id: createId("spec") };
    const id = copyPending.value.id;
    await specxApi.createSpecification(workspaceId, { id, serviceId: props.specification.serviceId, kind: "dbml", title, content: revision.content }, id);
    if (workspace.catalog?.workspace.id !== workspaceId) return;
    await workspace.refresh();
    workspace.openSpecification(id);
    copyOpen.value = false;
    open.value = false;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("specification.saveFailed");
  } finally {
    copying.value = false;
  }
}
const provider = computed(() => specificationType(props.specification.kind));
const previewComponent = computed(() => provider.value.content.preview?.component);
const providerDiff = computed(() => {
  const revision = selected.value;
  if (!revision || revision.version === props.specification.version) return null;
  return provider.value.diff?.(revision.content, props.specification.content) ?? null;
});

watch(open, async (value) => {
  if (!value) return;
  restoreVersion.value = null;
  error.value = "";
  try {
    const loaded = await workspace.loadSpecificationRevisions(props.specification.id);
    selectedVersion.value = loaded.find((revision) => revision.version === props.specification.version)?.version ?? loaded[0]?.version ?? null;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("specification.historyLoadFailed");
  }
});

async function confirmRestore(version: number) {
  restoreVersion.value = version;
  await nextTick();
  confirmationText.value?.focus();
}

async function cancelRestore() {
  restoreVersion.value = null;
  await nextTick();
  const button = restoreButton.value?.$el;
  if (button instanceof HTMLElement) button.focus();
}

async function restore() {
  if (!restoreVersion.value || busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await workspace.restoreSpecificationRevision(props.specification.id, restoreVersion.value);
    selectedVersion.value = null;
    restoreVersion.value = null;
    open.value = false;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("specification.restoreFailed");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent :class="restoreVersion === null ? 'sm:max-w-5xl sm:grid-rows-[auto_minmax(0,1fr)_auto]' : 'sm:max-w-sm'">
      <DialogHeader
        ><DialogTitle class="flex items-center gap-2"><Clock3 class="h-4 w-4" />{{ restoreVersion === null ? t("specification.revisionHistory") : t("specification.restoreConfirmTitle", { version: restoreVersion }) }}</DialogTitle></DialogHeader
      >
      <div v-if="restoreVersion === null" class="grid min-h-0 gap-4 sm:grid-cols-[220px_minmax(0,1fr)]">
        <nav class="min-h-0 overflow-y-auto overscroll-contain rounded-md border border-border p-1" :aria-label="t('specification.revisionHistory')">
          <p v-if="loading" class="p-3 text-xs text-muted-foreground">{{ t("common.loading") }}</p>
          <p v-else-if="!revisions.length" class="p-3 text-xs text-muted-foreground">{{ t("specification.historyEmpty") }}</p>
          <button
            v-for="revision in revisions"
            :key="revision.version"
            type="button"
            class="flex w-full flex-col gap-1 rounded px-3 py-2 text-left text-xs hover:bg-accent"
            :class="selectedVersion === revision.version ? 'bg-accent text-foreground' : 'text-muted-foreground'"
            @click="selectedVersion = revision.version"
          >
            <span class="flex items-center justify-between gap-2 font-medium"
              ><span>{{ t("specification.revision", { version: revision.version }) }}</span
              ><span v-if="revision.version === specification.version" class="text-[10px]">{{ t("specification.current") }}</span></span
            >
            <span>{{ t("specification.revisionBy", { actor: revision.createdBy, date: formatDate(revision.createdAt, locale) }) }}</span>
          </button>
        </nav>
        <div class="min-h-0 overflow-y-auto overscroll-contain rounded-md border border-border p-4">
          <div v-if="selected" class="space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
              <div>
                <strong>{{ t("specification.revision", { version: selected.version }) }}</strong>
                <p class="text-xs text-muted-foreground">{{ t("specification.revisionBy", { actor: selected.createdBy, date: formatDate(selected.createdAt, locale) }) }}</p>
              </div>
              <div v-if="specification.kind === 'dbml'" class="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" @click="exportDbml(specification.title, selected.content)">{{ t("dbml.download") }}</Button>
                <Button v-if="!readOnly" size="sm" variant="outline" @click="openCopy">{{ t("dbml.copy") }}</Button>
              </div>
              <Button
                v-if="selected.version !== specification.version && !readOnly"
                ref="restoreButton"
                size="sm"
                variant="outline"
                :disabled="hasDraft || managed"
                :title="managed ? t('specification.managedReadOnlyDescription') : hasDraft ? t('specification.saveBeforeRestore') : undefined"
                @click="confirmRestore(selected.version)"
                ><RotateCcw class="h-3.5 w-3.5" />{{ t("specification.restoreVersion") }}</Button
              >
            </div>
            <p v-if="hasDraft" class="rounded-md border border-warning/30 bg-warning-bg p-2 text-xs text-foreground">{{ t("specification.saveBeforeRestore") }}</p>
            <p v-else-if="managed" class="rounded-md border border-primary/30 bg-primary/5 p-2 text-xs text-muted-foreground">{{ t("specification.managedReadOnlyDescription") }} {{ t("specification.managedUnbindDescription") }}</p>
            <p v-if="dbmlSource?.resolvedCommit" class="break-all text-xs text-muted-foreground">
              {{ t("dbml.commit") }} <code>{{ dbmlSource.resolvedCommit }}</code> · <code>{{ dbmlSource.refName }} / {{ dbmlSource.path }}</code>
            </p>
            <p v-if="dbmlCompareError" class="text-xs text-destructive" role="status">{{ dbmlCompareError }}</p>
            <section v-if="dbmlDiff" class="space-y-2 rounded-md border border-border bg-muted/20 p-3">
              <h3 class="text-sm font-semibold">{{ t("dbml.diff") }}</h3>
              <p v-if="!dbmlDiff.added.length && !dbmlDiff.removed.length && !dbmlDiff.changed.length" class="text-xs text-muted-foreground">{{ t("dbml.noDiff") }}</p>
              <ul class="space-y-1 break-all font-mono text-xs">
                <li v-for="item in dbmlDiff.added" :key="item" class="text-success">+ {{ item }}</li>
                <li v-for="item in dbmlDiff.removed" :key="item" class="text-destructive">− {{ item }}</li>
                <li v-for="item in dbmlDiff.changed" :key="item">~ {{ item }}</li>
              </ul>
            </section>
            <section v-if="providerDiff" class="rounded-md border border-border bg-muted/20 p-3" :aria-label="t('specification.openapiDiff')">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <strong class="text-sm">{{ t("specification.openapiDiff") }}</strong>
                <span class="rounded-full px-2 py-0.5 text-xs" :class="providerDiff.breakingCount ? 'bg-destructive/10 text-destructive' : 'bg-success-bg text-success'">{{ t("specification.openapiDiffImpact", { impact: providerDiff.impact }) }}</span>
              </div>
              <div class="mt-2 flex flex-wrap gap-3 text-xs text-muted-foreground">
                <span>{{ t("specification.openapiDiffBreaking", { count: providerDiff.breakingCount }) }}</span>
                <span>{{ t("specification.openapiDiffSafe", { count: providerDiff.safeCount }) }}</span>
              </div>
              <ul v-if="providerDiff.changes.length" class="mt-2 space-y-1 text-xs">
                <li v-for="change in providerDiff.changes" :key="`${change.message}:${change.path}`" :class="change.severity === 'breaking' ? 'text-destructive' : 'text-success'">
                  <code>{{ change.path }}</code> · {{ change.message }}
                </li>
              </ul>
              <p v-else class="mt-2 text-xs text-muted-foreground">{{ t("specification.openapiDiffNoChanges") }}</p>
            </section>
            <DiffViewer v-if="selected.content !== specification.content" :old-text="selected.content" :new-text="specification.content" :old-label="t('specification.revision', { version: selected.version })" :new-label="t('specification.current')" />
            <div class="grid gap-3 lg:grid-cols-2">
              <div>
                <div class="mb-2 flex items-center gap-1 text-xs font-medium text-muted-foreground"><Eye class="h-3.5 w-3.5" />{{ t("specification.revision", { version: selected.version }) }}</div>
                <component :is="previewComponent" v-if="previewComponent" :content="selected.content" />
                <pre v-else class="max-h-80 overflow-auto rounded-md border border-border bg-muted/20 p-3 text-xs">{{ selected.content }}</pre>
              </div>
              <div v-if="selected.version !== specification.version">
                <div class="mb-2 text-xs font-medium text-muted-foreground">{{ t("specification.current") }}</div>
                <component :is="previewComponent" v-if="previewComponent" :content="specification.content" />
                <pre v-else class="max-h-80 overflow-auto rounded-md border border-border bg-muted/20 p-3 text-xs">{{ specification.content }}</pre>
              </div>
            </div>
          </div>
          <p v-else class="py-12 text-center text-sm text-muted-foreground">{{ t("specification.historyEmpty") }}</p>
        </div>
      </div>
      <p v-else ref="confirmationText" tabindex="-1" class="text-sm text-muted-foreground">{{ t("specification.restoreConfirmDescription") }}</p>
      <p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>
      <DialogFooter v-if="restoreVersion === null"
        ><Button variant="outline" @click="open = false">{{ t("common.close") }}</Button></DialogFooter
      >
      <DialogFooter v-else
        ><Button variant="outline" :disabled="busy" @click="cancelRestore">{{ t("common.cancel") }}</Button
        ><Button :disabled="busy" @click="restore"><RotateCcw class="h-3.5 w-3.5" />{{ busy ? t("common.loading") : t("common.restore") }}</Button></DialogFooter
      >
    </DialogContent>
  </Dialog>
  <Dialog
    :open="copyOpen"
    @update:open="
      (value) => {
        if (!copying) copyOpen = value;
      }
    "
  >
    <DialogContent>
      <DialogHeader
        ><DialogTitle>{{ t("dbml.copy") }}</DialogTitle></DialogHeader
      >
      <form class="space-y-3" @submit.prevent="copyRevision">
        <label class="settings-field">{{ t("specification.title") }}<input v-model="copyTitle" class="settings-input" required @input="copyPending = undefined" /></label>
        <p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>
        <DialogFooter>
          <Button type="button" variant="outline" :disabled="copying" @click="copyOpen = false">{{ t("common.cancel") }}</Button>
          <Button type="submit" :disabled="copying || !copyTitle.trim()">{{ t("common.save") }}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
