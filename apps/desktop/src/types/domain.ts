export type Group = { id: string; name: string; parentId: string | null; position?: number };
export type Tag = { id: string; name: string; color: string };
/** Single source of truth for provider kinds; derive types from this list. */
export const SPECIFICATION_KINDS = ["markdown", "openapi", "dbml"] as const;
export type SpecificationKind = (typeof SPECIFICATION_KINDS)[number];

export function isSpecificationKind(value: unknown): value is SpecificationKind {
  return typeof value === "string" && (SPECIFICATION_KINDS as readonly string[]).includes(value);
}
export type Specification = {
  id: string;
  serviceId: string;
  title: string;
  kind: SpecificationKind;
  content: string;
  version: number;
  contentHash: string;
  updatedAt: string;
  etag: string;
};
export type SpecificationRevision = {
  specificationId: string;
  version: number;
  content: string;
  contentHash: string;
  createdBy: string;
  createdAt: string;
};
export type Service = {
  id: string;
  name: string;
  slug: string;
  description: string;
  groupId: string;
  tagIds: string[];
  updatedAt: string;
  createdAt: string;
  etag?: string;
  archived?: boolean;
};
export type CodeSource = import("./api").CodeSourceResponse;
export type ServiceCodeBinding = import("./api").ServiceCodeBindingResponse;
export type ServiceRepository = import("./api").ServiceRepositoryResponse;
export type Workspace = { id: string; name: string; tenantName: string };
export type Catalog = {
  workspace: Workspace;
  groups: Group[];
  tags: Tag[];
  services: Service[];
  specifications: Specification[];
};

export type PanelTab = {
  id: string;
  kind: "overview" | "provider" | "specification";
  serviceId: string;
  specificationId?: string;
  providerKind?: SpecificationKind;
  operationKey?: string;
  modelRef?: string;
  modelsDirectory?: boolean;
  title: string;
};
