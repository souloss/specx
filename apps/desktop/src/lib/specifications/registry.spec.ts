import { describe, expect, it } from "vitest";
import { Braces, Database, FileText } from "@lucide/vue";
import { SPECIFICATION_TYPES, registerSpecificationProvider, specificationType } from "./registry";
import { markdownSpecification } from "./markdown/definition";

describe("specification registry", () => {
  it("describes Markdown as a document with picker, fields, and review steps", () => {
    const markdown = specificationType("markdown");

    expect(SPECIFICATION_TYPES.map((type) => type.kind)).toEqual(["markdown", "openapi", "dbml"]);
    expect(markdown.category).toBe("document");
    expect(markdown.steps.map((step) => step.kind)).toEqual(["type-picker", "fields", "review"]);
    expect(markdown.steps[1]?.fields?.map((field) => field.id)).toEqual(["title", "content"]);
    expect(markdown.steps[2]?.summaryFields?.map((field) => field.id)).toEqual(["title"]);
  });

  it("keeps request mapping pure inside the registered specification type", () => {
    const request = specificationType("markdown").createRequest({
      id: "spec-1",
      serviceId: "service-1",
      values: { title: "  API guide  ", content: "# API" },
    });

    expect(request).toEqual({ id: "spec-1", serviceId: "service-1", kind: "markdown", title: "API guide", content: "# API" });
  });

  it("derives the OpenAPI fallback title through resolveTitle instead of createRequest", () => {
    const openapi = specificationType("openapi");
    const content = "openapi: 3.1.0\ninfo:\n  title: Accounts API\n  version: '1'\npaths: {}\n";

    expect(openapi.createRequest({ id: "spec-openapi", serviceId: "service-1", values: { title: "", content } }).title).toBe("");
    expect(openapi.content.resolveTitle?.(content)).toBe("Accounts API");
    expect(openapi.content.validate?.(content)).toBe(true);
    expect(openapi.content.validate?.("{invalid json")).toBe(false);
  });

  it("preserves DBML source for server-side validation", () => {
    const dbml = specificationType("dbml");
    const content = "Project billing {\n  database_type: 'PostgreSQL'\n}\n\nTable invoices {\n  id integer [pk]\n}\n";

    expect(dbml.createRequest({ id: "spec-dbml", serviceId: "service-1", values: { title: "", content } }).title).toBe("");
    expect(dbml.file.extensions).toContain(".dbml");
    expect(dbml.createRequest({ id: "spec-dbml", serviceId: "service-1", values: { title: "Billing", content } }).content).toBe(content);
  });

  it("publishes a provider icon for every registered specification type", () => {
    expect(specificationType("markdown").icon).toBe(FileText);
    expect(specificationType("openapi").icon).toBe(Braces);
    expect(specificationType("dbml").icon).toBe(Database);
    expect(specificationType("markdown").directoryKey).toBe("specification.kinds.markdown");
    expect(specificationType("openapi").directoryKey).toBe("specification.kinds.openapi");
    expect(specificationType("dbml").directoryKey).toBe("specification.kinds.dbml");
  });

  it("requires every registered provider to declare editor and view components with a unique kind", () => {
    const kinds = new Set(SPECIFICATION_TYPES.map((definition) => definition.kind));

    expect(kinds.size).toBe(SPECIFICATION_TYPES.length);
    for (const definition of SPECIFICATION_TYPES) {
      expect(definition.content.editor.component).toBeTruthy();
      expect(definition.view.component).toBeTruthy();
      expect(definition.steps.length).toBeGreaterThan(0);
      expect(definition.file.extensions.length).toBeGreaterThan(0);
    }
  });

  it("raises capability_unavailable for an unknown provider kind instead of falling back", () => {
    expect(() => specificationType("asciidoc" as "markdown")).toThrow(/capability_unavailable/);
  });

  it("registers additional providers without touching generic call sites", () => {
    const before = SPECIFICATION_TYPES.length;
    const extra = { ...markdownSpecification, kind: "asciidoc" as "markdown" };
    registerSpecificationProvider(extra);

    expect(SPECIFICATION_TYPES).toHaveLength(before + 1);
    expect(specificationType(extra.kind)).toBe(extra);
  });
});
