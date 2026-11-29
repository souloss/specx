<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { CircleCheck, Edit3, EllipsisVertical, FileText, GitBranch, History, Plus, RefreshCw, Trash2, Unlock } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import LightDropdownMenu from "@/components/ui/LightDropdownMenu.vue";
import type { LightDropdownMenuItem } from "@/components/ui/LightDropdownMenu.vue";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import SpecificationEditor from "./specifications/SpecificationEditor.vue";
import SpecificationHistory from "./specifications/SpecificationHistory.vue";
import CodeBindingDialog from "./CodeBindingDialog.vue";
import SpecificationCodeBindingDialog from "./specifications/SpecificationCodeBindingDialog.vue";
import SyncPreviewDialog from "./specifications/SyncPreviewDialog.vue";
import TagBadge from "./TagBadge.vue";
import { createId, formatDate, groupPath } from "../lib/core";
import { i18n, translate } from "@/i18n";
import { useToast } from "@/composables/useToast";
import { specxApi } from "@/lib/backend/client";
import { ApiError } from "@/lib/backend/types";
import { isTauriRuntime } from "@/lib/backend/runtime";
import { exportDbml } from "@/lib/specifications/dbml/model";
import { useWorkspaceStore } from "@/stores/workspace";
import { specificationType } from "@/lib/specifications/registry";
import type { SpecificationSyncPreviewResponse } from "@/types/api";
import type { Catalog, PanelTab } from "../types/domain";

const props = defineProps<{ catalog: Catalog; serviceId: string; tab: PanelTab }>();
const emit = defineEmits<{ openSpecification: [id: string]; newSpecification: [] }>();
const workspace = useWorkspaceStore();
const dbml = computed(() => activeSpecification.value?.kind === "dbml");
const canWriteDbml = computed(() => isTauriRuntime() || workspace.workspaces.some((item) => item.id === props.catalog.workspace.id && ["owner", "admin", "editor"].includes(item.role)));
const dbmlNameOpen = ref<"rename" | "copy">();
const dbmlName = ref("");
const dbmlNaming = ref(false);
const dbmlCopy = ref<{ identity: string; id: string }>();
const sourceLoadError = ref(false);
const service = computed(() => props.catalog.services.find((item) => item.id === props.serviceId));
const activeSpecification = computed(() => (props.tab.specificationId ? props.catalog.specifications.find((item) => item.id === props.tab.specificationId) : undefined));
const targetedView = computed(() => Boolean(props.tab.operationKey || (activeSpecification.value?.kind === "openapi" && (props.tab.modelRef || props.tab.modelsDirectory))));
const specifications = computed(() => props.catalog.specifications.filter((item) => item.serviceId === props.serviceId));
const tags = computed(() => service.value?.tagIds.map((id) => props.catalog.tags.find((tag) => tag.id === id)).filter(Boolean) ?? []);
const t = translate;
const locale = computed(() => i18n.global.locale.value as "zh-CN" | "en");
const editing = ref(false);
const historyOpen = ref(false);
const deleteOpen = ref(false);
const deleting = ref(false);
const error = ref("");
const codeBindingsOpen = ref(false);
const specificationCodeBindingOpen = ref(false);
const convertOpen = ref(false);
const converting = ref(false);
const sourceMetadataLoading = ref(false);
const specificationCodeBinding = computed(() => (activeSpecification.value ? workspace.specificationCodeBindingFor(activeSpecification.value.id) : null));
const repositoryManaged = computed(() => Boolean(specificationCodeBinding.value?.path));
const specificationSync = computed(() => (activeSpecification.value ? workspace.specificationSyncFor(activeSpecification.value.id) : null));
const specificationRemoteStatus = computed(() => (activeSpecification.value ? workspace.specificationRemoteStatusFor(activeSpecification.value.id) : null));
/** True when the remote ref moved past the last synchronized commit. */
const remoteUpdateAvailable = computed(() => Boolean(specificationRemoteStatus.value?.hasUpdate));
const syncing = ref(false);
const syncPreviewOpen = ref(false);
const syncPreview = ref<SpecificationSyncPreviewResponse | null>(null);
const syncPreviewLoading = ref(false);
const repositoryLoading = ref(false);
const repositoryLoadError = ref("");
const serviceRepository = computed(() => workspace.serviceRepositoryFor(props.serviceId));
const { toast } = useToast();
let sourceLoadRevision = 0;
let repositoryLoadRevision = 0;

