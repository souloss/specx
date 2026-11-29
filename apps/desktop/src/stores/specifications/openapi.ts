import { ref, watch } from "vue";
import { defineStore } from "pinia";
import { getOpenApiModels, type OpenApiModelChange } from "@/lib/specifications/openapi/contract/openapiModels";
import { getOpenApiOperations, parseOpenApiContent } from "@/lib/specifications/openapi/contract/openapi";
import { specxApi } from "@/lib/backend/client";
import { ApiError } from "@/lib/backend/types";
import { translate } from "@/i18n";
import type { OpenApiEnvironmentInput, OpenApiProviderResponse, OpenApiSettings } from "@/types/api";
import type { OpenApiOperationChange } from "@/lib/specifications/openapi/design/openapiOperationEditing";
import { useWorkspaceStore } from "@/stores/workspace";

/**
 * OpenAPI provider store: provider-scoped facts (settings, environments) and
 * document-level design saves. Kept out of the generic workspace store so the
 * shared shell stays provider-agnostic; the workspace catalog is accessed
 * through the workspace store instance.
 */
export const useOpenApiStore = defineStore("openapi", () => {
  const workspace = useWorkspaceStore();
  const openapiProviders = ref<Record<string, OpenApiProviderResponse>>({});

  function workspaceId() {
    return workspace.catalog?.workspace.id;
  }

  // A catalog reload replaces the catalog reference; provider projections are
  // reloaded lazily by whoever needs them, so drop the cache at that point.
  watch(
    () => workspace.catalog,
    (next, previous) => {
      if (next !== previous) openapiProviders.value = {};
    },
    { flush: "sync" },
  );

  function reset() {
    openapiProviders.value = {};
  }

  function openApiProviderFor(serviceId: string) {
    return openapiProviders.value[serviceId] ?? null;
  }

  function setProvider(serviceId: string, provider: OpenApiProviderResponse) {
    openapiProviders.value = { ...openapiProviders.value, [serviceId]: provider };
  }

  function patchProvider(id: string, serviceId: string, patch: (current: OpenApiProviderResponse) => Partial<OpenApiProviderResponse>) {
    if (workspaceId() !== id) return;
    const current = openApiProviderFor(serviceId);
    if (current) setProvider(serviceId, { ...current, ...patch(current) });
  }

  function requireWorkspaceId() {
    const id = workspaceId();
    if (!id) throw new Error(translate("apiError.forbidden"));
    return id;
  }

  async function loadOpenApiProvider(serviceId: string) {
    const id = workspaceId();
    if (!id) return null;
    const provider = await specxApi.getOpenApiProvider(id, serviceId);
    if (workspaceId() === id) setProvider(serviceId, provider);
    return provider;
  }

  async function updateOpenApiSettings(serviceId: string, settings: Omit<OpenApiSettings, "updatedAt" | "mockEnabled">) {
    const id = requireWorkspaceId();
    const saved = await specxApi.updateOpenApiSettings(id, serviceId, settings);
    patchProvider(id, serviceId, () => ({ settings: saved }));
    return saved;
  }

  async function enableOpenApiMock(serviceId: string) {
    const id = requireWorkspaceId();
    const result = await specxApi.enableOpenApiMock(id, serviceId);
    patchProvider(id, serviceId, (current) => ({ settings: { ...current.settings, mockEnabled: result.enabled } }));
    return result;
  }

  async function disableOpenApiMock(serviceId: string) {
    const id = workspaceId();
    if (!id) return;
    await specxApi.disableOpenApiMock(id, serviceId);
    patchProvider(id, serviceId, (current) => ({ settings: { ...current.settings, mockEnabled: false } }));
  }

  async function createOpenApiEnvironment(serviceId: string, input: OpenApiEnvironmentInput & { id: string; slug?: string }) {
    const id = requireWorkspaceId();
    const created = await specxApi.createOpenApiEnvironment(id, serviceId, input);
    patchProvider(id, serviceId, (current) => ({ environments: [...current.environments.filter((item) => item.id !== created.id), created] }));
    return created;
  }

  async function updateOpenApiEnvironment(serviceId: string, environmentId: string, input: OpenApiEnvironmentInput & { slug: string }) {
    const id = requireWorkspaceId();
    const updated = await specxApi.updateOpenApiEnvironment(id, serviceId, environmentId, input);
    patchProvider(id, serviceId, (current) => ({ environments: current.environments.map((item) => (item.id === environmentId ? updated : item)) }));
    return updated;
  }

  async function deleteOpenApiEnvironment(serviceId: string, environmentId: string) {
    const id = workspaceId();
    if (!id) return;
    await specxApi.deleteOpenApiEnvironment(id, serviceId, environmentId);
    patchProvider(id, serviceId, (current) => ({
      environments: current.environments.filter((item) => item.id !== environmentId),
      settings: current.settings.defaultEnvironmentId === environmentId ? { ...current.settings, defaultEnvironmentId: null } : current.settings,
    }));
  }

  async function resolveOpenApiEnvironment(serviceId: string, environmentId: string) {
    return specxApi.resolveOpenApiEnvironment(requireWorkspaceId(), serviceId, environmentId);
  }

  async function saveOpenApiDocument(specificationId: string, content: string, change?: OpenApiOperationChange | OpenApiModelChange) {
    const currentCatalog = workspace.catalog;
    const specification = currentCatalog?.specifications.find((item) => item.id === specificationId);
    if (!currentCatalog || !specification || specification.kind !== "openapi") return false;
    const originTabId = workspace.activeTabId;
    // Operation and model design have independent drafts. Do not replace a source editor's
    // draft or borrow its potentially stale base ETag for a different operation.
    try {
      const saved = await specxApi.updateSpecification(currentCatalog.workspace.id, specificationId, { title: specification.title, content }, specification.etag);
      if (workspace.catalog?.workspace.id === currentCatalog.workspace.id) {
        workspace.catalog.specifications = workspace.catalog.specifications.map((item) => (item.id === specificationId && item.version <= saved.version ? { ...item, ...saved, kind: item.kind } : item));
        const current = workspace.catalog.specifications.find((item) => item.id === specificationId);
        if (change && !("kind" in change) && current && getOpenApiOperations(current.content).some((entry) => entry.identityKey === change.key)) {
          const previousTabs = workspace.tabs.filter((tab) => tab.specificationId === specificationId && tab.operationKey === change.previousKey && change.previousKey);
          const nextId = `specification-${specificationId}-${encodeURIComponent(change.key)}`;
          if (previousTabs.length) {
            const previousIds = new Set(previousTabs.map((tab) => tab.id));
            workspace.tabs = workspace.tabs.filter((tab) => tab.id !== nextId || previousIds.has(tab.id)).map((tab) => (previousIds.has(tab.id) ? { ...tab, id: nextId, operationKey: change.key, title: change.title } : tab));
            if (previousIds.has(workspace.activeTabId)) workspace.activeTabId = nextId;
            if (workspace.pendingCloseTabId && previousIds.has(workspace.pendingCloseTabId)) workspace.pendingCloseTabId = nextId;
          } else if (workspace.activeTabId === originTabId) workspace.openSpecification(specificationId, change.key, change.title);
        }
        if (change && "kind" in change && current) {
          const previousId = change.previousReference ? `specification-${specificationId}-model-${encodeURIComponent(change.previousReference)}` : undefined;
          const previous = workspace.tabs.find((tab) => tab.id === previousId);
          if (previous && change.reference) {
            const nextId = `specification-${specificationId}-model-${encodeURIComponent(change.reference)}`;
            workspace.tabs = workspace.tabs.filter((tab) => tab.id !== nextId || tab.id === previousId).map((tab) => (tab.id === previousId ? { ...tab, id: nextId, modelRef: change.reference, title: change.title ?? tab.title } : tab));
            if (workspace.activeTabId === previousId) workspace.activeTabId = nextId;
            if (workspace.pendingCloseTabId === previousId) workspace.pendingCloseTabId = nextId;
          } else if (previous && !change.reference) {
            workspace.closeTab(previous.id, true);
            if (originTabId === previous.id) openOpenApiModel(specificationId);
          } else if (change.reference && workspace.activeTabId === originTabId) openOpenApiModel(specificationId, change.reference);
        }
      }
      return true;
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 412) {
        if (workspace.catalog?.workspace.id === currentCatalog.workspace.id) {
          try {
            await workspace.refresh();
          } catch {
            // Keep the operation's local draft available even if refresh fails.
          }
        }
        throw new Error(translate("specification.openapiDesignConcurrentChange"));
      }
      throw cause;
    }
  }

  function saveOpenApiOperation(specificationId: string, content: string, change?: OpenApiOperationChange) {
    return saveOpenApiDocument(specificationId, content, change);
  }

  function openOpenApiModel(specificationId: string, modelRef?: string) {
    const specification = workspace.catalog?.specifications.find((item) => item.id === specificationId && item.kind === "openapi");
    if (!specification) return;
    const model = modelRef ? getOpenApiModels(parseOpenApiContent(specification.content)).find((item) => item.reference === modelRef) : undefined;
    if (modelRef && !model) return;
    const id = `specification-${specificationId}-model-${modelRef ? encodeURIComponent(modelRef) : "directory"}`;
    if (!workspace.tabs.some((tab) => tab.id === id)) workspace.tabs.push({ id, kind: "specification", serviceId: specification.serviceId, specificationId, modelRef, modelsDirectory: !modelRef, title: model?.name ?? translate("specification.openapiModels.directory") });
    workspace.activeServiceId = specification.serviceId;
    workspace.activeTabId = id;
  }

  return {
    openapiProviders,
    reset,
    loadOpenApiProvider,
    openApiProviderFor,
    updateOpenApiSettings,
    enableOpenApiMock,
    disableOpenApiMock,
    createOpenApiEnvironment,
    updateOpenApiEnvironment,
    deleteOpenApiEnvironment,
    resolveOpenApiEnvironment,
    saveOpenApiDocument,
    saveOpenApiOperation,
    openOpenApiModel,
  };
});
