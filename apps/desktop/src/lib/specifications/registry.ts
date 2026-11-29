import type { SpecificationKind } from "@/types/domain";
import { markdownSpecification } from "./markdown/definition";
import { openApiSpecification } from "./openapi/definition";
import { dbmlSpecification } from "./dbml/definition";
import type { SpecificationTypeDefinition } from "./definition";

export type { SpecificationFieldDefinition, SpecificationRequest, SpecificationTypeDefinition, SpecificationViewProps } from "./definition";

const registeredProviders = new Map<SpecificationKind, SpecificationTypeDefinition>();
const providersList: SpecificationTypeDefinition[] = [];

/**
 * Registers (or replaces) a specification provider. Providers are keyed by
 * their unique specification kind; adding a provider never requires editing
 * generic UI layers, which render purely from the declaration.
 */
export function registerSpecificationProvider(definition: SpecificationTypeDefinition) {
  registeredProviders.set(definition.kind, definition);
  providersList.length = 0;
  providersList.push(...registeredProviders.values());
}

registerSpecificationProvider(markdownSpecification);
registerSpecificationProvider(openApiSpecification);
registerSpecificationProvider(dbmlSpecification);

/** All registered providers in registration order; reflects later registrations. */
export const SPECIFICATION_TYPES: readonly SpecificationTypeDefinition[] = providersList;

/**
 * Resolves the provider for a specification kind. Unknown kinds are a
 * programmer error and raise `capability_unavailable` instead of silently
 * degrading to another provider's behavior.
 */
export function specificationType(kind: SpecificationKind): SpecificationTypeDefinition {
  const definition = registeredProviders.get(kind);
  if (!definition) throw new Error(`capability_unavailable:specification_provider:${kind}`);
  return definition;
}
