import { Braces } from "@lucide/vue";
import { defineAsyncComponent } from "vue";
import OpenApiCodeEditor from "@/components/specifications/openapi/shared/OpenApiCodeEditor.vue";
import OpenApiSpecificationView from "@/components/specifications/openapi/OpenApiSpecificationView.vue";
import OpenApiSpecificationToolbar from "@/components/specifications/openapi/OpenApiSpecificationToolbar.vue";
import OpenApiProviderPanel from "@/components/specifications/openapi/OpenApiProviderPanel.vue";
import { compareOpenApiDocuments } from "./design/openapiDiff";
import { specificationCreationSteps, type SpecificationRevisionDiff, type SpecificationTypeDefinition } from "../definition";
import { isRecord, parseOpenApiContent, type OpenApiObject } from "./contract/openapi";
import { buildOpenApiNavigation } from "./navigation";
import { translate, type MessageKey } from "@/i18n";

function openApiTitle(document: OpenApiObject | null): string {
  const info = document?.info;
  return isRecord(info) && typeof info.title === "string" ? info.title.trim() : "";
}

const DIFF_MESSAGES: Record<string, MessageKey> = {
  operation_removed: "specification.openapiDiffOperationRemoved",
  operation_added: "specification.openapiDiffOperationAdded",
  required_parameter_added: "specification.openapiDiffRequiredParameterAdded",
  required_parameter_removed: "specification.openapiDiffRequiredParameterRemoved",
  parameter_type_changed: "specification.openapiDiffParameterTypeChanged",
  required_request_body_added: "specification.openapiDiffRequiredRequestBodyAdded",
  request_body_now_required: "specification.openapiDiffRequestBodyNowRequired",
  request_body_type_changed: "specification.openapiDiffRequestBodyTypeChanged",
  response_removed: "specification.openapiDiffResponseRemoved",
  response_added: "specification.openapiDiffResponseAdded",
  response_type_changed: "specification.openapiDiffResponseTypeChanged",
  required_response_property_removed: "specification.openapiDiffRequiredResponsePropertyRemoved",
  required_response_property_added: "specification.openapiDiffRequiredResponsePropertyAdded",
  response_property_added: "specification.openapiDiffResponsePropertyAdded",
  schema_removed: "specification.openapiDiffSchemaRemoved",
  schema_added: "specification.openapiDiffSchemaAdded",
  schema_type_changed: "specification.openapiDiffSchemaTypeChanged",
};

/** Compares revisions and translates change codes for the shared history view. */
function compareRevisions(previous: string, current: string): SpecificationRevisionDiff {
  const result = compareOpenApiDocuments(previous, current);
  return {
    impact: result.impact,
    breakingCount: result.breakingCount,
    safeCount: result.safeCount,
    changes: result.changes.map((change) => ({ severity: change.severity, path: change.path, message: translate(DIFF_MESSAGES[change.message] ?? "specification.openapiDiffNoChanges") })),
  };
}

export const openApiSpecification: SpecificationTypeDefinition = {
  kind: "openapi",
  category: "api",
  categoryKey: "specification.categories.api",
  directoryKey: "specification.kinds.openapi",
  titleKey: "specification.types.openapi.title",
  descriptionKey: "specification.types.openapi.description",
  keywordsKey: "specification.types.openapi.keywords",
  icon: Braces,
  enabled: true,
  steps: specificationCreationSteps([
    { id: "title", control: "text", labelKey: "specification.title", required: false },
    { id: "content", control: "code", labelKey: "specification.openapiContent", required: true, defaultValueKey: "specification.defaultOpenapiContent", rows: 18 },
  ]),
  file: {
    extensions: [".json", ".yaml", ".yml"],
    mimeTypes: ["application/json", "application/yaml", "text/yaml"],
    inspect(content, extension) {
      const document = parseOpenApiContent(content);
      const version = document?.openapi;
      if (typeof version !== "string" || !(version.startsWith("3.0.") || version.startsWith("3.1."))) throw new Error("invalid_openapi");
      return { title: openApiTitle(document), format: extension === ".json" ? "json" : "yaml" };
    },
  },
  buildNavigation: buildOpenApiNavigation,
  createRequest: ({ id, serviceId, values }) => ({
    id,
    serviceId,
    kind: "openapi",
    title: values.title?.trim() ?? "",
    content: values.content ?? "",
  }),
  content: {
    editor: { component: OpenApiCodeEditor },
    preview: { component: defineAsyncComponent(() => import("@/components/specifications/openapi/OpenApiPreview.vue")) },
    validate: (content) => Boolean(parseOpenApiContent(content)),
    resolveTitle: (content) => openApiTitle(parseOpenApiContent(content)),
    detectFormat: (content) => (content.trimStart().startsWith("{") ? "json" : "yaml"),
  },
  view: { component: OpenApiSpecificationView },
  providerPanel: { component: OpenApiProviderPanel },
  toolbarActions: OpenApiSpecificationToolbar,
  diff: compareRevisions,
};
