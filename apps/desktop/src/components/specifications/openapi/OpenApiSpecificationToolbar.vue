<script setup lang="ts">
import { computed, ref } from "vue";
import { Plus, Share2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import OpenApiPublicationDialog from "./publishing/OpenApiPublicationDialog.vue";
import OpenApiOperationCreateDialog from "./design/OpenApiOperationCreateDialog.vue";
import { isTauriRuntime } from "@/lib/backend/runtime";
import { translate } from "@/i18n";
import { useWorkspaceStore } from "@/stores/workspace";
import { useOpenApiStore } from "@/stores/specifications/openapi";
import type { Specification } from "@/types/domain";
import type { OpenApiOperationChange } from "@/lib/specifications/openapi/design/openapiOperationEditing";

const props = defineProps<{ specification: Specification; serviceId: string; sourceMetadataLoading: boolean; repositoryManaged: boolean }>();
const workspace = useWorkspaceStore();
const openapi = useOpenApiStore();
const t = translate;
const createOperationOpen = ref(false);
const publicationOpen = ref(false);
const canPublish = computed(() => !isTauriRuntime() && workspace.workspaces.some((item) => item.id === workspace.catalog?.workspace.id && ["owner", "admin"].includes(item.role)));
const provider = computed(() => openapi.openApiProviderFor(props.serviceId));

async function saveOpenApiOperation(content: string, change?: OpenApiOperationChange) {
  if (props.repositoryManaged) return false;
  return openapi.saveOpenApiOperation(props.specification.id, content, change);
}
</script>

<template>
  <template v-if="!props.repositoryManaged">
    <Button size="sm" :disabled="props.sourceMetadataLoading" @click="createOperationOpen = true"><Plus class="h-3.5 w-3.5" />{{ t("specification.openapiCreateOperation") }}</Button>
  </template>
  <Button v-if="canPublish" size="sm" variant="outline" @click="publicationOpen = true"><Share2 class="size-3.5" aria-hidden="true" />{{ t("openapiPublication.manage") }}</Button>
  <OpenApiOperationCreateDialog v-model:open="createOperationOpen" :content="props.specification.content" :editable="!props.sourceMetadataLoading && !props.repositoryManaged" :save-operation="saveOpenApiOperation" />
  <OpenApiPublicationDialog v-if="publicationOpen && canPublish" :key="props.specification.id" :specification="props.specification" :workspace-id="workspace.catalog!.workspace.id" :environments="provider?.environments" @close="publicationOpen = false" />
</template>