/** Provider that owns the active tab; renders the whole panel surface. */
const canEdit = computed(() => !sourceMetadataLoading.value && (!dbml.value || (canWriteDbml.value && !sourceLoadError.value)));
const providerType = computed(() => {
  if (props.tab.kind === "provider") return props.tab.providerKind ? specificationType(props.tab.providerKind) : null;
  if (activeSpecification.value) return specificationType(activeSpecification.value.kind);
  return null;
});
const viewComponent = computed(() => providerType.value?.view.component);
const providerPanelComponent = computed(() => providerType.value?.providerPanel?.component);
const toolbarActionsComponent = computed(() => providerType.value?.toolbarActions);
const viewProps = computed(() =>
  activeSpecification.value
    ? {
        specification: activeSpecification.value,
        serviceId: props.serviceId,
        workspaceId: props.catalog.workspace.id,
        operationKey: props.tab.operationKey,
        modelRef: props.tab.modelRef,
        modelsDirectory: props.tab.modelsDirectory,
        editable: canEdit.value && !repositoryManaged.value,
        editing: editing.value,
        sourceMetadataLoading: sourceMetadataLoading.value,
        repositoryManaged: repositoryManaged.value,
      }
    : null,
);

function specificationKindLabel(kind: string) {
  try {
    return translate(specificationType(kind as Parameters<typeof specificationType>[0]).directoryKey);
  } catch {
    return kind;
  }
}

watch(
  [() => props.serviceId, () => props.catalog],
  async ([serviceId]) => {
    const revision = ++repositoryLoadRevision;
    repositoryLoading.value = Boolean(serviceId);
    repositoryLoadError.value = "";
    if (!serviceId) return;
    void workspace.loadSpecificationOrigins(serviceId);
    try {
      await workspace.loadServiceRepository(serviceId);
    } catch (cause) {
      if (revision === repositoryLoadRevision) repositoryLoadError.value = cause instanceof Error ? cause.message : t("service.repositoryLoadFailed");
    } finally {
      if (revision === repositoryLoadRevision) repositoryLoading.value = false;
    }
  },
  { immediate: true },
);

watch(
  [() => activeSpecification.value?.id, () => props.catalog],
  async ([specificationId, catalog], previous) => {
    const revision = ++sourceLoadRevision;
    if (specificationId !== previous?.[0] || catalog.workspace.id !== previous?.[1]?.workspace.id || !dbml.value) editing.value = false;
    historyOpen.value = false;
    deleteOpen.value = false;
    error.value = "";
    syncPreviewOpen.value = false;
    syncPreview.value = null;
    sourceMetadataLoading.value = Boolean(specificationId);
    sourceLoadError.value = false;
    dbmlNameOpen.value = undefined;
    if (!specificationId) return;
    try {
      const binding = await workspace.loadSpecificationCodeBinding(specificationId);
      if (binding?.path && revision === sourceLoadRevision) {
        await workspace.loadSpecificationSyncStatus(specificationId).catch(() => null);
        if (revision === sourceLoadRevision) void workspace.loadSpecificationRemoteStatus(specificationId);
      }
    } catch {
      if (revision === sourceLoadRevision) sourceLoadError.value = true;
    } finally {
      if (revision === sourceLoadRevision) sourceMetadataLoading.value = false;
    }
  },
  { immediate: true },
);

watch([() => activeSpecification.value?.id, () => props.catalog.workspace.id, repositoryManaged], ([id, , managed], _previous, onCleanup) => {
  if (!id || !managed) return;
  let active = true;
  let polling = false;
  const timer = setInterval(
    async () => {
      if (polling || syncing.value) return;
      polling = true;
      try {
        const status = await workspace.loadSpecificationSyncStatus(id);
        if (active && status && status.specification.version > (activeSpecification.value?.version ?? 0) && !editing.value) {
          await workspace.refresh();
          if (active) toast(t("specification.syncAutoUpdated", { title: activeSpecification.value?.title ?? "" }), { variant: "success" });
        }
      } catch {
        // A later poll retries transient failures.
      } finally {
        polling = false;
      }
    },
    dbml.value ? 15000 : 60000,
  );
  onCleanup(() => {
    active = false;
    clearInterval(timer);
  });
});

