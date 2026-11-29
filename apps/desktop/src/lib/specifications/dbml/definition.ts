import { defineAsyncComponent } from "vue";
import { Database } from "@lucide/vue";
import { specificationCreationSteps, type SpecificationTypeDefinition } from "../definition";

export const emptyDbml = "Project database {\n  database_type: 'PostgreSQL'\n}\n";
export const exampleDbml =
  emptyDbml +
  ["\nTable customers {", "  id bigint [pk]", "  email varchar(255) [not null, unique]", "}", "", "Table orders {", "  id bigint [pk]", "  customer_id bigint [not null]", "  total decimal(12,2)", "  indexes {", "    customer_id", "  }", "}", "", "Ref: orders.customer_id > customers.id", ""].join(
    "\n",
  );

export const dbmlSpecification: SpecificationTypeDefinition = {
  kind: "dbml",
  category: "database",
  categoryKey: "specification.categories.database",
  directoryKey: "specification.kinds.dbml",
  titleKey: "dbml.title",
  descriptionKey: "dbml.description",
  keywordsKey: "dbml.keywords",
  icon: Database,
  enabled: true,
  steps: specificationCreationSteps([
    { id: "title", control: "text", labelKey: "specification.title", required: true },
    { id: "content", control: "code", labelKey: "dbml.content", required: true, rows: 10 },
  ]),
  content: {
    editor: { component: defineAsyncComponent(() => import("@/components/specifications/dbml/DbmlCodeEditor.vue")) },
  },
  view: { component: defineAsyncComponent(() => import("@/components/specifications/dbml/DbmlWorkbench.vue")) },
  file: { extensions: [".dbml"], mimeTypes: [] },
  createRequest: ({ id, serviceId, values }) => ({ id, serviceId, kind: "dbml", title: values.title?.trim() ?? "", content: values.content ?? "" }),
};
