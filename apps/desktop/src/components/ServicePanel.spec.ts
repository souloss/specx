import { flushPromises, mount } from "@vue/test-utils";
import { nextTick, ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import ServicePanel from "./ServicePanel.vue";
import { catalogFixture } from "@/test/catalogFixture";
import type { OpenApiProviderResponse } from "@/types/api";

const mockWorkspace = vi.hoisted(() => ({
  workspaces: [],
  specificationCodeBindingFor: vi.fn(),
  specificationSyncFor: vi.fn(),
  specificationRemoteStatusFor: vi.fn((): unknown => null),
  loadSpecificationCodeBinding: vi.fn(),
  loadSpecificationSyncStatus: vi.fn(async () => null),
  loadSpecificationRemoteStatus: vi.fn(async () => undefined),
  previewSpecificationSync: vi.fn(),
  syncSpecification: vi.fn(),
  deleteSpecification: vi.fn(),
  deleteSpecificationCodeBinding: vi.fn(async () => undefined),
  specificationOriginFor: vi.fn((): unknown => null),
  loadSpecificationOrigins: vi.fn(async () => undefined),
  openOverview: vi.fn(),
  refresh: vi.fn(),
  serviceRepositoryFor: vi.fn(() => null),
  loadServiceRepository: vi.fn(async () => null),
}));

const mockOpenApi = vi.hoisted(() => ({
  openApiProviderFor: vi.fn((): unknown => null),
  loadOpenApiProvider: vi.fn(async (): Promise<unknown> => null),
  saveOpenApiDocument: vi.fn(async () => true),
  saveOpenApiOperation: vi.fn(async () => true),
  openOpenApiModel: vi.fn(),
}));

vi.mock("@/stores/workspace", () => ({
  useWorkspaceStore: () => mockWorkspace,
}));

vi.mock("@/stores/specifications/openapi", () => ({
  useOpenApiStore: () => mockOpenApi,
}));

function managedPanel() {
  const catalog = catalogFixture();
  const binding = {
    id: "binding",
    specificationId: "spec",
    repository: { id: "repo", provider: "github", displayName: "specx/specx", canonicalUrl: "https://github.com/specx/specx" },
    path: "docs/api.md",
    refKind: "branch" as const,
    refName: "main",
    createdAt: "2026-11-07T00:00:00Z",
    updatedAt: "2026-11-07T00:00:00Z",
    etag: '"binding-v1"',
  };
  mockWorkspace.specificationCodeBindingFor.mockReturnValue(binding);
  let syncResult: unknown = null;
  const syncRevision = ref(0);
  mockWorkspace.specificationSyncFor.mockImplementation(() => {
    void syncRevision.value;
    return syncResult;
  });
  mockWorkspace.loadSpecificationCodeBinding.mockResolvedValue(binding);
  const tab = { id: "specification-spec", kind: "specification" as const, serviceId: "svc-a", specificationId: "spec", title: "访问约定" };
  return {
    catalog,
    tab,
    publishSyncResult: (value: unknown) => {
      syncResult = value;
      syncRevision.value += 1;
    },
  };
}

const dialogStubs = {
  MarkdownPreview: { template: "<div />" },
  SpecificationEditor: { template: "<div />" },
  SpecificationHistory: { template: "<div />" },
  SpecificationCodeBindingDialog: { template: "<div />" },
  CodeBindingDialog: { template: "<div />" },
  SyncPreviewDialog: {
    props: ["preview", "applying"],
    template: '<div data-testid="sync-preview">{{ preview ? preview.remoteContent : "pending" }}<button type="button" data-testid="sync-apply" @click="$emit(\'apply\')">apply</button></div>',
  },
  Dialog: { template: "<div><slot /></div>" },
  DialogScrollContent: { template: "<div><slot /></div>" },
  DialogContent: { template: "<div><slot /></div>" },
  DialogFooter: { template: "<div><slot /></div>" },
  DialogHeader: { template: "<div><slot /></div>" },
  DialogTitle: { template: "<div><slot /></div>" },
};

describe("ServicePanel repository-managed specification", () => {
  it("previews remote changes before applying a sync", async () => {
    const { catalog, tab, publishSyncResult } = managedPanel();
    let complete!: (value: unknown) => void;
    const result = {
      specification: { ...catalog.specifications[0], content: "# Synced", contentHash: "sha256:synced", version: 2, etag: '"spec-v2"' },
      resolvedCommit: "a".repeat(40),
      contentHash: "sha256:synced",
      changed: true,
      syncedAt: "2026-11-07T00:00:00Z",
      providerVersion: "git-cli",
      snapshotId: "snapshot-1",
      manifestHash: "sha256:manifest",
    };
    mockWorkspace.previewSpecificationSync.mockResolvedValue({
      previewToken: "reviewed-preview",
      resolvedCommit: "a".repeat(40),
      manifestHash: "sha256:manifest",
      path: "docs/api.md",
      remoteContent: "# Synced",
      remoteContentHash: "sha256:synced",
      currentContentHash: "sha256:old",
      changed: true,
      providerVersion: "git-cli",
    });
    mockWorkspace.syncSpecification.mockImplementationOnce(() =>
      new Promise((resolve) => {
        complete = resolve;
      }).then(() => {
        publishSyncResult(result);
        catalog.specifications[0] = result.specification;
        return result;
      }),
    );

    const wrapper = mount(ServicePanel, {
      props: { catalog, serviceId: "svc-a", tab },
      global: { stubs: dialogStubs },
    });
    await flushPromises();

    const syncButton = () => wrapper.findAll("button").find((button) => button.text().includes("立即同步") || button.text().includes("正在同步"))!;
    expect(syncButton().exists()).toBe(true);
    expect(wrapper.text()).toContain("由仓库托管");
    expect(wrapper.text()).not.toContain("编辑规范");

    // Step 1: clicking sync fetches a preview instead of overwriting directly.
    await syncButton().trigger("click");
    await flushPromises();
    expect(mockWorkspace.previewSpecificationSync).toHaveBeenCalledWith("spec");
    expect(mockWorkspace.syncSpecification).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="sync-preview"]').text()).toContain("# Synced");

    // Step 2: confirming applies the update and shows the synced evidence.
    await wrapper.find('[data-testid="sync-apply"]').trigger("click");
    await nextTick();
    expect(mockWorkspace.syncSpecification).toHaveBeenCalledWith("spec", "reviewed-preview");
    complete(result);
    await flushPromises();
    expect(wrapper.text()).toContain("已从 aaaaaaa 更新");
    expect(wrapper.text()).toContain("最近同步于");
    expect(wrapper.text()).toContain("清单 sha256:manifes");
    wrapper.unmount();
  });

  it("moves origin switching and deletion behind the ⋯ menu", async () => {
    const catalog = catalogFixture();
    mockWorkspace.specificationCodeBindingFor.mockReturnValue(null);
    mockWorkspace.specificationSyncFor.mockReturnValue(null);
    mockWorkspace.loadSpecificationCodeBinding.mockResolvedValue(null);
    const wrapper = mount(ServicePanel, {
      props: {
        catalog,
        serviceId: "svc-a",
        tab: { id: "specification-spec", kind: "specification", serviceId: "svc-a", specificationId: "spec", title: "访问约定" },
      },
      global: { stubs: dialogStubs },
    });
    await flushPromises();

    // Hosted documents show the hosted pill and never a loud bind button.
    expect(wrapper.text()).toContain("SpecX 托管");
    expect(wrapper.find(".spec-toolbar").text()).not.toContain("关联仓库同步");
    expect(wrapper.find(".spec-toolbar").text()).not.toContain("删除规范");

    // Origin switching and deletion live behind the overflow menu instead.
    const moreButton = wrapper.findAll("button").find((button) => button.attributes("aria-label") === "更多操作");
    expect(moreButton).toBeTruthy();
    await moreButton!.trigger("click");
    await nextTick();
    const menuItems = Array.from(document.body.querySelectorAll<HTMLButtonElement>("[role='menuitem']"));
    const labels = menuItems.map((item) => item.textContent?.trim());
    expect(labels).toContain("关联仓库同步");
    const deleteItem = menuItems.find((item) => item.textContent?.includes("删除规范"));
    expect(deleteItem?.className).toContain("destructive");
    wrapper.unmount();
    document.body.innerHTML = "";
  });

  it("reloads source and environment metadata after a catalog refresh while guarding edits", async () => {
    const catalog = catalogFixture();
    catalog.specifications[0] = { ...catalog.specifications[0]!, kind: "openapi", content: JSON.stringify({ openapi: "3.1.0", paths: {} }) };
    const binding = ref<null | { path: string }>(null);
    mockWorkspace.specificationCodeBindingFor.mockImplementation(() => binding.value);
    mockWorkspace.specificationSyncFor.mockReturnValue(null);
    mockWorkspace.loadSpecificationCodeBinding.mockResolvedValue(null);
    const providerState = ref<OpenApiProviderResponse | null>(null);
    mockOpenApi.openApiProviderFor.mockImplementation(() => providerState.value);
    mockOpenApi.loadOpenApiProvider.mockImplementation(async () => {
      providerState.value = {
        serviceId: "svc-a",
        settings: { defaultEnvironmentId: null, defaultServerUrl: "", showOperationId: true, schemaDisplay: "summary", mockEnabled: false, updatedAt: "2026-11-09T00:00:00Z" },
        environments: [],
        specificationCount: 1,
        operationCount: 0,
        tagCount: 0,
      };
      return providerState.value;
    });
    const wrapper = mount(ServicePanel, {
      props: { catalog, serviceId: "svc-a", tab: { id: "specification-spec", kind: "specification", serviceId: "svc-a", specificationId: "spec", title: "API" } },
      global: {
        stubs: { OpenApiPreview: { name: "OpenApiPreview", props: ["editable"], template: '<div data-testid="preview" />' }, SpecificationHistory: true, OpenApiOperationCreateDialog: true, OpenApiPublicationDialog: true, SpecificationCodeBindingDialog: true, CodeBindingDialog: true, Dialog: true },
      },
    });
    await flushPromises();
    const sourceCalls = mockWorkspace.loadSpecificationCodeBinding.mock.calls.length;
    const providerCalls = mockOpenApi.loadOpenApiProvider.mock.calls.length;
    const repositoryCalls = mockWorkspace.loadServiceRepository.mock.calls.length;
    expect(providerCalls).toBeGreaterThan(0);
    expect(wrapper.findComponent({ name: "OpenApiPreview" }).props("editable")).toBe(true);
    let complete!: () => void;
    mockWorkspace.loadSpecificationCodeBinding.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = () => {
            binding.value = {
              path: "api.yaml",
              repository: { id: "repo", provider: "github", displayName: "specx/specx", canonicalUrl: "https://github.com/specx/specx" },
            } as never;
            resolve(binding.value);
          };
        }),
    );
    await wrapper.setProps({ catalog: { ...catalog } });
    expect(mockWorkspace.loadSpecificationCodeBinding).toHaveBeenCalledTimes(sourceCalls + 1);
    expect(mockWorkspace.loadServiceRepository).toHaveBeenCalledWith("svc-a");
    expect(mockWorkspace.loadServiceRepository.mock.calls.length).toBeGreaterThan(repositoryCalls);
    expect(wrapper.findComponent({ name: "OpenApiPreview" }).props("editable")).toBe(false);
    complete();
    await flushPromises();
    expect(wrapper.findComponent({ name: "OpenApiPreview" }).props("editable")).toBe(false);
    expect(wrapper.text()).toContain("由仓库托管");

    // A catalog reload resets the shared provider cache; the provider view reloads it.
    providerState.value = null;
    await flushPromises();
    expect(mockOpenApi.loadOpenApiProvider.mock.calls.length).toBe(providerCalls + 1);
    wrapper.unmount();
  });

  it("keeps whole-specification actions on the root when switching from source editing to an operation", async () => {
    const catalog = catalogFixture();
    catalog.specifications[0] = {
      ...catalog.specifications[0]!,
      kind: "openapi",
      content: JSON.stringify({ openapi: "3.0.3", info: { title: "API", version: "1" }, paths: { "/pets": { get: { responses: { "200": { description: "OK" } } } } } }),
    };
    mockWorkspace.specificationCodeBindingFor.mockReturnValue(null);
    mockWorkspace.specificationSyncFor.mockReturnValue(null);
    mockWorkspace.loadSpecificationCodeBinding.mockResolvedValue(null);
    const tab = { id: "specification-spec", kind: "specification" as const, serviceId: "svc-a", specificationId: "spec", title: "API" };
    const wrapper = mount(ServicePanel, {
      props: { catalog, serviceId: "svc-a", tab },
      global: {
        stubs: {
          OpenApiPreview: { template: '<div data-testid="operation-preview" />' },
          SpecificationEditor: { template: '<div data-testid="source-editor" />' },
          SpecificationHistory: true,
          SpecificationCodeBindingDialog: true,
          CodeBindingDialog: true,
          OpenApiOperationCreateDialog: true,
          OpenApiPublicationDialog: true,
          Dialog: true,
        },
      },
    });
    await flushPromises();
    expect(wrapper.find(".spec-toolbar").exists()).toBe(true);
    expect(wrapper.findAll("button").some((button) => button.attributes("aria-label") === "更多操作")).toBe(true);
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("编辑规范"))!
      .trigger("click");
    expect(wrapper.find('[data-testid="source-editor"]').exists()).toBe(true);

    await wrapper.setProps({ tab: { ...tab, id: "operation-get-pets", title: "GET /pets", operationKey: "GET:/pets" } });
    expect(wrapper.find(".spec-toolbar").exists()).toBe(false);
    expect(wrapper.find('[data-testid="source-editor"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="operation-preview"]').exists()).toBe(true);

    await wrapper.setProps({ tab });
    expect(wrapper.find('[data-testid="source-editor"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("offers ref switching and hosted conversion from the managed banner", async () => {
    const { catalog, tab } = managedPanel();
    const wrapper = mount(ServicePanel, {
      props: { catalog, serviceId: "svc-a", tab },
      global: { stubs: dialogStubs },
    });
    await flushPromises();

    // The managed banner shows the origin and both rare actions inline.
    expect(wrapper.text()).toContain("由仓库托管");
    expect(wrapper.text()).toContain("specx/specx");
    const bannerButtons = wrapper.find('[role="status"]').findAll("button");
    expect(bannerButtons.map((button) => button.text())).toEqual(["更换版本或路径", "转为 SpecX 托管"]);

    // Converting detaches the origin but keeps the document.
    await bannerButtons[1]!.trigger("click");
    await nextTick();
    expect(wrapper.text()).toContain("将解除与代码仓库的关联");
    const confirm = wrapper
      .findAll("button")
      .filter((button) => button.text() === "转为 SpecX 托管")
      .at(-1)!;
    await confirm.trigger("click");
    await flushPromises();
    expect(mockWorkspace.deleteSpecificationCodeBinding).toHaveBeenCalledWith("spec");
    wrapper.unmount();
    document.body.innerHTML = "";
  });
});
