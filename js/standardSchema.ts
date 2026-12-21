/**
 * Support for a resource schema written with a schema library (Zod, Valibot, ArkType, ...)
 * instead of a JSON schema.
 *
 * sri4node does not depend on such a library: it accepts any schema that implements
 * Standard JSON Schema (https://standardschema.dev), e.g. a Zod 4 schema (zod >= 4.2).
 * The schema is converted to a JSON schema once, when the resource is defined: sri4node keeps
 * validating with ajv (same error messages as before), the /schema route and the OpenAPI document
 * show the converted schema, and the types of the resource follow from the schema.
 *
 * Refinements and transformations (e.g. zod's .refine() and .transform()) can not be expressed in
 * a JSON schema: they are not applied.
 */
import type { JSONSchema4 } from "json-schema";
import type { TResourceDefinition } from "./typeDefinitions";

/**
 * A schema that implements Standard JSON Schema (v1), e.g. a Zod 4 schema.
 * (Structurally the same as StandardJSONSchemaV1, so sri4node needs no schema library.)
 */
export interface TStandardJSONSchema<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
    readonly jsonSchema: {
      readonly input: (options: {
        readonly target: string;
        readonly libraryOptions?: Record<string, unknown>;
      }) => Record<string, unknown>;
      readonly output: (options: {
        readonly target: string;
        readonly libraryOptions?: Record<string, unknown>;
      }) => Record<string, unknown>;
    };
  };
}

/** The type of the data a schema accepts (e.g. z.input<typeof schema>) */
export type TInferInput<S extends TStandardJSONSchema> = NonNullable<
  S["~standard"]["types"]
>["input"];

/** Whether the value is a schema that implements Standard JSON Schema */
export function isStandardJSONSchema(value: unknown): value is TStandardJSONSchema {
  const standard = (value as TStandardJSONSchema | null | undefined)?.["~standard"];
  return (
    typeof standard === "object" &&
    standard !== null &&
    typeof standard.jsonSchema?.input === "function"
  );
}

/**
 * Converts a Standard JSON Schema to the JSON schema sri4node validates with.
 * The input schema is used (what a client sends): it does not forbid additional properties
 * like $$meta. The target is draft-07, the default draft of ajv.
 */
export function standardSchemaToJsonSchema(schema: TStandardJSONSchema): JSONSchema4 {
  const vendor = schema["~standard"].vendor;
  let converted: Record<string, unknown>;
  try {
    converted = schema["~standard"].jsonSchema.input({ target: "draft-07" });
  } catch (err) {
    throw new Error(
      `The ${vendor} schema can not be converted to a JSON schema: ${(err as Error).message}`,
    );
  }
  const { $schema: _dialect, ...jsonSchema } = converted;
  return jsonSchema as JSONSchema4;
}

/**
 * A resource definition with a schema of a schema library (e.g. Zod) instead of a JSON schema.
 * The hooks get the type of the schema.
 */
export type TResourceDefinitionWithStandardSchema<S extends TStandardJSONSchema> = Omit<
  TResourceDefinition<TInferInput<S>>,
  "schema"
> & { schema: S };

/**
 * Defines a resource with a schema of a schema library (anything that implements
 * Standard JSON Schema, e.g. Zod 4): the types of the hooks follow from the schema, and the
 * schema is converted to the JSON schema sri4node uses.
 *
 * @example
 * const personSchema = z.object({ key: z.guid(), firstname: z.string() });
 * const persons = sri4node.defineResource({
 *   type: "/persons",
 *   metaType: "PERSON",
 *   schema: personSchema,
 *   beforeInsert: [async (tx, sriRequest, elements) => {
 *     elements.forEach(({ incoming }) => incoming.firstname.trim()); // incoming is typed
 *   }],
 * });
 */
export function defineResource<S extends TStandardJSONSchema>(
  definition: TResourceDefinitionWithStandardSchema<S>,
): TResourceDefinition {
  return {
    ...definition,
    schema: standardSchemaToJsonSchema(definition.schema),
  } as TResourceDefinition;
}

/**
 * Converts the schema of a resource that was given a Standard JSON Schema directly
 * (without defineResource, e.g. from JavaScript). Changes the resource itself.
 */
export function convertStandardSchemaOfResource(mapping: { schema: unknown }): void {
  if (isStandardJSONSchema(mapping.schema)) {
    mapping.schema = standardSchemaToJsonSchema(mapping.schema);
  }
}