function nameDbml(mode: "rename" | "copy") {
  const specification = activeSpecification.value;
  if (!specification) return;
  dbmlNameOpen.value = mode;
  dbmlCopy.value = undefined;
  dbmlName.value = mode === "copy" ? t("dbml.copyTitle", { name: specification.title }) : specification.title;
  error.value = "";
}

async function saveDbmlName() {
  const specification = activeSpecification.value;
  const mode = dbmlNameOpen.value;
  const title = dbmlName.value.trim();
  if (!specification || !mode || !title || dbmlNaming.value) return;
  dbmlNaming.value = true;
  try {
    if (mode === "rename") {
      const existing = workspace.specificationDraft(specification.id);
      if (workspace.hasUnsavedSpecification(specification.id)) {
        editing.value = true;
        workspace.updateSpecificationDraft(specification.id, { title, content: existing?.content ?? specification.content });
      } else {
        workspace.updateSpecificationDraft(specification.id, { title, content: specification.content });
        if (!(await workspace.saveSpecification(specification.id))) {
          editing.value = true;
        } else {
          await workspace.loadSpecificationRevisions(specification.id).catch(() => {});
        }
      }
    } else {
      const workspaceId = props.catalog.workspace.id;
      const identity = JSON.stringify([workspaceId, specification.id, specification.etag, title]);
      if (dbmlCopy.value?.identity !== identity) dbmlCopy.value = { identity, id: createId("spec") };
      const id = dbmlCopy.value.id;
      await specxApi.createSpecification(workspaceId, { id, serviceId: specification.serviceId, kind: "dbml", title, content: specification.content }, id);
      if (workspace.catalog?.workspace.id !== workspaceId) return;
      await workspace.refresh();
      workspace.openSpecification(id);
    }
    dbmlNameOpen.value = undefined;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("specification.saveFailed");
  } finally {
    dbmlNaming.value = false;
  }
}

function syncAttemptText(result: string) {
  switch (result) {
    case "updated":
      return t("dbml.syncUpdated");
    case "unchanged":
      return t("dbml.syncUnchanged");
    case "invalid_dbml":
      return t("apiError.invalidDbml");
    case "dbml_file_missing":
      return t("apiError.dbmlFileMissing");
    case "dbml_source_changed":
      return t("apiError.dbmlSourceChanged");
    case "repository_sync_failed":
      return t("apiError.repositorySyncFailed");
    default:
      return t("dbml.syncFailed");
  }
}
async function removeSpecification() {
  if (!activeSpecification.value || deleting.value) return;
  deleting.value = true;
  error.value = "";
  try {
    const serviceId = activeSpecification.value.serviceId;
    await workspace.deleteSpecification(activeSpecification.value.id);
    deleteOpen.value = false;
    workspace.openOverview(serviceId);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("specification.deleteFailed");
  } finally {
    deleting.value = false;
  }
}

async function beginSync() {
  const specification = activeSpecification.value;
  if (!specification || !repositoryManaged.value || syncing.value || syncPreviewLoading.value || !canEdit.value) return;
  const revision = sourceLoadRevision;
  syncPreviewLoading.value = true;
  syncPreview.value = null;
  error.value = "";
  try {
    const preview = await workspace.previewSpecificationSync(specification.id);
    if (revision !== sourceLoadRevision) return;
    if (!preview.changed && !dbml.value) {
      toast(t("specification.syncAlreadyLatest"), { variant: "info" });
      await workspace.loadSpecificationRemoteStatus(specification.id);
      return;
    }
    syncPreview.value = preview;
    syncPreviewOpen.value = true;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("specification.syncFailed");
    toast(error.value, { variant: "error", duration: 5000 });
  } finally {
    syncPreviewLoading.value = false;
  }
}

