import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useWorkspaceStore } from "@/stores/workspace";
import { useOpenApiStore } from "@/stores/specifications/openapi";
import { specxApi } from "@/lib/backend/client";
import { catalogFixture } from "@/test/catalogFixture";
import { installMemoryStorage } from "@/test/browserStorage";
import type { Catalog } from "@/types/domain";
import { ApiError } from "@/lib/backend/types";

vi.mock("@/lib/backend/client", () => ({
  specxApi: {
    migrationRetry: vi.fn(),
    authCheck: vi.fn(),
    listWorkspaces: vi.fn(),
    loadCatalog: vi.fn(),
    updateSpecification: vi.fn(),
    getOpenApiProvider: vi.fn(),
  },
  toService: (service: Record<string, unknown>) => ({ ...service, groupId: service.groupId ?? "ungrouped", createdAt: service.updatedAt }),
}));

beforeEach(() => {
  installMemoryStorage();
  vi.resetAllMocks();
  setActivePinia(createPinia());
  vi.mocked(specxApi.migrationRetry).mockResolvedValue({ ready: true });
  vi.mocked(specxApi.listWorkspaces).mockResolvedValue({ items: [] });
});

describe("OpenAPI specification store", () => {
  it("saves an operation with the current ETag while preserving an independent full-source draft", async () => {
    const workspace = useWorkspaceStore();
    const openapi = useOpenApiStore();
    workspace.catalog = catalogFixture();
    const specification = workspace.catalog.specifications[0]!;
    specification.kind = "openapi";
    workspace.updateSpecificationDraft("spec", { title: "Unsaved source title", content: "Unsaved full-source content" });
    specification.etag = '"spec-v2"';
    specification.version = 2;
    vi.mocked(specxApi.updateSpecification).mockResolvedValue({ ...specification, content: "Saved operation content", etag: '"spec-v3"', version: 3 });
    await expect(openapi.saveOpenApiOperation("spec", "Saved operation content")).resolves.toBe(true);
    expect(specxApi.updateSpecification).toHaveBeenCalledWith("workspace", "spec", { title: specification.title, content: "Saved operation content" }, '"spec-v2"');
    expect(workspace.catalog.specifications[0]).toMatchObject({ content: "Saved operation content", version: 3, kind: "openapi" });
    expect(workspace.specificationDraft("spec")).toMatchObject({ title: "Unsaved source title", content: "Unsaved full-source content", baseEtag: '"spec-v1"' });
  });

  it("refreshes a concurrent operation change without overwriting its source draft", async () => {
    const workspace = useWorkspaceStore();
    const openapi = useOpenApiStore();
    workspace.catalog = catalogFixture();
    workspace.catalog.specifications[0]!.kind = "openapi";
    workspace.updateSpecificationDraft("spec", { title: "Local source draft", content: "local" });
    vi.mocked(specxApi.updateSpecification).mockRejectedValue(new ApiError("Conflict", 412));
    const remote = catalogFixture();
    remote.specifications[0] = { ...remote.specifications[0]!, kind: "openapi", content: "remote", version: 2, etag: '"spec-v2"' };
    vi.mocked(specxApi.loadCatalog).mockResolvedValue(remote);
    await expect(openapi.saveOpenApiOperation("spec", "operation draft")).rejects.toThrow("设计草稿仍保留");
    expect(workspace.catalog.specifications[0]).toMatchObject({ content: "remote", version: 2 });
    expect(workspace.specificationDraft("spec")).toMatchObject({ title: "Local source draft", content: "local", baseEtag: '"spec-v1"' });
  });

  it("does not put a late operation save into another workspace", async () => {
    const workspace = useWorkspaceStore();
    const openapi = useOpenApiStore();
    workspace.catalog = catalogFixture();
    workspace.catalog.specifications[0]!.kind = "openapi";
    const saved = { ...workspace.catalog.specifications[0]!, content: "saved in original workspace", version: 2 };
    let complete!: (value: typeof saved) => void;
    vi.mocked(specxApi.updateSpecification).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const saving = openapi.saveOpenApiOperation("spec", saved.content);
    workspace.catalog = { ...catalogFixture(), workspace: { id: "another-workspace", name: "Another", tenantName: "Tenant" } };
    complete(saved);
    await expect(saving).resolves.toBe(true);
    expect(workspace.catalog.specifications[0]!.content).not.toBe(saved.content);
  });

  it("opens a newly created API while keeping its specification root tab", async () => {
    const workspace = useWorkspaceStore();
    const openapi = useOpenApiStore();
    workspace.catalog = catalogFixture();
    const specification = workspace.catalog.specifications[0]!;
    specification.kind = "openapi";
    workspace.openSpecification("spec");
    const content = JSON.stringify({ openapi: "3.0.3", info: { title: "API", version: "1" }, paths: { "/orders/{id}": { get: { responses: { "200": { description: "OK" } } } } } });
    vi.mocked(specxApi.updateSpecification).mockResolvedValue({ ...specification, content, version: 2, etag: '"spec-v2"' });
    await openapi.saveOpenApiOperation("spec", content, { key: "GET:/orders/{id}", title: "GET /orders/{id}" });
    expect(workspace.tabs).toHaveLength(2);
    expect(workspace.tabs[0]).toMatchObject({ id: "specification-spec", operationKey: undefined });
    expect(workspace.activeTab).toMatchObject({ operationKey: "GET:/orders/{id}", title: "GET /orders/{id}" });
  });

  it("persists separate model targets and retargets only the renamed model tab", async () => {
    const workspace = useWorkspaceStore();
    const openapi = useOpenApiStore();
    workspace.catalog = catalogFixture();
    const specification = workspace.catalog.specifications[0]!;
    specification.kind = "openapi";
    specification.content = JSON.stringify({ openapi: "3.1.0", components: { schemas: { Pet: { type: "object" }, Other: { type: "string" } } } });
    workspace.openSpecification("spec");
    openapi.openOpenApiModel("spec");
    openapi.openOpenApiModel("spec", "#/components/schemas/Pet");
    openapi.openOpenApiModel("spec", "#/components/schemas/Pet");
    expect(workspace.tabs).toHaveLength(3);
    expect(workspace.activeTab).toMatchObject({ modelRef: "#/components/schemas/Pet", title: "Pet" });
    const next = JSON.stringify({ openapi: "3.1.0", components: { schemas: { PetRecord: { type: "object" }, Other: { type: "string" } } } });
    vi.mocked(specxApi.updateSpecification).mockResolvedValue({ ...specification, content: next, version: 2, etag: '"spec-v2"' });
    await openapi.saveOpenApiDocument("spec", next, { kind: "model", previousReference: "#/components/schemas/Pet", reference: "#/components/schemas/PetRecord", title: "PetRecord" });
    expect(specxApi.updateSpecification).toHaveBeenCalledWith("workspace", "spec", { title: specification.title, content: next }, specification.etag);
    expect(workspace.activeTab).toMatchObject({ modelRef: "#/components/schemas/PetRecord", title: "PetRecord" });
    expect(workspace.tabs[1]).toMatchObject({ modelsDirectory: true, title: "数据模型" });
    vi.mocked(specxApi.loadCatalog).mockResolvedValue(JSON.parse(JSON.stringify(workspace.catalog)) as Catalog);
    await workspace.refresh();
    expect(workspace.activeTab).toMatchObject({ modelRef: "#/components/schemas/PetRecord", title: "PetRecord" });
    openapi.openOpenApiModel("spec", "#/components/schemas/Missing");
    expect(workspace.activeTab?.modelRef).toBe("#/components/schemas/PetRecord");
  });

  it("retargets the active operation tab after an address change and removes a stale duplicate tab", async () => {
    const workspace = useWorkspaceStore();
    const openapi = useOpenApiStore();
    workspace.catalog = catalogFixture();
    const specification = workspace.catalog.specifications[0]!;
    specification.kind = "openapi";
    workspace.openSpecification("spec", "POST:/orders/{orderId}", "Stale destination tab");
    workspace.openSpecification("spec", "GET:/orders/{id}", "GET /orders/{id}");
    const content = JSON.stringify({ openapi: "3.0.3", info: { title: "API", version: "1" }, paths: { "/orders/{orderId}": { post: { responses: { "200": { description: "OK" } } } } } });
    vi.mocked(specxApi.updateSpecification).mockResolvedValue({ ...specification, content, version: 2, etag: '"spec-v2"' });
    await openapi.saveOpenApiOperation("spec", content, { previousKey: "GET:/orders/{id}", key: "POST:/orders/{orderId}", title: "POST /orders/{orderId}" });
    expect(workspace.tabs).toHaveLength(1);
    expect(workspace.activeTab).toMatchObject({ id: "specification-spec-POST%3A%2Forders%2F%7BorderId%7D", operationKey: "POST:/orders/{orderId}", title: "POST /orders/{orderId}" });
  });

  it("keeps the user's current page when an API creation finishes after they navigate away", async () => {
    const workspace = useWorkspaceStore();
    const openapi = useOpenApiStore();
    workspace.catalog = catalogFixture();
    const specification = workspace.catalog.specifications[0]!;
    specification.kind = "openapi";
    workspace.openSpecification("spec");
    const content = JSON.stringify({ openapi: "3.0.3", info: { title: "API", version: "1" }, paths: { "/orders": { get: { responses: { "200": { description: "OK" } } } } } });
    const saved = { ...specification, content, version: 2, etag: '"spec-v2"' };
    let complete!: (value: typeof saved) => void;
    vi.mocked(specxApi.updateSpecification).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const saving = openapi.saveOpenApiOperation("spec", content, { key: "GET:/orders", title: "GET /orders" });
    workspace.openOverview("svc-a");
    complete(saved);
    await saving;
    expect(workspace.activeTab).toMatchObject({ kind: "overview", serviceId: "svc-a" });
    expect(workspace.catalog.specifications[0]!.content).toBe(content);
    expect(workspace.tabs.some((tab) => tab.operationKey === "GET:/orders")).toBe(false);
  });

  it("resets cached providers when the catalog reloads with a different workspace", async () => {
    const workspace = useWorkspaceStore();
    const openapi = useOpenApiStore();
    workspace.catalog = catalogFixture();
    const provider = {
      serviceId: "svc-a",
      settings: { defaultEnvironmentId: null, defaultServerUrl: "", showOperationId: true, schemaDisplay: "summary" as const, mockEnabled: false, updatedAt: "2026-11-09T00:00:00Z" },
      environments: [],
      specificationCount: 1,
      operationCount: 0,
      tagCount: 0,
    };
    vi.mocked(specxApi.getOpenApiProvider).mockResolvedValue(provider);
    await openapi.loadOpenApiProvider("svc-a");
    expect(openapi.openApiProviderFor("svc-a")).toMatchObject({ serviceId: "svc-a", specificationCount: 1 });

    workspace.catalog = { ...catalogFixture(), workspace: { id: "another-workspace", name: "Another", tenantName: "Tenant" } };
    expect(openapi.openApiProviderFor("svc-a")).toBeNull();
  });
});
