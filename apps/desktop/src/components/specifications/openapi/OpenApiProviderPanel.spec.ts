import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import OpenApiProviderPanel from "./OpenApiProviderPanel.vue";

const mockOpenApi = vi.hoisted(() => ({
  openApiProviderFor: vi.fn(),
  loadOpenApiProvider: vi.fn(),
  createOpenApiEnvironment: vi.fn(),
  updateOpenApiEnvironment: vi.fn(),
  updateOpenApiSettings: vi.fn(),
  deleteOpenApiEnvironment: vi.fn(),
}));

vi.mock("@/stores/specifications/openapi", () => ({ useOpenApiStore: () => mockOpenApi }));
vi.mock("@/stores/workspace", () => ({ useWorkspaceStore: () => ({ catalog: { workspace: { id: "workspace" } } }) }));

const provider = {
  serviceId: "svc-api",
  settings: { defaultEnvironmentId: null, defaultServerUrl: "", showOperationId: true, schemaDisplay: "summary" as const, mockEnabled: false, updatedAt: "2026-11-09T00:00:00Z" },
  environments: [],
  specificationCount: 2,
  operationCount: 16,
  tagCount: 4,
};

describe("OpenAPI provider overview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockOpenApi.openApiProviderFor.mockReturnValue(provider);
    mockOpenApi.loadOpenApiProvider.mockResolvedValue(provider);
    setActivePinia(createPinia());
  });

  it("loads the provider on mount and summarizes it", async () => {
    const wrapper = mount(OpenApiProviderPanel, {
      props: { serviceId: "svc-api" },
      global: {
        stubs: {
          Dialog: { template: "<div><slot /></div>" },
          DialogContent: { template: "<div><slot /></div>" },
          DialogFooter: { template: "<div><slot /></div>" },
          DialogHeader: { template: "<div><slot /></div>" },
          DialogTitle: { template: "<div><slot /></div>" },
        },
      },
    });
    await flushPromises();

    expect(mockOpenApi.loadOpenApiProvider).toHaveBeenCalledWith("svc-api");
    expect(wrapper.text()).toContain("16");
    expect(wrapper.text()).toContain("4");
  });

  it("creates a labeled environment with variables", async () => {
    const wrapper = mount(OpenApiProviderPanel, {
      props: { serviceId: "svc-api" },
      global: {
        stubs: {
          Dialog: { template: "<div><slot /></div>" },
          DialogContent: { template: "<div><slot /></div>" },
          DialogFooter: { template: "<div><slot /></div>" },
          DialogHeader: { template: "<div><slot /></div>" },
          DialogTitle: { template: "<div><slot /></div>" },
        },
      },
    });
    await flushPromises();

    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("新建环境"))!
      .trigger("click");
    await wrapper.get('[name="environment-name"]').setValue("QA");
    await wrapper.get('[name="environment-base-url"]').setValue("https://qa.example.test");
    const addVariable = wrapper.get('[aria-label="添加变量"]');
    await addVariable.setValue("tenant");
    await addVariable.trigger("keydown.enter");
    await wrapper.get('[name="environment-value-0"]').setValue("demo");
    await wrapper.get("form").trigger("submit");
    await flushPromises();

    expect(mockOpenApi.createOpenApiEnvironment).toHaveBeenCalledWith(
      "svc-api",
      expect.objectContaining({
        name: "QA",
        baseUrl: "https://qa.example.test",
        variables: [expect.objectContaining({ key: "tenant", value: undefined, enabled: true, sensitive: false })],
      }),
    );
  });

  it("keeps Mock controls out of the provider UI even if enabled on the server", () => {
    mockOpenApi.openApiProviderFor.mockReturnValue({ ...provider, settings: { ...provider.settings, mockEnabled: true } });
    const wrapper = mount(OpenApiProviderPanel, { props: { serviceId: "svc-api" } });
    expect(wrapper.find("#openapi-mock-heading").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Mock");
  });
});