async function applySync() {
  const specification = activeSpecification.value;
  if (!specification || !syncPreview.value || syncing.value || !canEdit.value) return;
  syncing.value = true;
  error.value = "";
  try {
    const result = await workspace.syncSpecification(specification.id, syncPreview.value.previewToken);
    syncPreviewOpen.value = false;
    toast(result.changed ? t("specification.syncUpdatedToast", { commit: result.resolvedCommit.slice(0, 7) }) : t("specification.syncUnchangedToast"), { variant: "success" });
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 412) {
      syncPreviewOpen.value = false;
      syncPreview.value = null;
    }
    if (dbml.value) await workspace.loadSpecificationSyncStatus(specification.id).catch(() => null);
    error.value = cause instanceof Error ? cause.message : t("specification.syncFailed");
    toast(error.value, { variant: "error", duration: 5000 });
  } finally {
    syncing.value = false;
  }
}

/** Repository origin of one spec row, used for overview list badges. */
function specificationOrigin(specificationId: string) {
  return workspace.specificationOriginFor(specificationId);
}

/** Origin is a property, not an action: rare source changes live behind the ⋯ menu. */
const specificationMenuItems = computed<LightDropdownMenuItem[]>(() => {
  if (!activeSpecification.value || !canEdit.value || (dbml.value && workspace.hasUnsavedSpecification(activeSpecification.value.id))) return [];
  if (repositoryManaged.value) {
    return [
      { label: t("specification.changeRefPath"), value: "change-ref", icon: GitBranch, onSelect: () => (specificationCodeBindingOpen.value = true) },
      { label: t("specification.convertToHosted"), value: "convert-hosted", icon: Unlock, onSelect: () => (convertOpen.value = true) },
    ];
  }
  return [
    { label: t("specification.linkRepository"), value: "link-repository", icon: GitBranch, onSelect: () => (specificationCodeBindingOpen.value = true) },
    {
      label: t("service.deleteSpecification"),
      value: "delete",
      icon: Trash2,
      destructive: true,
      separatorBefore: true,
      onSelect: () => (deleteOpen.value = true),
    },
  ];
});

/** Detaches the repository origin while keeping content and revision history. */
async function convertToHosted() {
  const specification = activeSpecification.value;
  if (!specification || converting.value || !canEdit.value) return;
  converting.value = true;
  error.value = "";
  try {
    await workspace.deleteSpecificationCodeBinding(specification.id);
    convertOpen.value = false;
    toast(t("specification.convertToHostedDone", { title: specification.title }), { variant: "success" });
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("specification.convertToHostedFailed");
  } finally {
    converting.value = false;
  }
}
</script>

