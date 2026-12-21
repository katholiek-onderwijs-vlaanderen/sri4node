import { assert } from "chai";
import { z } from "zod";
import { THttpClient } from "./httpClient";
import {
  convertStandardSchemaOfResource,
  defineResource,
  isStandardJSONSchema,
  standardSchemaToJsonSchema,
} from "../js/standardSchema";

export default function (httpClient: THttpClient) {
  describe("Resource schema of a schema library (Standard JSON Schema, e.g. Zod)", () => {
    const schema = z
      .object({
        key: z.guid(),
        name: z.string().min(1).describe("the name"),
        age: z.int().gt(0).optional(),
      })
      .meta({ title: "Things" });

    it("should recognize a Standard JSON Schema", () => {
      assert.isTrue(isStandardJSONSchema(schema));
      assert.isFalse(isStandardJSONSchema({ type: "object", properties: {} }));
      assert.isFalse(isStandardJSONSchema(undefined));
    });

    it("should convert it to a JSON schema (the input, draft-07)", () => {
      const jsonSchema = standardSchemaToJsonSchema(schema);
      assert.notProperty(jsonSchema, "$schema");
      assert.notProperty(jsonSchema, "additionalProperties", "$$meta must stay allowed");
      assert.equal(jsonSchema.title, "Things");
      assert.deepEqual(jsonSchema.required, ["key", "name"]);
      assert.deepEqual(jsonSchema.properties?.name, {
        type: "string",
        minLength: 1,
        description: "the name",
      });
      assert.isString(jsonSchema.properties?.key.pattern);
    });

    it("should convert the schema in defineResource, and keep the hooks", () => {
      const resource = defineResource({
        type: "/things",
        metaType: "THING",
        schema,
        afterRead: [
          async (_tx, _sriRequest, elements) => {
            elements.forEach(({ stored }) => {
              // stored is typed by the schema
              const name: string = stored.name;
              // @ts-expect-error 'nonexisting' is not a property of the schema
              const nonexisting = stored.nonexisting;
              return [name, nonexisting];
            });
          },
        ],
      });
      assert.isFalse(isStandardJSONSchema(resource.schema));
      assert.equal(resource.schema.type, "object");
      assert.lengthOf(resource.afterRead ?? [], 1);
    });

    it("should convert a schema that was given without defineResource", () => {
      const resource = { type: "/things", schema: schema as unknown };
      convertStandardSchemaOfResource(resource);
      assert.isFalse(isStandardJSONSchema(resource.schema));
      assert.deepEqual(resource.schema, standardSchemaToJsonSchema(schema));
    });

    it("should serve the converted schema of a resource defined with Zod", async () => {
      const response = await httpClient.get({ path: "/store/products/schema" });
      assert.equal(response.status, 200);
      assert.equal(response.body.title, "A product linked to a package.");
      assert.includeMembers(response.body.required, ["key", "name", "category", "package"]);
      assert.property(response.body.properties, "$$meta");
    });

    it("should validate a resource defined with Zod with ajv (409 with validation errors)", async () => {
      const response = await httpClient.put({
        path: "/store/products/7c2b39d1-0e8f-4f0b-9a1e-2b4c6d8e0f13",
        body: {
          key: "7c2b39d1-0e8f-4f0b-9a1e-2b4c6d8e0f13",
          category: "no name",
          package: { href: "/store/packages/1edb2754-8984-46f0-b2d8-1ea83f4e5f1d" },
        },
        auth: "kevin",
      });
      assert.equal(response.status, 409);
      assert.equal(response.body.errors[0].code, "validation.errors");
    });
  });
}
