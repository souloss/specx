import type { MessageKey } from "@/i18n";
import type { Specification, SpecificationKind } from "@/types/domain";
import type { SpecificationSourceInput } from "@/types/api";
import type { ResourceTreeNode } from "@/types/navigation";
import type { Component } from "vue";

export type SpecificationRequest = {
  id: string;
  serviceId: string;
  title: string;
  content: string;
  kind: SpecificationKind;
  source?: SpecificationSourceInput;
};

export type SpecificationFieldDefinition = {
  id: string;
  control: "text" | "code";
  labelKey: MessageKey;
  required: boolean;
  defaultValueKey?: MessageKey;
  rows?: number;
};

type SpecificationStepDefinition = {
  id: string;
  kind: "type-picker" | "fields" | "review";
  labelKey: MessageKey;
  fields?: readonly SpecificationFieldDefinition[];
  summaryFields?: readonly { id: string; labelKey: MessageKey }[];
};

/**
 * Content capabilities every provider declares for its specification bodies.
 *
 * `editor` is required, and `preview` supports the shared split editor; `validate` gates saves, `resolveTitle` derives a fallback
 * title from the content, and `detectFormat` feeds editor syntax hints.
 */
export type SpecificationContentCapabilities = {
  editor: { component: Component };
  preview?: { component: Component };
  validate?: (content: string) => boolean;
  resolveTitle?: (content: string) => string;
  detectFormat?: (content: string) => "json" | "yaml";
};

/** Revision comparison exposed to the shared history view. */
export type SpecificationRevisionDiff = {
  impact: string;
  breakingCount: number;
  safeCount: number;
  changes: Array<{ severity: "breaking" | "safe"; path: string; message: string }>;
};

/** Target of a specification tab, e.g. one operation or one model entry. */
export type SpecificationViewProps = {
  specification: Specification;
  serviceId: string;
  workspaceId: string;
  operationKey?: string;
  modelRef?: string;
  modelsDirectory?: boolean;
  editable: boolean;
  editing?: boolean;
  sourceMetadataLoading: boolean;
  repositoryManaged: boolean;
};

/**
 * The provider protocol. Generic UI layers (editor, dialogs, panel shell,
 * history) can use these declarations to render provider components.
 */
export type SpecificationTypeDefinition = {
  kind: SpecificationKind;
  category: string;
  categoryKey: MessageKey;
  directoryKey: MessageKey;
  titleKey: MessageKey;
  descriptionKey: MessageKey;
  keywordsKey: MessageKey;
  icon: Component;
  enabled: boolean;
  steps: readonly SpecificationStepDefinition[];
  file: {
    extensions: readonly string[];
    mimeTypes: readonly string[];
    inspect?: (content: string, extension: string) => { title: string; format?: "json" | "yaml" };
  };
  buildNavigation?: (node: ResourceTreeNode, content: string) => ResourceTreeNode;
  createRequest: (draft: { id: string; serviceId: string; values: Record<string, string> }) => SpecificationRequest;
  /** Content editing, previewing, validation, and title resolution slots. */
  content: SpecificationContentCapabilities;
  /** Full page rendered for a specification tab of this provider. */
  view: { component: Component };
  /** Provider-scoped management panel rendered for provider tabs. */
  providerPanel?: { component: Component };
  /** Provider-specific toolbar actions offered on specification tabs. */
  toolbarActions?: Component;
  /** Optional revision diff rendered inside the shared history view. */
  diff?: (previous: string, current: string) => SpecificationRevisionDiff;
};

export function specificationCreationSteps(fields: readonly SpecificationFieldDefinition[]): readonly SpecificationStepDefinition[] {
  return [
    { id: "select-type", kind: "type-picker", labelKey: "specification.step1" },
    { id: "write-content", kind: "fields", labelKey: "specification.step2", fields },
    { id: "review", kind: "review", labelKey: "specification.step3", summaryFields: [{ id: "title", labelKey: "specification.title" }] },
  ];
}
