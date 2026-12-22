import { assert } from "chai";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { THttpClient } from "./httpClient";
import { convertSchema, generateOpenApiDocument } from "../js/openapi";
import { getListResource } from "../js/listResource";

/** All the $ref values in the document */
function refsOf(node: unknown): string[] {
  if (Array.isArray(node)) {
    return node.flatMap(refsOf);
  }
  if (node !== null && typeof node === "object") {
    return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
      key === "$ref" && typeof value === "string" ? [value] : refsOf(value),
    );
  }
  return [];
}

export default function (httpClient: THttpClient) {
  describe("OpenAPI document", () => {
    let doc: any;

    before(async () => {
      const response = await httpClient.get({ path: "/openapi.json" });
      assert.equal(response.status, 200);
      doc = response.body;
    });

    it("should be an OpenAPI 3.1 document", () => {
      assert.equal(doc.openapi, "3.1.0");
      assert.isString(doc.info.title);
      assert.isString(doc.info.version);
    });

    it("should describe the standard routes of a resource", () => {
      assert.containsAllKeys(doc.paths["/persons"], ["get"]);
      assert.containsAllKeys(doc.paths["/persons/{key}"], ["get", "put", "patch", "delete"]);
      assert.containsAllKeys(doc.paths["/persons/batch"], ["put", "post"]);
      assert.containsAllKeys(doc.paths["/persons/isPartOf"], ["post"]);
      assert.containsAllKeys(doc.paths["/persons/schema"], ["get"]);
      assert.equal(
        doc.paths["/persons/{key}"].put.requestBody.content["application/json"].schema.$ref,
        "#/components/schemas/persons_input",
      );
      const keyParameter = doc.paths["/persons/{key}"].get.parameters.find((p) => p.name === "key");
      assert.equal(keyParameter.in, "path");
      assert.isTrue(keyParameter.required);
    });

    it("should have unique operation ids", () => {
      const ids = Object.values(doc.paths).flatMap((operations: any) =>
        Object.values(operations).map((operation: any) => operation.operationId),
      );
      assert.equal(new Set(ids).size, ids.length);
    });

    it("should document the list parameters and the default filters", () => {
      const names = doc.paths["/persons"].get.parameters.map((p) => p.name);
      assert.includeMembers(names, ["limit", "keyOffset", "orderBy", "expand", "modifiedSince"]);
      // defaultFilters 'basic': only {column} and {column}In, the others in the description
      assert.includeMembers(names, ["firstname", "firstnameIn"]);
      assert.notInclude(names, "firstnameContains");
      const firstname = doc.paths["/persons"].get.parameters.find((p) => p.name === "firstname");
      assert.include(firstname.description, "firstnameContains");
      assert.equal(new Set(names).size, names.length, "a parameter is documented twice");
    });

    it("should use the openApi documentation of a custom route", () => {
      const operation = doc.paths["/persons/{key}/simple"].get;
      assert.equal(operation.summary, "A simple text about one person");
      assert.deepEqual(operation.responses["200"].content["application/json"].schema, {
        type: "string",
      });
    });

    it("should only have references that exist", () => {
      refsOf(doc).forEach((ref) => {
        assert.match(ref, /^#\/components\/schemas\//);
        const name = ref.substring("#/components/schemas/".length);
        assert.property(doc.components.schemas, name, `unresolved reference ${ref}`);
      });
    });

    it("should have component schemas that are valid JSON Schema 2020-12", () => {
      const ajv = new Ajv2020({ strict: false });
      addFormats(ajv);
      Object.entries(doc.components.schemas).forEach(([name, schema]) => {
        ajv.addSchema(schema as object, `#/components/schemas/${name}`);
      });
      Object.keys(doc.components.schemas).forEach((name) => {
        assert.doesNotThrow(() => ajv.getSchema(`#/components/schemas/${name}`), name);
      });
    });

    it("should document every operator of the default filter with defaultFilters 'all'", () => {
      const schema = { type: "object", properties: { key: { type: "string" } } };
      const mapping: any = { type: "/things", schema, query: { defaultFilter: () => undefined } };
      const generate = (defaultFilters: "basic" | "all" | "none") =>
        generateOpenApiDocument({
          resources: [mapping],
          informationSchema: { "/things": { name: { type: "text", element_type: null } } },
          routes: [
            {
              route: "/things",
              verb: "GET",
              func: getListResource,
              config: {} as any,
              mapping,
              streaming: false,
              readOnly: true,
              isBatch: false,
            },
          ],
          schemaWithMeta: () => schema,
          options: { defaultFilters },
        });
      const names = (defaultFilters: "basic" | "all" | "none") =>
        generate(defaultFilters).paths["/things"].get.parameters.map((p) => p.name);
      assert.includeMembers(names("all"), ["name", "nameIn", "nameContains", "nameRegEx"]);
      assert.notInclude(names("basic"), "nameContains");
      assert.notInclude(names("none"), "name");
    });

    it("should document how a client authenticates", () => {
      const schema = { type: "object", properties: { key: { type: "string" } } };
      const mapping: any = { type: "/things", schema };
      const customRoute: any = {
        routePostfix: "/public",
        httpMethods: ["GET"],
        openApi: { summary: "public", security: [] },
      };
      const record = (route: string, extra: any) => ({
        route,
        verb: "GET" as const,
        config: {} as any,
        mapping,
        streaming: false,
        readOnly: true,
        isBatch: false,
        ...extra,
      });
      const generated: any = generateOpenApiDocument({
        resources: [mapping],
        informationSchema: { "/things": {} },
        routes: [
          record("/things", { func: getListResource }),
          record("/things/public", { customRoute }),
        ],
        schemaWithMeta: () => schema,
        options: {
          securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
          security: [{ bearerAuth: [] }],
        },
      });
      assert.deepEqual(generated.components.securitySchemes, {
        bearerAuth: { type: "http", scheme: "bearer" },
      });
      assert.deepEqual(generated.security, [{ bearerAuth: [] }]);
      assert.isUndefined(generated.paths["/things"].get.security, "the top-level one applies");
      assert.deepEqual(generated.paths["/things/public"].get.security, []);
      assert.deepEqual(generated.paths["/health/live"].get.security, []);
      // without securitySchemes, nothing about security
      const without: any = generateOpenApiDocument({
        resources: [mapping],
        informationSchema: { "/things": {} },
        routes: [record("/things", { func: getListResource })],
        schemaWithMeta: () => schema,
        options: {},
      });
      assert.isUndefined(without.security);
      assert.isUndefined(without.components.securitySchemes);
    });

    it("should convert draft-04 schemas", () => {
      const components = {};
      const converted = convertSchema(
        {
          $schema: "http://json-schema.org/draft-04/schema#",
          type: "object",
          definitions: { amount: { type: "number", minimum: 0, exclusiveMinimum: true } },
          properties: {
            id: { type: "string" },
            total: { $ref: "#/definitions/amount" },
            max: { type: "integer", maximum: 10, exclusiveMaximum: false },
          },
        },
        "orders",
        components,
      );
      assert.deepEqual(converted, {
        type: "object",
        properties: {
          id: { type: "string" },
          total: { $ref: "#/components/schemas/orders_amount" },
          max: { type: "integer", maximum: 10 },
        },
      });
      assert.deepEqual(components, { orders_amount: { type: "number", exclusiveMinimum: 0 } });
    });
  });
}
