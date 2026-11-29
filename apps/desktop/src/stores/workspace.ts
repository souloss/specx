import { computed, ref, watch } from "vue";
import { defineStore } from "pinia";
import { createId, loadPanelSession } from "../lib/core";
import { specxApi, toService } from "../lib/backend/client";
import { ApiError } from "../lib/backend/types";
import type { WorkspaceResponse } from "../types/api";
import type { Catalog, CodeSource, PanelTab, Service, ServiceCodeBinding, ServiceRepository, Specification, SpecificationRevision } from "../types/domain";
import type { CodeSourceResponse, IntegrationResponse, SecretResponse, ServiceCodeBindingResponse, SpecificationRefKind, SpecificationRemoteStatusResponse, SpecificationSyncResponse } from "../types/api";
import { translate } from "@/i18n";
import { specificationType } from "@/lib/specifications/registry";

export const useWorkspaceStore = defineStore("workspace", () => {
  const authenticated = ref<boolean | null>(null);
  const migrationReady = ref(true);
  const loading = ref(true);
  const error = ref("");
  const workspaces = ref<WorkspaceResponse[]>([]);
  const catalog = ref<Catalog | null>(null);
  const tabs = ref<PanelTab[]>([]);
  const activeTabId = ref("");
  const activeServiceId = ref<string | null>(null);
  const pendingCloseTabId = ref<string | null>(null);
  const draftRevision = ref(0);
  type DraftStatus = "dirty" | "saving" | "saved" | "error" | "conflict";
  type SpecificationDraftState = {
    specificationId: string;
    title: string;
    content: string;
    baseEtag: string;
    baseVersion: number;
    status: DraftStatus;
    error: string;
    remote?: Pick<Specification, "title" | "content" | "version" | "etag" | "updatedAt">;
  };
  const drafts = ref<Record<string, SpecificationDraftState>>({});
  const revisions = ref<Record<string, SpecificationRevision[]>>({});
  const revisionsLoading = ref<Record<string, boolean>>({});
  const codeSources = ref<CodeSource[]>([]);
  const codeBindings = ref<Record<string, ServiceCodeBinding[]>>({});
  const serviceRepositories = ref<Record<string, ServiceRepository | null>>({});
  const specificationCodeBindings = ref<Record<string, import("../types/api").SpecificationCodeBindingResponse | null>>({});
  /** Repository origins for every specification of a service, keyed by service id. */
  const specificationOrigins = ref<Record<string, import("../types/api").SpecificationCodeBindingResponse[]>>({});
  const specificationSyncs = ref<Record<string, SpecificationSyncResponse>>({});
  const specificationRemoteStatuses = ref<Record<string, SpecificationRemoteStatusResponse>>({});
  const secrets = ref<SecretResponse[]>([]);
  const integrations = ref<IntegrationResponse[]>([]);
  const defaultTags = [
    { id: "tag-language-typescript", name: "TypeScript", color: "#3178c6" },
    { id: "tag-language-javascript", name: "JavaScript", color: "#d6b800" },
    { id: "tag-language-rust", name: "Rust", color: "#dea584" },
    { id: "tag-language-python", name: "Python", color: "#3776ab" },
    { id: "tag-framework-vue", name: "Vue", color: "#42b883" },
    { id: "tag-framework-react", name: "React", color: "#149eca" },
    { id: "tag-framework-kubernetes", name: "Kubernetes", color: "#326ce5" },
    { id: "tag-spec-markdown", name: "Markdown", color: "#475569" },
    { id: "tag-spec-api", name: "API", color: "#0891b2" },
  ] as const;
  let loadRevision = 0;
  watch(
    authenticated,
    (value) => {
      if (value === false) loadRevision++;
    },
    { flush: "sync" },
  );

  const activeTab = computed(() => tabs.value.find((tab) => tab.id === activeTabId.value) ?? tabs.value[0]);
  const activeService = computed(() => catalog.value?.services.find((service) => service.id === activeServiceId.value) ?? null);
  watch(activeTabId, (id) => {
    activeServiceId.value = tabs.value.find((tab) => tab.id === id)?.serviceId ?? null;
  });
  watch(
    [tabs, activeTabId],
    () => {
      if (!catalog.value) return;
      try {
        localStorage.setItem(`specx-panel-session-v1:${catalog.value.workspace.id}`, JSON.stringify({ tabs: tabs.value, activeTabId: activeTabId.value }));
      } catch {
        /* Optional browser storage. */
      }
    },
    { deep: true },
  );

  function restorePanelState(next: Catalog) {
    const panel = loadPanelSession(next.workspace.id, next.services, next.specifications);
    tabs.value = panel.tabs;
    activeTabId.value = panel.activeTabId;
    activeServiceId.value = panel.tabs.find((tab) => tab.id === panel.activeTabId)?.serviceId ?? next.services[0]?.id ?? null;
  }

  function draftStorageKey(workspaceId: string) {
    return `specx-specification-drafts-v1:${workspaceId}`;
  }

  function persistDrafts() {
    const workspaceId = catalog.value?.workspace.id;
    if (!workspaceId) return;
    const serializable = Object.fromEntries(Object.entries(drafts.value).map(([id, draft]) => [id, { ...draft, status: draft.status === "saving" ? "dirty" : draft.status }]));
    try {
      localStorage.setItem(draftStorageKey(workspaceId), JSON.stringify(serializable));
    } catch {
      /* Optional browser storage. */
    }
  }

  function restoreDrafts(next: Catalog) {
    let saved: Record<string, Partial<SpecificationDraftState>> = {};
    try {
      const value = JSON.parse(localStorage.getItem(draftStorageKey(next.workspace.id)) ?? "{}");
      if (value && typeof value === "object") saved = value;
    } catch {
      saved = {};
    }
    const nextDrafts: Record<string, SpecificationDraftState> = {};
    for (const specification of next.specifications) {
      const savedDraft = saved[specification.id];
      if (!savedDraft || typeof savedDraft.title !== "string" || typeof savedDraft.content !== "string") continue;
      if (savedDraft.title === specification.title && savedDraft.content === specification.content) continue;
      nextDrafts[specification.id] = {
        specificationId: specification.id,
        title: savedDraft.title,
        content: savedDraft.content,
        baseEtag: typeof savedDraft.baseEtag === "string" ? savedDraft.baseEtag : specification.etag,
        baseVersion: typeof savedDraft.baseVersion === "number" ? savedDraft.baseVersion : specification.version,
        status: "dirty",
        error: "",
      };
    }
    drafts.value = nextDrafts;
    draftRevision.value++;
  }

  async function load(workspaceId?: string) {
    const revision = ++loadRevision;
    const before = catalog.value;
    loading.value = !catalog.value;
    error.value = "";
    try {
      const availableWorkspaces = (await specxApi.listWorkspaces()).items;
      const next = await specxApi.loadCatalog(workspaceId, availableWorkspaces);
      if (revision !== loadRevision) return;
      // A refresh begun before a create response must not erase that new item.
      if (before?.workspace.id === next.workspace.id && catalog.value?.workspace.id === next.workspace.id) {
        const knownGroups = new Set([...before.groups, ...next.groups].map((item) => item.id));
        const knownServices = new Set([...before.services, ...next.services].map((item) => item.id));
        next.groups.push(...catalog.value.groups.filter((item) => !knownGroups.has(item.id)));
        next.services.push(...catalog.value.services.filter((item) => !knownServices.has(item.id)));
      }
      const sameWorkspace = catalog.value?.workspace.id === next.workspace.id;
      const previousTabs = tabs.value.filter((tab) => next.services.some((service) => service.id === tab.serviceId) && (tab.kind !== "specification" || next.specifications.some((specification) => specification.id === tab.specificationId)));
      catalog.value = next;
      workspaces.value = availableWorkspaces;
      codeSources.value = [];
      codeBindings.value = {};
      serviceRepositories.value = {};
      specificationCodeBindings.value = {};
      specificationOrigins.value = {};
      specificationSyncs.value = {};
      specificationRemoteStatuses.value = {};
      secrets.value = [];
      integrations.value = [];
      restoreDrafts(next);
      void ensureDefaultTags();
      if (sameWorkspace) {
        tabs.value = previousTabs.map((tab) => ({
          ...tab,
          title:
            tab.kind === "specification"
              ? tab.operationKey || tab.modelRef || tab.modelsDirectory
                ? tab.title
                : next.specifications.find((item) => item.id === tab.specificationId)!.title
              : tab.kind === "provider" && tab.providerKind
                ? translate(specificationType(tab.providerKind).directoryKey)
                : next.services.find((item) => item.id === tab.serviceId)!.name,
        }));
        if (!tabs.value.some((tab) => tab.id === activeTabId.value)) activeTabId.value = tabs.value[0]?.id ?? "";
        activeServiceId.value = tabs.value.find((tab) => tab.id === activeTabId.value)?.serviceId ?? null;
      } else restorePanelState(next);
    } catch (cause) {
      if (revision !== loadRevision) return;
      error.value = cause instanceof Error ? cause.message : translate("app.loadFailed");
      throw cause;
    } finally {
      if (revision === loadRevision) loading.value = false;
    }
  }

  async function initialize() {
    loading.value = true;
    migrationReady.value = true;
    try {
      const migration = await specxApi.migrationRetry();
      migrationReady.value = migration.ready;
      if (!migration.ready) {
        error.value = translate("app.storageNotReady");
        return;
      }
      const status = await specxApi.authCheck();
      authenticated.value = status.authenticated;
      if (status.authenticated) await load();
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : translate("app.connectionFailed");
    } finally {
      loading.value = false;
    }
  }

  async function login(password: string) {
    await specxApi.login(password);
    authenticated.value = true;
    await load();
  }

  async function refresh(preferredServiceId?: string) {
    const workspaceId = catalog.value?.workspace.id;
    await load(workspaceId);
    if (preferredServiceId && catalog.value?.services.some((service) => service.id === preferredServiceId)) {
      activeServiceId.value = preferredServiceId;
      openOverview(preferredServiceId);
    }
  }

  async function loadCodeSources() {
    const workspaceId = catalog.value?.workspace.id;
    if (!workspaceId) return [];
    const loaded = (await specxApi.listCodeSources(workspaceId)).items;
    codeSources.value = loaded;
    return loaded;
  }

  async function loadCodeBindings(serviceId: string) {
    const workspaceId = catalog.value?.workspace.id;
    if (!workspaceId) return [];
    const loaded = (await specxApi.listCodeBindings(workspaceId, serviceId)).items;
    codeBindings.value = { ...codeBindings.value, [serviceId]: loaded };
    return loaded;
  }

  function bindingsForService(serviceId: string) {
    return codeBindings.value[serviceId] ?? [];
  }

  async function createCodeSource(input: Pick<CodeSourceResponse, "id" | "sourceType" | "provider" | "displayName" | "canonicalKey" | "rootLocator" | "executionScope">) {
    if (!catalog.value) throw new Error(translate("apiError.forbidden"));
    const created = await specxApi.createCodeSource(catalog.value.workspace.id, input);
    codeSources.value = [...codeSources.value, created];
    return created;
  }

  async function deleteCodeSource(source: CodeSource) {
    if (!catalog.value) return;
    await specxApi.deleteCodeSource(catalog.value.workspace.id, source);
    codeSources.value = codeSources.value.filter((item) => item.id !== source.id);
  }

  async function createService(input: { id: string; name: string; description: string; groupId: string | null; tagIds: string[]; repositoryUrl?: string }) {
    if (!catalog.value) throw new Error(translate("apiError.forbidden"));
    const { repositoryUrl, ...serviceInput } = input;
    const created = await specxApi.createService(catalog.value.workspace.id, { ...serviceInput, slug: input.id });
    try {
      if (repositoryUrl?.trim()) await specxApi.linkServiceRepository(catalog.value.workspace.id, created.id, repositoryUrl.trim());
    } finally {
      await refresh(created.id);
    }
    return created;
  }

  async function updateService(service: Service) {
    if (!catalog.value) throw new Error(translate("apiError.forbidden"));
    const updated = toService(await specxApi.updateService(catalog.value.workspace.id, service));
    catalog.value = {
      ...catalog.value,
      services: catalog.value.services.map((item) => (item.id === updated.id ? updated : item)),
    };
    tabs.value = tabs.value.map((tab) => (tab.serviceId === updated.id && tab.kind === "overview" ? { ...tab, title: updated.name } : tab));
    return updated;
  }

  async function createTag(input: { id: string; name: string; color: string }) {
    if (!catalog.value) throw new Error(translate("apiError.forbidden"));
    const created = await specxApi.createTag(catalog.value.workspace.id, input);
    catalog.value = { ...catalog.value, tags: [...catalog.value.tags.filter((tag) => tag.id !== created.id), created] };
    return created;
  }

  async function ensureDefaultTags() {
    if (!catalog.value) return;
    const existing = new Set(catalog.value.tags.map((tag) => tag.id));
    for (const tag of defaultTags) {
      if (existing.has(tag.id)) continue;
      try {
        await createTag(tag);
      } catch {
        // A read-only workspace or another session may already own this default.
      }
    }
  }

  async function createCodeBinding(serviceId: string, input: Pick<ServiceCodeBindingResponse, "id" | "sourceId" | "role" | "entityKind" | "path" | "revisionKind" | "revision">) {
    if (!catalog.value) throw new Error(translate("apiError.forbidden"));
    const created = await specxApi.createCodeBinding(catalog.value.workspace.id, serviceId, input);
    codeBindings.value = { ...codeBindings.value, [serviceId]: [...bindingsForService(serviceId), created] };
    return created;
  }

  async function deleteCodeBinding(binding: ServiceCodeBinding) {
    if (!catalog.value) return;
    await specxApi.deleteCodeBinding(catalog.value.workspace.id, binding);
    codeBindings.value = { ...codeBindings.value, [binding.serviceId]: bindingsForService(binding.serviceId).filter((item) => item.id !== binding.id) };
  }

  async function loadServiceRepository(serviceId: string) {
    const workspaceId = catalog.value?.workspace.id;
    if (!workspaceId) return null;
    try {
      const loaded = await specxApi.getServiceRepository(workspaceId, serviceId);
      serviceRepositories.value = { ...serviceRepositories.value, [serviceId]: loaded };
      return loaded;
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) {
        serviceRepositories.value = { ...serviceRepositories.value, [serviceId]: null };
        return null;
      }
      throw cause;
    }
  }

  function serviceRepositoryFor(serviceId: string) {
    return serviceRepositories.value[serviceId] ?? null;
  }

  async function linkServiceRepository(serviceId: string, repositoryUrl: string) {
    if (!catalog.value) throw new Error(translate("apiError.forbidden"));
    const linked = await specxApi.linkServiceRepository(catalog.value.workspace.id, serviceId, repositoryUrl);
    serviceRepositories.value = { ...serviceRepositories.value, [serviceId]: linked };
    return linked;
  }

  async function unlinkServiceRepository(serviceId: string, etag: string) {
    if (!catalog.value) return;
    await specxApi.unlinkServiceRepository(catalog.value.workspace.id, serviceId, etag);
    serviceRepositories.value = { ...serviceRepositories.value, [serviceId]: null };
    const specificationIds = new Set(catalog.value.specifications.filter((specification) => specification.serviceId === serviceId).map((specification) => specification.id));
    specificationCodeBindings.value = Object.fromEntries(Object.entries(specificationCodeBindings.value).filter(([id]) => !specificationIds.has(id)));
    specificationOrigins.value = Object.fromEntries(Object.entries(specificationOrigins.value).filter(([id]) => id !== serviceId));
    specificationSyncs.value = Object.fromEntries(Object.entries(specificationSyncs.value).filter(([id]) => !specificationIds.has(id)));
  }

  async function loadSpecificationCodeBinding(specificationId: string) {
    const workspaceId = catalog.value?.workspace.id;
    if (!workspaceId) return null;
    try {
      const loaded = await specxApi.getSpecificationCodeBinding(workspaceId, specificationId);
      if (catalog.value?.workspace.id !== workspaceId) return null;
      specificationCodeBindings.value = { ...specificationCodeBindings.value, [specificationId]: loaded };
      return loaded;
    } catch (cause) {
      if (catalog.value?.workspace.id !== workspaceId) return null;
      if (cause instanceof ApiError && cause.status === 404) {
        specificationCodeBindings.value = { ...specificationCodeBindings.value, [specificationId]: null };
        return null;
      }
      throw cause;
    }
  }

  async function loadSpecificationSyncStatus(specificationId: string) {
    const workspaceId = catalog.value?.workspace.id;
    if (!workspaceId) return null;
    try {
      const loaded = await specxApi.getSpecificationSyncStatus(workspaceId, specificationId);
      if (catalog.value?.workspace.id !== workspaceId) return null;
      specificationSyncs.value = { ...specificationSyncs.value, [specificationId]: loaded };
      if (loaded.specification.kind === "dbml" && catalog.value) {
        catalog.value.specifications = catalog.value.specifications.map((item) => (item.id === specificationId && item.etag !== loaded.specification.etag && loaded.specification.version >= item.version ? { ...item, ...loaded.specification } : item));
      }
      return loaded;
    } catch (cause) {
      if (catalog.value?.workspace.id !== workspaceId) return null;
      if (cause instanceof ApiError && cause.status === 404) {
        clearSpecificationSync(specificationId);
        return null;
      }
      throw cause;
    }
  }

  function specificationCodeBindingFor(specificationId: string) {
    return specificationCodeBindings.value[specificationId] ?? null;
  }

  /** Loads the repository origin list for one service; badges render from this snapshot. */
  async function loadSpecificationOrigins(serviceId: string) {
    const workspaceId = catalog.value?.workspace.id;
    if (!workspaceId) return;
    try {
      const page = await specxApi.listSpecificationCodeBindings(workspaceId, serviceId);
      if (catalog.value?.workspace.id === workspaceId) specificationOrigins.value = { ...specificationOrigins.value, [serviceId]: page.items };
    } catch {
      // Origin badges are decorative; keep the previous snapshot on transient failures.
    }
  }

  /** Resolves a specification's repository origin, preferring the fresh per-spec cache. */
  function specificationOriginFor(specificationId: string) {
    const cached = specificationCodeBindings.value[specificationId];
    if (cached !== undefined) return cached;
    for (const items of Object.values(specificationOrigins.value)) {
      const found = items.find((item) => item.specificationId === specificationId);
      if (found) return found;
    }
    return null;
  }

  function specificationSyncFor(specificationId: string) {
    return specificationSyncs.value[specificationId] ?? null;
  }

  function clearSpecificationSync(specificationId: string) {
    if (!specificationSyncs.value[specificationId] && !specificationRemoteStatuses.value[specificationId]) return;
    const next = { ...specificationSyncs.value };
    delete next[specificationId];
    const nextRemote = { ...specificationRemoteStatuses.value };
    delete nextRemote[specificationId];
    specificationSyncs.value = next;
    specificationRemoteStatuses.value = nextRemote;
  }

  async function syncSpecification(specificationId: string, previewToken?: string) {
    if (!catalog.value) throw new Error(translate("apiError.forbidden"));
    const workspaceId = catalog.value.workspace.id;
    const result = await (previewToken ? specxApi.syncSpecification(workspaceId, specificationId, previewToken) : specxApi.syncSpecification(workspaceId, specificationId));
    if (catalog.value?.workspace.id !== workspaceId) return result;
    catalog.value.specifications = catalog.value.specifications.map((item) => (item.id === specificationId ? { ...item, ...result.specification, kind: item.kind } : item));
    specificationSyncs.value = { ...specificationSyncs.value, [specificationId]: result };
    void loadSpecificationRemoteStatus(specificationId);
    return result;
  }

  async function previewSpecificationSync(specificationId: string) {
    if (!catalog.value) throw new Error(translate("apiError.forbidden"));
    return specxApi.previewSpecificationSync(catalog.value.workspace.id, specificationId);
  }

  async function loadSpecificationRemoteStatus(specificationId: string) {
    const workspaceId = catalog.value?.workspace.id;
    if (!workspaceId) return;
    try {
      const status = await specxApi.getSpecificationRemoteStatus(workspaceId, specificationId);
      if (catalog.value?.workspace.id === workspaceId) specificationRemoteStatuses.value = { ...specificationRemoteStatuses.value, [specificationId]: status };
    } catch {
      // Remote probing is best-effort; the panel keeps the last known state.
    }
  }

  function specificationRemoteStatusFor(specificationId: string) {
    return specificationRemoteStatuses.value[specificationId] ?? null;
  }

  function clearSpecificationRemoteStatus(specificationId: string) {
    if (!specificationRemoteStatuses.value[specificationId]) return;
    const next = { ...specificationRemoteStatuses.value };
    delete next[specificationId];
    specificationRemoteStatuses.value = next;
  }

  async function discoverRepositoryFiles(repositoryId: string, refKind: SpecificationRefKind, refName: string) {
    if (!catalog.value) throw new Error(translate("apiError.forbidden"));
    return specxApi.discoverRepositoryFiles(catalog.value.workspace.id, repositoryId, refKind, refName);
  }

  async function discoverRepositoryRefs(repositoryId: string) {
    if (!catalog.value) throw new Error(translate("apiError.forbidden"));
    return specxApi.discoverRepositoryRefs(catalog.value.workspace.id, repositoryId);
  }

  async function loadRepositoryCredentials() {
    const workspaceId = catalog.value?.workspace.id;
    if (!workspaceId) return { secrets: [], integrations: [] };
    const [secretPage, integrationPage] = await Promise.all([specxApi.listSecrets(workspaceId), specxApi.listIntegrations(workspaceId)]);
    secrets.value = secretPage.items;
    integrations.value = integrationPage.items;
    return { secrets: secretPage.items, integrations: integrationPage.items };
  }

  async function saveRepositoryCredential(provider: string, displayName: string, secretName: string, value: string) {
    if (!catalog.value) throw new Error(translate("apiError.forbidden"));
    const workspaceId = catalog.value.workspace.id;
    const existing = integrations.value.find((integration) => integration.provider === provider);
    let secret: SecretResponse;
    if (existing?.secretId) {
      secret = await specxApi.updateSecret(workspaceId, existing.secretId, value);
    } else {
      secret = await specxApi.createSecret(workspaceId, { id: createId("secret"), name: secretName, value });
    }
    const integration = await specxApi.createIntegration(workspaceId, {
      id: existing?.id ?? createId("integration"),
      provider,
      displayName,
      secretId: secret.id,
      permissions: ["repository:read"],
    });
    secrets.value = [...secrets.value.filter((item) => item.id !== secret.id), secret];
    integrations.value = [...integrations.value.filter((item) => item.id !== integration.id && item.provider !== provider), integration];
    return integration;
  }

  async function setSpecificationCodeBinding(specificationId: string, refKind: SpecificationRefKind, refName: string, path: string, expectedCommit?: string) {
    if (!catalog.value) throw new Error(translate("apiError.forbidden"));
    const workspaceId = catalog.value.workspace.id;
    const current = specificationCodeBindingFor(specificationId);
    const specification = catalog.value.specifications.find((item) => item.id === specificationId);
    const options = expectedCommit && specification ? { expectedCommit, specificationEtag: specification.etag } : undefined;
    const saved = await specxApi.setSpecificationCodeBinding(workspaceId, specificationId, refKind, refName, path, current?.etag, options);
    if (catalog.value?.workspace.id !== workspaceId) return saved;
    specificationCodeBindings.value = { ...specificationCodeBindings.value, [specificationId]: saved };
    clearSpecificationSync(specificationId);
    if (options) {
      const status = await loadSpecificationSyncStatus(specificationId).catch(() => null);
      if (status && catalog.value?.workspace.id === workspaceId) {
        catalog.value.specifications = catalog.value.specifications.map((item) => (item.id === specificationId ? { ...item, ...status.specification } : item));
      }
    }
    const serviceId = catalog.value.specifications.find((specification) => specification.id === specificationId)?.serviceId;
    if (serviceId) void loadSpecificationOrigins(serviceId);
    return saved;
  }

  async function deleteSpecificationCodeBinding(specificationId: string) {
    if (!catalog.value) return;
    const current = specificationCodeBindingFor(specificationId);
    if (!current) return;
    const workspaceId = catalog.value.workspace.id;
    const dbml = catalog.value.specifications.find((item) => item.id === specificationId)?.kind === "dbml";
    await specxApi.deleteSpecificationCodeBinding(workspaceId, specificationId, current.etag);
    if (catalog.value?.workspace.id !== workspaceId) return;
    specificationCodeBindings.value = { ...specificationCodeBindings.value, [specificationId]: null };
    if (dbml) await refresh();
    clearSpecificationSync(specificationId);
    const serviceId = catalog.value.specifications.find((specification) => specification.id === specificationId)?.serviceId;
    if (serviceId) void loadSpecificationOrigins(serviceId);
  }

  function specificationDraft(specificationId: string) {
    return drafts.value[specificationId];
  }

  function beginSpecificationEdit(specificationId: string) {
    const specification = catalog.value?.specifications.find((item) => item.id === specificationId);
    if (!specification) return undefined;
    const existing = drafts.value[specificationId];
    if (existing) return existing;
    const draft: SpecificationDraftState = {
      specificationId,
      title: specification.title,
      content: specification.content,
      baseEtag: specification.etag,
      baseVersion: specification.version,
      status: "saved",
      error: "",
    };
    drafts.value = { ...drafts.value, [specificationId]: draft };
    draftRevision.value++;
    persistDrafts();
    return draft;
  }

  function updateSpecificationDraft(specificationId: string, values: { title: string; content: string }) {
    const draft = drafts.value[specificationId] ?? beginSpecificationEdit(specificationId);
    if (!draft) return;
    const specification = catalog.value?.specifications.find((item) => item.id === specificationId);
    const dirty = Boolean(specification && (values.title !== specification.title || values.content !== specification.content));
    drafts.value = {
      ...drafts.value,
      [specificationId]: { ...draft, ...values, status: dirty ? "dirty" : "saved", error: "", remote: undefined },
    };
    draftRevision.value++;
    persistDrafts();
  }

  function hasUnsavedSpecification(specificationId: string) {
    const draft = drafts.value[specificationId];
    return Boolean(draft && (draft.status === "dirty" || draft.status === "error" || draft.status === "conflict"));
  }

  async function saveSpecification(specificationId: string) {
    const catalogValue = catalog.value;
    const draft = drafts.value[specificationId];
    const specification = catalogValue?.specifications.find((item) => item.id === specificationId);
    if (!catalogValue || !draft || !specification || !hasUnsavedSpecification(specificationId)) return true;
    drafts.value = { ...drafts.value, [specificationId]: { ...draft, status: "saving", error: "" } };
    draftRevision.value++;
    persistDrafts();
    try {
      const saved = await specxApi.updateSpecification(catalogValue.workspace.id, specificationId, { title: draft.title.trim(), content: draft.content }, draft.baseEtag);
      catalogValue.specifications = catalogValue.specifications.map((item) => (item.id === specificationId ? { ...item, ...saved, kind: item.kind } : item));
      tabs.value = tabs.value.map((tab) => (tab.specificationId === specificationId && !tab.operationKey && !tab.modelRef && !tab.modelsDirectory ? { ...tab, title: saved.title } : tab));
      delete drafts.value[specificationId];
      drafts.value = { ...drafts.value };
      draftRevision.value++;
      persistDrafts();
      return true;
    } catch (cause) {
      const status = cause && typeof cause === "object" && "status" in cause ? Number(cause.status) : 0;
      if (status === 412) {
        try {
          await refresh();
        } catch {
          /* Preserve the local draft even when the conflict refresh fails. */
        }
        const remote = catalog.value?.specifications.find((item) => item.id === specificationId);
        drafts.value = {
          ...drafts.value,
          [specificationId]: { ...draft, status: "conflict", error: "", remote: remote ? { title: remote.title, content: remote.content, version: remote.version, etag: remote.etag, updatedAt: remote.updatedAt } : undefined },
        };
      } else {
        drafts.value = { ...drafts.value, [specificationId]: { ...draft, status: "error", error: cause instanceof Error ? cause.message : translate("specification.saveFailed") } };
      }
      draftRevision.value++;
      persistDrafts();
      return false;
    }
  }

  function rebaseSpecificationDraft(specificationId: string) {
    const draft = drafts.value[specificationId];
    if (!draft?.remote || draft.status !== "conflict") return;
    drafts.value = {
      ...drafts.value,
      [specificationId]: { ...draft, baseEtag: draft.remote.etag, baseVersion: draft.remote.version, status: "dirty", remote: undefined },
    };
    draftRevision.value++;
    persistDrafts();
  }

  function discardSpecificationDraft(specificationId: string) {
    delete drafts.value[specificationId];
    drafts.value = { ...drafts.value };
    draftRevision.value++;
    persistDrafts();
  }

  async function loadSpecificationRevisions(specificationId: string) {
    const workspaceId = catalog.value?.workspace.id;
    if (!workspaceId) return [];
    revisionsLoading.value = { ...revisionsLoading.value, [specificationId]: true };
    try {
      const page = await specxApi.listSpecificationRevisions(workspaceId, specificationId);
      revisions.value = { ...revisions.value, [specificationId]: page.items };
      return page.items;
    } finally {
      revisionsLoading.value = { ...revisionsLoading.value, [specificationId]: false };
    }
  }

  function specificationRevisions(specificationId: string) {
    return revisions.value[specificationId] ?? [];
  }

  function specificationRevisionsLoading(specificationId: string) {
    return revisionsLoading.value[specificationId] ?? false;
  }

  async function restoreSpecificationRevision(specificationId: string, version: number) {
    const catalogValue = catalog.value;
    const specification = catalogValue?.specifications.find((item) => item.id === specificationId);
    if (!catalogValue || !specification) return false;
    const restored = await specxApi.restoreSpecificationRevision(catalogValue.workspace.id, specificationId, version, specification.etag);
    catalogValue.specifications = catalogValue.specifications.map((item) => (item.id === specificationId ? { ...item, ...restored, kind: item.kind } : item));
    delete drafts.value[specificationId];
    drafts.value = { ...drafts.value };
    draftRevision.value++;
    persistDrafts();
    await loadSpecificationRevisions(specificationId);
    return true;
  }

  async function deleteSpecification(specificationId: string) {
    const catalogValue = catalog.value;
    const specification = catalogValue?.specifications.find((item) => item.id === specificationId);
    if (!catalogValue || !specification) return false;
    await specxApi.deleteSpecification(catalogValue.workspace.id, specificationId, specification.etag);
    catalogValue.specifications = catalogValue.specifications.filter((item) => item.id !== specificationId);
    delete drafts.value[specificationId];
    delete revisions.value[specificationId];
    drafts.value = { ...drafts.value };
    revisions.value = { ...revisions.value };
    draftRevision.value++;
    persistDrafts();
    for (const tab of tabs.value.filter((item) => item.specificationId === specificationId)) closeTab(tab.id, true);
    return true;
  }

  function selectService(serviceId: string) {
    activeServiceId.value = serviceId;
    openOverview(serviceId);
  }

  function openOverview(serviceId: string) {
    const id = `overview-${serviceId}`;
    if (!tabs.value.some((tab) => tab.id === id)) {
      const service = catalog.value?.services.find((item) => item.id === serviceId);
      tabs.value.push({ id, kind: "overview", serviceId, title: service?.name ?? translate("service.overview") });
    }
    activeTabId.value = id;
  }

  function openSpecification(specificationId: string, operationKey?: string, operationTitle?: string) {
    const specification = catalog.value?.specifications.find((item) => item.id === specificationId);
    if (!specification) return;
    const id = `specification-${specification.id}${operationKey ? `-${encodeURIComponent(operationKey)}` : ""}`;
    if (!tabs.value.some((tab) => tab.id === id)) {
      tabs.value.push({ id, kind: "specification", serviceId: specification.serviceId, specificationId, operationKey, title: operationTitle ?? specification.title });
    }
    activeServiceId.value = specification.serviceId;
    activeTabId.value = id;
  }

  function openProvider(serviceId: string, providerKind: Specification["kind"]) {
    const id = `provider-${serviceId}-${providerKind}`;
    const title = translate(specificationType(providerKind).directoryKey);
    if (!tabs.value.some((tab) => tab.id === id)) tabs.value.push({ id, kind: "provider", serviceId, providerKind, title });
    activeServiceId.value = serviceId;
    activeTabId.value = id;
  }

  function closeTab(id: string, force = false) {
    const tab = tabs.value.find((item) => item.id === id);
    if (!force && tab?.specificationId && hasUnsavedSpecification(tab.specificationId)) {
      pendingCloseTabId.value = id;
      return false;
    }
    const index = tabs.value.findIndex((tab) => tab.id === id);
    tabs.value = tabs.value.filter((tab) => tab.id !== id);
    if (activeTabId.value === id) activeTabId.value = tabs.value[Math.max(0, index - 1)]?.id ?? "";
    if (pendingCloseTabId.value === id) pendingCloseTabId.value = null;
    return true;
  }

  async function resolvePendingClose(action: "save" | "discard" | "cancel") {
    const id = pendingCloseTabId.value;
    if (!id) return false;
    if (action === "cancel") {
      pendingCloseTabId.value = null;
      return false;
    }
    const tab = tabs.value.find((item) => item.id === id);
    if (action === "save" && tab?.specificationId && !(await saveSpecification(tab.specificationId))) return false;
    if (action === "discard" && tab?.specificationId) discardSpecificationDraft(tab.specificationId);
    return closeTab(id, true);
  }

  return {
    authenticated,
    migrationReady,
    loading,
    error,
    workspaces,
    catalog,
    tabs,
    activeTabId,
    activeServiceId,
    activeTab,
    activeService,
    initialize,
    login,
    load,
    refresh,
    codeSources,
    codeBindings,
    loadCodeSources,
    loadCodeBindings,
    bindingsForService,
    createCodeSource,
    createService,
    updateService,
    createTag,
    ensureDefaultTags,
    deleteCodeSource,
    createCodeBinding,
    deleteCodeBinding,
    serviceRepositories,
    loadServiceRepository,
    serviceRepositoryFor,
    loadSpecificationOrigins,
    specificationOriginFor,
    specificationOrigins,
    linkServiceRepository,
    unlinkServiceRepository,
    specificationCodeBindings,
    loadSpecificationCodeBinding,
    loadSpecificationSyncStatus,
    specificationCodeBindingFor,
    specificationSyncs,
    specificationSyncFor,
    specificationRemoteStatuses,
    specificationRemoteStatusFor,
    loadSpecificationRemoteStatus,
    clearSpecificationRemoteStatus,
    previewSpecificationSync,
    syncSpecification,
    discoverRepositoryFiles,
    discoverRepositoryRefs,
    secrets,
    integrations,
    loadRepositoryCredentials,
    saveRepositoryCredential,
    setSpecificationCodeBinding,
    deleteSpecificationCodeBinding,
    selectService,
    openOverview,
    openProvider,
    openSpecification,
    closeTab,
    pendingCloseTabId,
    resolvePendingClose,
    specificationDraft,
    beginSpecificationEdit,
    updateSpecificationDraft,
    hasUnsavedSpecification,
    saveSpecification,
    discardSpecificationDraft,
    rebaseSpecificationDraft,
    specificationRevisions,
    specificationRevisionsLoading,
    loadSpecificationRevisions,
    restoreSpecificationRevision,
    deleteSpecification,
  };
});
