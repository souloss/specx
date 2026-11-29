import { mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import SpecificationEditor from "./SpecificationEditor.vue";
import { useWorkspaceStore } from "@/stores/workspace";
import { catalogFixture } from "@/test/catalogFixture";
import { installMemoryStorage } from "@/test/browserStorage";
import type { Catalog, Specification } from "@/types/domain";

vi.mock("@/lib/backend/client", () => ({
  specxApi: { updateSpecification: vi.fn() },
  toService: (service: Record<string, unknown>) => ({ ...service, groupId: service.groupId ?? "ungrouped", createdAt: service.updatedAt }),
}));

function openapiSpecification(): Specification {
  return {
    id: "spec-openapi",
    serviceId: "svc-a",
    title: "Accounts API",
    kind: "openapi",
    content: "openapi: 3.1.0\ninfo:\n  title: Accounts API\n  version: '1'\npaths: {}\n",
    version: 1,
    contentHash: "sha256:openapi",
    updatedAt: "2026-11-07T00:00:00Z",
    etag: '"spec-v1"',
  };
}

const dialogStubs = {
  Dialog: { template: "<div><slot /></div>" },
  DialogContent: { template: "<div><slot /></div>" },
  DialogFooter: { template: "<div><slot /></div>" },
  DialogHeader: { template: "<div><slot /></div>" },
  DialogTitle: { template: "<div><slot /></div>" },
  OpenApiCodeEditor: { name: "OpenApiCodeEditor", props: ["modelValue", "label"], emits: ["update:modelValue"], template: '<textarea :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />' },
};

function mountEditor(catalog: Catalog, specification: Specification) {
  const workspace = useWorkspaceStore();
  workspace.catalog = catalog;
  return mount(SpecificationEditor, {
    props: { specification },
    global: { stubs: dialogStubs },
  });
}

beforeEach(() => {
  installMemoryStorage();
  setActivePinia(createPinia());
});

describe("SpecificationEditor provider-driven surface", () => {
  it("renders the markdown provider's editor and preview components", () => {
    const catalog = catalogFixture();
    const specification = catalog.specifications[0]!;
    const wrapper = mountEditor(catalog, specification);

    const textarea = wrapper.find("textarea");
    expect(textarea.exists()).toBe(true);
    expect((textarea.element as HTMLTextAreaElement).value).toBe(specification.content);
    expect(wrapper.find(".markdown-preview").exists()).toBe(true);
  });

  it("gates the save button through the provider's content validation", async () => {
    const catalog = catalogFixture();
    const specification = openapiSpecification();
    catalog.specifications = [...catalog.specifications.filter((item) => item.id !== specification.id), specification];
    const wrapper = mountEditor(catalog, specification);

    const saveButton = () => wrapper.findAll("button").find((button) => button.text().includes("保存"))!;
    const contentArea = wrapper.find("textarea");

    // Edit the title: the draft becomes dirty while the content stays valid.
    await wrapper.find("input[name='title']").setValue("Accounts API v2");
    expect(saveButton().attributes("disabled")).toBeUndefined();

    // Broken document content disables saving via the provider's validate slot.
    await contentArea.setValue("{invalid json");
    expect(saveButton().attributes("disabled")).toBeDefined();

    await contentArea.setValue(specification.content);
    expect(saveButton().attributes("disabled")).toBeUndefined();
  });
});
