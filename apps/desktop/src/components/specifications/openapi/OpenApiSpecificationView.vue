<script setup lang="ts">
import { computed, watch } from "vue";
import OpenApiModelsPanel from "./design/OpenApiModelsPanel.vue";
import OpenApiPreview from "./OpenApiPreview.vue";
import { useWorkspaceStore } from "@/stores/workspace";
import { useOpenApiStore } from "@/stores/specifications/openapi";
import type { SpecificationViewProps } from "@/lib/specifications/definition";
import type { OpenApiModelChange } from "@/lib/specifications/openapi/contract/openapiModels";
import type { OpenApiOperationChange } from "@/lib/specifications/openapi/design/openapiOperationEditing";

const props = defineProps<SpecificationViewProps>();
const workspace = useWorkspaceStore();
const openapi = useOpenApiStore();
const provider = computed(() => openapi.openApiProviderFor(props.serviceId));
const modelTarget = computed(() => Boolean(props.modelRef || props.modelsDirectory));
const draftScope = computed(() => JSON.stringify([props.workspaceId, props.specification.id]));

watch(
  () => [props.serviceId, props.workspaceId, provider.value === null] as const,
  () => {
    // Reload lazily: on mount and whenever the shared cache was reset by a
    // catalog reload.
    if (!provider.value) void openapi.loadOpenApiProvider(props.serviceId).catch(() => undefined);
  },
  { immediate: true },
);

function navigateModel(reference?: string) {
  openapi.openOpenApiModel(props.specification.id, reference);
}

function navigateOperation(key: string, title: string) {
  workspace.openSpecification(props.specification.id, key, title);
}

async function saveOpenApiModel(content: string, change?: OpenApiModelChange) {
  if (props.sourceMetadataLoading || props.repositoryManaged) return false;
  return openapi.saveOpenApiDocument(props.specification.id, content, change);
}

async function saveOpenApiOperation(content: string, change?: OpenApiOperationChange) {
  if (props.repositoryManaged) return false;
  return openapi.saveOpenApiOperation(props.specification.id, content, change);
}
</script>

<template>
  <div class="spec-layout" :class="{ 'spec-layout-openapi': true, 'spec-layout-openapi-operation': Boolean(props.operationKey || modelTarget) }">
    <OpenApiModelsPanel
      v-if="modelTarget"
      :key="`${props.specification.id}:${props.modelRef ?? 'models'}`"
      :content="props.specification.content"
      :model-ref="props.modelRef"
      :specification-title="props.specification.title"
      :editable="!props.sourceMetadataLoading && !props.repositoryManaged"
      :draft-scope="draftScope"
      :save-document="saveOpenApiModel"
      :navigate-model="navigateModel"
      :navigate-operation="navigateOperation"
    />
    <OpenApiPreview
      v-else
      :key="props.specification.id"
      :content="props.specification.content"
      :focus-operation-key="props.operationKey"
      :service-id="props.serviceId"
      :environments="provider?.environments ?? []"
      :default-environment-id="provider?.settings.defaultEnvironmentId"
      :default-server-url="provider?.settings.defaultServerUrl"
      :show-operation-id="provider?.settings.showOperationId ?? true"
      :schema-display="provider?.settings.schemaDisplay ?? 'summary'"
      :specification-title="props.specification.title"
      :specification-version="props.specification.version"
      :design-draft-scope="draftScope"
      :editable="!props.sourceMetadataLoading && !props.repositoryManaged"
      :save-operation="saveOpenApiOperation"
      :navigate-model="navigateModel"
    />
  </div>
</template>