<template>
  <div v-if="!service" class="panel-empty">
    <h2>{{ t("service.unavailable") }}</h2>
    <p>{{ t("service.unavailableDescription") }}</p>
  </div>
  <div v-else-if="providerPanelComponent && !activeSpecification" class="spec-panel h-full min-h-0 overflow-auto pr-1">
    <component :is="providerPanelComponent" :service-id="props.serviceId" />
  </div>
  <div v-else-if="activeSpecification" class="spec-panel h-full min-h-0 overflow-auto pr-1" :class="{ 'spec-panel-openapi-operation': targetedView }">
    <header v-if="!editing && !props.tab.operationKey && !targetedView" class="spec-toolbar">
      <div>
        <span class="eyebrow">{{ t("service.specificationHeading") }}</span>
        <h2>{{ activeSpecification.title }}</h2>
        <span class="muted">{{ service.name }} · {{ t("service.updatedAt", { date: formatDate(activeSpecification.updatedAt, locale) }) }} · {{ t("specification.currentVersion", { version: activeSpecification.version }) }}</span>
        <span v-if="!sourceMetadataLoading && !repositoryManaged" class="spec-origin-pill" :title="t('specification.sourceHostedHint')">{{ t("specification.sourceHosted") }}</span>
      </div>
      <div v-if="!editing" class="flex flex-wrap items-center gap-2">
        <span v-if="sourceMetadataLoading" class="text-xs text-muted-foreground">{{ t("common.loading") }}</span>
        <Button v-if="repositoryManaged" size="sm" class="relative" :disabled="!canEdit || syncing || syncPreviewLoading" @click="beginSync">
          <RefreshCw class="h-3.5 w-3.5" :class="syncing || syncPreviewLoading ? 'animate-spin' : undefined" />{{ syncing || syncPreviewLoading ? t("specification.syncing") : t("specification.syncNow") }}
          <span v-if="remoteUpdateAvailable" class="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-primary" aria-hidden="true" />
        </Button>
        <component :is="toolbarActionsComponent" v-if="toolbarActionsComponent" :key="activeSpecification.id" :specification="activeSpecification" :service-id="props.serviceId" :source-metadata-loading="sourceMetadataLoading" :repository-managed="repositoryManaged" />
        <Button v-if="!repositoryManaged" size="sm" :disabled="!canEdit" @click="editing = true"><Edit3 class="h-3.5 w-3.5" />{{ t("service.editSpecification") }}</Button>
        <Button size="sm" variant="outline" :disabled="sourceMetadataLoading" @click="historyOpen = true"><History class="h-3.5 w-3.5" />{{ t("service.specificationHistory") }}</Button>
        <Button v-if="dbml && !repositoryManaged && canWriteDbml" size="sm" variant="outline" :disabled="!canEdit" @click="nameDbml('rename')">{{ t("dbml.rename") }}</Button>
        <Button v-if="dbml && canWriteDbml" size="sm" variant="outline" @click="nameDbml('copy')">{{ t("dbml.copy") }}</Button>
        <Button v-if="dbml" size="sm" variant="outline" @click="exportDbml(activeSpecification.title, activeSpecification.content)">{{ t("dbml.download") }}</Button>
        <LightDropdownMenu
          v-if="specificationMenuItems.length"
          :items="specificationMenuItems"
          :trigger-icon="EllipsisVertical"
          :show-trigger-label="false"
          :show-chevron="false"
          check-position="none"
          :match-trigger-width="false"
          align="end"
          :aria-label="t('specification.moreActions')"
          :trigger-title="t('specification.moreActions')"
          trigger-class="flex size-8 items-center justify-center rounded-md border border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50 aria-expanded:bg-muted aria-expanded:text-foreground"
        />
      </div>
    </header>
    <div v-if="repositoryManaged" class="mb-4 flex items-start gap-3 rounded-md border border-primary/30 bg-primary/5 p-3 text-sm">
      <GitBranch class="mt-0.5 h-4 w-4 shrink-0 text-primary" />
      <div>
        <strong class="block">{{ t("specification.managedReadOnly") }}</strong>
        <span class="text-xs text-muted-foreground">{{ t("specification.managedReadOnlyDescription") }}</span>
        <span v-if="specificationCodeBinding" class="mt-1 block truncate font-mono text-xs text-muted-foreground">{{ specificationCodeBinding.repository?.displayName }} · {{ specificationCodeBinding.path }} · {{ specificationCodeBinding.refName }}</span>
        <details v-if="dbml && specificationSync?.dbmlAttempts?.length" class="mt-3 text-xs" open>
          <summary class="cursor-pointer">{{ t("dbml.syncAttempts") }}</summary>
          <p class="mt-1 text-muted-foreground">
            {{ t("dbml.lastSuccess") }} · <code>{{ specificationSync.resolvedCommit.slice(0, 12) }}</code> · {{ formatDate(specificationSync.syncedAt, locale) }}
          </p>
          <ul class="mt-2 max-h-32 space-y-1 overflow-auto">
            <li v-for="run in specificationSync.dbmlAttempts" :key="run.startedAt">
              {{ formatDate(run.finishedAt, locale) }} · {{ syncAttemptText(run.result) }} <code v-if="run.resolvedCommit">{{ run.resolvedCommit.slice(0, 12) }}</code>
            </li>
          </ul>
        </details>
        <div class="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-primary/15 pt-2 text-xs text-muted-foreground" role="status">
          <span v-if="remoteUpdateAvailable" class="rounded-full bg-primary/10 px-2 py-0.5 font-medium text-primary">{{ t("specification.remoteUpdateAvailable") }}</span>
          <span v-if="specificationSync && !dbml && (specificationSync.changed || !remoteUpdateAvailable)" class="font-medium text-foreground">{{
            specificationSync.changed ? t("specification.syncUpdated", { commit: specificationSync.resolvedCommit.slice(0, 7) }) : t("specification.syncUnchanged", { commit: specificationSync.resolvedCommit.slice(0, 7) })
          }}</span>
          <span v-if="specificationSync && !dbml" :title="specificationSync.manifestHash">{{ t("specification.syncManifest", { hash: specificationSync.manifestHash.slice(0, 15) }) }}</span>
          <span v-if="specificationSync && !dbml">{{ t("specification.syncLastRun", { date: formatDate(specificationSync.syncedAt, locale) }) }}</span>
          <span v-if="specificationMenuItems.length" class="ml-auto flex shrink-0 items-center gap-3">
            <button type="button" class="text-button" @click="specificationCodeBindingOpen = true">{{ t("specification.changeRefPath") }}</button>
            <button type="button" class="text-button" @click="convertOpen = true">{{ t("specification.convertToHosted") }}</button>
          </span>
        </div>
      </div>
    </div>
    <p v-if="error" role="alert" class="mb-4 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">{{ error }}</p>
    <SpecificationEditor v-if="!dbml && editing && !repositoryManaged && !props.tab.operationKey" :specification="activeSpecification" @close="editing = false" />
    <component :is="viewComponent" v-else-if="viewComponent && viewProps" :key="activeSpecification.id" v-bind="viewProps" @close="editing = false" />
    <SpecificationHistory v-model:open="historyOpen" :specification="activeSpecification" :managed="repositoryManaged" :read-only="dbml && !canWriteDbml" />
    <SpecificationCodeBindingDialog v-model:open="specificationCodeBindingOpen" :specification-id="activeSpecification.id" :service-id="activeSpecification.serviceId" :dbml="dbml" />
    <SyncPreviewDialog v-model:open="syncPreviewOpen" :specification="activeSpecification" :preview="syncPreview" :loading="syncPreviewLoading" :applying="syncing" @apply="applySync" />
    <Dialog
      :open="Boolean(dbmlNameOpen)"
      @update:open="
        (value) => {
          if (!value && !dbmlNaming) dbmlNameOpen = undefined;
        }
      "
    >
      <DialogContent>
        <DialogHeader
          ><DialogTitle>{{ t(dbmlNameOpen === "copy" ? "dbml.copy" : "dbml.rename") }}</DialogTitle></DialogHeader
        >
        <form class="space-y-4" @submit.prevent="saveDbmlName">
          <label class="settings-field">{{ t("specification.title") }}<input v-model="dbmlName" class="settings-input" required /></label>
          <p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>
          <DialogFooter>
            <Button type="button" variant="outline" :disabled="dbmlNaming" @click="dbmlNameOpen = undefined">{{ t("common.cancel") }}</Button>
            <Button type="submit" :disabled="dbmlNaming || !dbmlName.trim()">{{ t("common.save") }}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    <Dialog v-model:open="deleteOpen">
      <DialogContent>
        <DialogHeader
          ><DialogTitle>{{ t("specification.deleteTitle") }}</DialogTitle></DialogHeader
        >
        <p class="text-sm text-muted-foreground">{{ t("specification.confirmDelete", { name: activeSpecification.title }) }}</p>
        <p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>
        <DialogFooter
          ><Button variant="outline" :disabled="deleting" @click="deleteOpen = false">{{ t("common.cancel") }}</Button
          ><Button variant="destructive" :disabled="deleting" @click="removeSpecification"><Trash2 class="h-3.5 w-3.5" />{{ deleting ? t("app.deleting") : t("common.delete") }}</Button></DialogFooter
        >
      </DialogContent>
    </Dialog>
    <Dialog v-model:open="convertOpen">
      <DialogContent>
        <DialogHeader
          ><DialogTitle>{{ t("specification.convertToHostedTitle") }}</DialogTitle></DialogHeader
        >
        <p class="text-sm text-muted-foreground">{{ t("specification.convertToHostedDescription") }}</p>
        <p v-if="specificationCodeBinding" class="rounded-md border border-border bg-muted/30 p-2 font-mono text-xs text-muted-foreground">{{ specificationCodeBinding.repository?.displayName }} · {{ specificationCodeBinding.path }} · {{ specificationCodeBinding.refName }}</p>
        <p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>
        <DialogFooter
          ><Button variant="outline" :disabled="converting" @click="convertOpen = false">{{ t("common.cancel") }}</Button
          ><Button :disabled="converting" @click="convertToHosted"><Unlock class="h-3.5 w-3.5" />{{ converting ? t("common.saving") : t("specification.convertToHosted") }}</Button></DialogFooter
        >
      </DialogContent>
    </Dialog>
  </div>
  <div v-else class="overview-panel h-full overflow-auto pr-1">
    <header class="overview-hero">
      <div>
        <span class="eyebrow">{{ t("service.overview") }}</span>
        <h2>{{ service.name }}</h2>
        <p>{{ service.description || t("service.noDescription") }}</p>
        <div class="service-identity">
          <span
            ><b>{{ t("service.slug") }}</b
            >{{ service.slug }}</span
          ><span
            ><b>{{ t("service.directory") }}</b
            >{{ groupPath(catalog.groups, service.groupId).join(" / ") || t("common.ungrouped") }}</span
          >
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <span v-if="repositoryLoading" class="text-xs text-muted-foreground">{{ t("service.repositoryLoading") }}</span>
        <span v-else-if="repositoryLoadError" class="max-w-48 truncate text-xs text-destructive">{{ repositoryLoadError }}</span>
        <Button v-else-if="serviceRepository" size="sm" variant="outline" class="max-w-64" :title="`${serviceRepository.repository.displayName} · ${serviceRepository.repository.provider}`" @click="codeBindingsOpen = true">
          <CircleCheck class="size-3.5 shrink-0 text-success" aria-hidden="true" />
          <span class="min-w-0 truncate">{{ serviceRepository.repository.displayName }}</span>
          <span class="shrink-0 text-xs text-muted-foreground">{{ serviceRepository.repository.provider }}</span>
        </Button>
        <Button v-else size="sm" variant="outline" @click="codeBindingsOpen = true"><GitBranch class="size-3.5" />{{ t("service.codeBindings") }}</Button>
        <Button size="sm" @click="emit('newSpecification')"><Plus class="size-3.5" />{{ t("service.createSpecification") }}</Button>
      </div>
    </header>
    <section class="content-section">
      <div class="section-heading">
        <div>
          <span class="eyebrow">{{ t("service.specifications") }}</span>
          <h3>
            {{ t("service.specifications") }} <small>{{ specifications.length }}</small>
          </h3>
        </div>
        <button class="text-button" type="button" @click="emit('newSpecification')"><Plus :size="14" />{{ t("service.create") }}</button>
      </div>
      <div v-if="!specifications.length" class="section-empty">
        <FileText :size="22" /><strong>{{ t("service.noSpecifications") }}</strong
        ><span>{{ t("service.addFirstSpecification") }}</span>
      </div>
      <div v-else class="spec-list">
        <button v-for="specification in specifications" :key="specification.id" class="spec-row" @click="emit('openSpecification', specification.id)">
          <FileText :size="17" /><span
            ><strong>{{ specification.title }}</strong
            ><small>{{ specificationKindLabel(specification.kind) }} · {{ t("service.updatedAt", { date: formatDate(specification.updatedAt, locale) }) }}</small></span
          >
          <span
            v-if="specificationOrigin(specification.id)"
            class="spec-origin-badge"
            :title="t('specification.originBadgeTitle', { repository: specificationOrigin(specification.id)!.repository.displayName, ref: specificationOrigin(specification.id)!.refName, path: specificationOrigin(specification.id)!.path })"
          >
            <GitBranch :size="12" aria-hidden="true" />{{ specificationOrigin(specification.id)!.refName }}
          </span>
        </button>
      </div>
    </section>
    <section class="content-section service-facts">
      <span class="eyebrow">{{ t("service.details") }}</span>
      <h3>{{ t("service.details") }}</h3>
      <div class="facts-list">
        <div>
          <span>{{ t("service.lastUpdated") }}</span
          ><strong>{{ formatDate(service.updatedAt, locale) }}</strong>
        </div>
      </div>
      <div class="tag-list">
        <TagBadge v-for="tag in tags" :key="tag!.id" :tag="tag!" />
        <span v-if="!tags.length" class="muted">{{ t("service.noTags") }}</span>
      </div>
    </section>
    <CodeBindingDialog v-model:open="codeBindingsOpen" :service-id="serviceId" />
  </div>
</template>
