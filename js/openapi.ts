/**
 * Generates the OpenAPI 3.1 document of an sri4node API from its configuration.
 *
 * sri4node generates its routes itself (from the resources), so the document is generated from
 * the same information: the JSON schemas of the resources, the routes that were registered for
 * them, the columns of their tables (for the filters of the default filter) and the optional
 * openApi documentation of resources and custom routes.
 */
import type { JSONSchema4 } from "json-schema";
import * as regularResource from "./regularResource";
import * as listResource from "./listResource";
import * as batch from "./batch";
import { getFieldBaseType } from "./defaultFilter";
import type {
  TBatchHandlerRecord,
  TInformationSchema,
  TOpenApiConfig,
  TOpenApiOperationDocs,
  TResourceDefinition,
} from "./typeDefinitions";

type TJsonObject = Record<string, any>;

type TOpenApiInput = {
  /** the resources of the configuration */
  resources: TResourceDefinition[];
  informationSchema: TInformationSchema;
  /** the routes sri4node generated for the resources (incl. the custom routes) */
  routes: TBatchHandlerRecord[];
  /** the schema GET /{type}/schema returns (with $$meta) */
  schemaWithMeta: (type: string) => TJsonObject;
  /** the paths of the global batch routes, if enableGlobalBatch */
  globalBatchPath?: string;
  /** sriConfig.description */
  apiDescription?: string;
  options: TOpenApiConfig;
};

const OPENAPI_VERSION = "3.1.0";

/** '/content/items' -> 'content_items' (a valid name for components/schemas) */
const componentName = (type: string) =>
  type
    .replace(/^\//, "")
    .replace(/[^A-Za-z0-9_.-]/g, "_")
    .replace(/^$/, "root");

/** '/persons/:key/simple' -> '/persons/{key}/simple' */
const toOpenApiPath = (route: string) => route.replace(/:([A-Za-z0-9_]+)/g, "{$1}");

/** the names of the path parameters of a route */
const pathParameterNames = (route: string) =>
  Array.from(route.matchAll(/:([A-Za-z0-9_]+)/g), (m) => m[1]);

/** 'GET', '/persons/{key}/simple' -> 'getPersonsKeySimple' */
const operationId = (verb: string, path: string) =>
  verb.toLowerCase() +
  path
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part !== "")
    .map((part) => part[0].toUpperCase() + part.substring(1))
    .join("");

/**
 * Converts a JSON schema of a resource (draft-04, like the schemas of sri4node) to the dialect of
 * OpenAPI 3.1 (JSON Schema 2020-12). The 'definitions' of the schema are moved to
 * components/schemas (with the given prefix), and the references to them follow.
 */
function convertSchema(
  schema: unknown,
  definitionsPrefix: string,
  components: TJsonObject,
): TJsonObject {
  const convert = (node: unknown): any => {
    if (Array.isArray(node)) {
      return node.map(convert);
    }
    if (node === null || typeof node !== "object") {
      return node;
    }
    const result: TJsonObject = {};
    Object.entries(node as TJsonObject).forEach(([key, value]) => {
      if (key === "$schema" || (key === "id" && typeof value === "string")) {
        // the dialect is the one of OpenAPI 3.1; an id would change the base of the references
      } else if (key === "definitions" && value && typeof value === "object") {
        Object.entries(value as TJsonObject).forEach(([name, definition]) => {
          components[`${definitionsPrefix}_${name}`] = convert(definition);
        });
      } else if (
        key === "$ref" &&
        typeof value === "string" &&
        value.startsWith("#/definitions/")
      ) {
        result.$ref = `#/components/schemas/${definitionsPrefix}_${value.substring(
          "#/definitions/".length,
        )}`;
      } else if (key === "exclusiveMinimum" || key === "exclusiveMaximum") {
        // draft-04: a boolean that changes minimum/maximum; 2020-12: the limit itself
        if (typeof value === "number") {
          result[key] = value;
        }
      } else if (
        (key === "properties" || key === "patternProperties") &&
        value &&
        typeof value === "object"
      ) {
        // the names of the properties are no keywords: only convert their schemas
        result[key] = Object.fromEntries(
          Object.entries(value as TJsonObject).map(([name, s]) => [name, convert(s)]),
        );
      } else {
        result[key] = convert(value);
      }
    });
    const source = node as TJsonObject;
    if (source.exclusiveMinimum === true && typeof source.minimum === "number") {
      result.exclusiveMinimum = source.minimum;
      delete result.minimum;
    }
    if (source.exclusiveMaximum === true && typeof source.maximum === "number") {
      result.exclusiveMaximum = source.maximum;
      delete result.maximum;
    }
    return result;
  };
  return convert(schema);
}

/** A query parameter: name -> description (and optionally a schema) */
const queryParameter = (
  name: string,
  docs: string | { description?: string; schema?: JSONSchema4 } | undefined,
  defaultSchema: TJsonObject = { type: "string" },
  components?: TJsonObject,
) => {
  const description = typeof docs === "string" ? docs : docs?.description;
  const schema =
    typeof docs === "object" && docs.schema
      ? convertSchema(docs.schema, `param_${name}`, components ?? {})
      : defaultSchema;
  return {
    name,
    in: "query",
    required: false,
    ...(description ? { description } : {}),
    schema,
  };
};

/** The operators of the default filter per base type (see defaultFilter.ts) */
const DEFAULT_FILTER_OPERATORS: Record<string, Array<[string, string]>> = {
  text: [
    ["", "equal to the value (case insensitive)"],
    ["In", "equal to one of the comma separated values (case insensitive)"],
    ["Contains", "contains the value (case insensitive)"],
    ["RegEx", "matches the regular expression (case insensitive)"],
    ["Greater", "after the value (alphabetically, case insensitive)"],
    ["GreaterOrEqual", "equal to or after the value (alphabetically, case insensitive)"],
    ["Less", "before the value (alphabetically, case insensitive)"],
    ["LessOrEqual", "equal to or before the value (alphabetically, case insensitive)"],
  ],
  numeric: [
    ["", "equal to the value"],
    ["In", "equal to one of the comma separated values"],
    ["Greater", "greater than the value"],
    ["GreaterOrEqual", "greater than or equal to the value"],
    ["Less", "less than the value"],
    ["LessOrEqual", "less than or equal to the value"],
  ],
  timestamp: [
    ["", "equal to the value"],
    ["In", "equal to one of the comma separated values"],
    ["After", "equal to or after the value"],
    ["Before", "equal to or before the value"],
    ["Greater", "after the value"],
    ["Less", "before the value"],
  ],
  array: [
    ["", "equal to the comma separated values"],
    ["Overlaps", "has one of the comma separated values"],
    ["Contains", "has all the comma separated values"],
    ["In", "has all the comma separated values"],
  ],
  boolean: [["", "equal to the value (true or false)"]],
};

const MODIFIERS: Record<string, string> = {
  text: "Put 'Not' before the operator to negate it (e.g. nameNotContains), and 'CaseSensitive' before that to compare case sensitively (e.g. nameCaseSensitiveNotIn).",
  numeric: "Put 'Not' before the operator to negate it (e.g. ageNotIn).",
  timestamp: "Put 'Not' before the operator to negate it (e.g. modifiedNotBefore).",
  array: "Put 'Not' before the operator to negate it (e.g. tagsNotOverlaps).",
  boolean: "",
};

/**
 * The query parameters of the default filter for the columns of a resource.
 * @param level 'basic': only {column} and {column}In (with the other operators in the description),
 *  'all': every operator
 */
function defaultFilterParameters(
  columns: TInformationSchema[string] | undefined,
  level: "basic" | "all",
) {
  if (columns === undefined) {
    return [];
  }
  return Object.entries(columns).flatMap(([column, field]) => {
    const baseType = getFieldBaseType(field.type);
    const operators = baseType ? DEFAULT_FILTER_OPERATORS[baseType] : undefined;
    if (!baseType || !operators) {
      return [];
    }
    if (level === "basic") {
      const others = operators
        .map(([operator]) => operator)
        .filter((operator) => operator !== "" && operator !== "In")
        .map((operator) => `${column}${operator}`);
      return operators
        .filter(([operator]) => operator === "" || operator === "In")
        .map(([operator, meaning]) => ({
          name: `${column}${operator}`,
          in: "query",
          required: false,
          description: [
            `Filter (default filter): ${column} is ${meaning}.`,
            operator === "" && others.length > 0 ? `Also: ${others.join(", ")}.` : "",
            operator === "" ? MODIFIERS[baseType] : "",
          ]
            .filter((part) => part !== "")
            .join(" "),
          schema: { type: "string" },
        }));
    }
    return operators.map(([operator, meaning]) => ({
      name: `${column}${operator}`,
      in: "query",
      required: false,
      description:
        `Filter (default filter): ${column} is ${meaning}. ${MODIFIERS[baseType]}`.trim(),
      schema: { type: "string" },
    }));
  });
}

/** The query parameters every list resource supports */
const LIST_PARAMETERS = [
  queryParameter(
    "limit",
    "The maximum number of results (default and maximum depend on the resource). 'limit=*' with 'expand=NONE' returns all results.",
  ),
  queryParameter(
    "keyOffset",
    "Start the page after this key (the values of the orderBy properties, comma separated). Use $$meta.next of the previous page.",
  ),
  queryParameter("offset", "Skip this number of results (prefer keyOffset)."),
  queryParameter(
    "orderBy",
    "Order by these properties (comma separated). Default: $$meta.created,key.",
  ),
  queryParameter("descending", "Order descending (true) instead of ascending.", {
    type: "string",
    enum: ["true", "false"],
  }),
  queryParameter(
    "expand",
    "NONE (only the hrefs), SUMMARY, FULL (default), or the (dotted) names of the properties with an href to expand, comma separated.",
  ),
  queryParameter("hrefs", "Only the resources with these hrefs (comma separated)."),
  queryParameter("modifiedSince", "Only the resources modified since this date and time.", {
    type: "string",
    format: "date-time",
  }),
  queryParameter("$$includeCount", "Include the total number of results in $$meta.count.", {
    type: "string",
    enum: ["true", "false"],
  }),
  queryParameter(
    "$$meta.deleted",
    "Deleted resources: false (default, not deleted), true (only deleted) or any.",
    { type: "string", enum: ["true", "false", "any"] },
  ),
  queryParameter("q", "Search the text in all text columns (default filter)."),
];

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const jsonContent = (schema: TJsonObject) => ({ "application/json": { schema } });

const ERROR_RESPONSES = {
  "4XX": {
    description: "The request could not be handled (e.g. 400, 404, 409 for validation errors)",
    content: jsonContent(ref("SriError")),
  },
  "5XX": {
    description: "Server error (503 when the server or the database is too busy)",
    content: jsonContent(ref("SriError")),
  },
};

/** The schemas that every sri4node API uses */
const COMMON_SCHEMAS: TJsonObject = {
  SriError: {
    type: "object",
    properties: {
      status: { type: "integer" },
      errors: {
        type: "array",
        items: {
          type: "object",
          properties: {
            code: { type: "string" },
            msg: { type: "string" },
            type: { type: "string" },
          },
          required: ["code"],
        },
      },
      document: {},
      vskoReqId: { type: "string" },
    },
    required: ["status", "errors"],
  },
  ListMeta: {
    type: "object",
    properties: {
      schema: { type: "string", description: "The href of the schema of the resources" },
      count: { type: "integer", description: "The total number of results ($$includeCount)" },
      next: { type: "string", description: "The href of the next page" },
    },
  },
  BatchItem: {
    type: "object",
    properties: {
      href: { type: "string" },
      verb: { type: "string", enum: ["GET", "PUT", "PATCH", "POST", "DELETE"] },
      body: {},
    },
    required: ["href", "verb"],
  },
  BatchRequest: {
    description:
      "The requests of the batch. An array of arrays runs the inner arrays one after the other (the requests in an array run in parallel).",
    type: "array",
    items: {
      oneOf: [ref("BatchItem"), { type: "array", items: ref("BatchItem") }],
    },
  },
  BatchResponse: {
    type: "array",
    items: {
      type: "object",
      properties: {
        href: { type: "string" },
        verb: { type: "string" },
        status: { type: "integer" },
        body: {},
      },
    },
  },
  JsonPatch: {
    description: "A JSON Patch (RFC 6902)",
    type: "array",
    items: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["add", "remove", "replace", "move", "copy", "test"] },
        path: { type: "string" },
        from: { type: "string" },
        value: {},
      },
      required: ["op", "path"],
    },
  },
  IsPartOfRequest: {
    type: "object",
    properties: {
      a: { type: "object", properties: { href: { type: "string" } }, required: ["href"] },
      b: {
        type: "object",
        properties: { hrefs: { type: "array", items: { type: "string" } } },
        required: ["hrefs"],
      },
    },
    required: ["a", "b"],
  },
};

/**
 * Generates the OpenAPI 3.1 document.
 */
function generateOpenApiDocument(input: TOpenApiInput): TJsonObject {
  const { resources, informationSchema, routes, schemaWithMeta, options } = input;

  /**
   * The schema of a resource as GET returns it. schemaWithMeta fails for a resource whose key has
   * no pattern (like GET /{type}/schema does): then the schema with a $$meta without details.
   */
  const readSchema = (mapping: TResourceDefinition): TJsonObject => {
    try {
      return schemaWithMeta(mapping.type);
    } catch {
      return {
        ...mapping.schema,
        properties: {
          ...(mapping.schema.properties ?? {}),
          $$meta: { type: "object", readOnly: true },
        },
      };
    }
  };
  const schemas: TJsonObject = { ...COMMON_SCHEMAS };
  const paths: TJsonObject = {};
  const tags: Array<{ name: string; description?: string }> = [];

  const addOperation = (path: string, verb: string, operation: TJsonObject) => {
    const openApiPath = toOpenApiPath(path);
    const method = verb.toLowerCase();
    paths[openApiPath] = paths[openApiPath] ?? {};
    // the first route wins (as in the router)
    if (paths[openApiPath][method] === undefined) {
      paths[openApiPath][method] = { operationId: operationId(verb, openApiPath), ...operation };
    }
  };

  const resourceByType = new Map<string, TResourceDefinition>();
  resources.forEach((mapping) => {
    const name = componentName(mapping.type);
    resourceByType.set(mapping.type, mapping);
    const description =
      mapping.openApi?.description ??
      (mapping.schema?.title as string | undefined) ??
      (mapping.schema?.description as string | undefined);
    tags.push({ name, ...(description ? { description } : {}) });
    if (!mapping.onlyCustom && mapping.schema) {
      schemas[name] = convertSchema(readSchema(mapping), name, schemas);
      schemas[`${name}_input`] = convertSchema(mapping.schema, name, schemas);
      schemas[`${name}_list`] = {
        type: "object",
        properties: {
          $$meta: ref("ListMeta"),
          results: {
            type: "array",
            items: {
              type: "object",
              properties: { href: { type: "string" }, $$expanded: ref(name) },
              required: ["href"],
            },
          },
        },
        required: ["$$meta", "results"],
      };
      addOperation(`${mapping.type}/schema`, "GET", {
        tags: [name],
        summary: `The JSON schema of ${mapping.type}`,
        responses: { "200": { description: "The JSON schema", content: jsonContent({}) } },
      });
    }
  });

  const pathParameters = (route: string, mapping: TResourceDefinition) =>
    pathParameterNames(route).map((parameterName) => ({
      name: parameterName,
      in: "path",
      required: true,
      schema:
        parameterName === "key" && mapping.schema?.properties?.key
          ? convertSchema(mapping.schema.properties.key, componentName(mapping.type), schemas)
          : { type: "string" },
    }));

  const listParameters = (mapping: TResourceDefinition) => {
    const docs = mapping.openApi?.queryParameters ?? {};
    const queryFunctions = Object.keys(mapping.query ?? {})
      .filter((name) => name !== "defaultFilter")
      .map((name) =>
        queryParameter(
          name,
          docs[name] ?? "Filter (a query function of the resource)",
          undefined,
          schemas,
        ),
      );
    const documented = Object.keys(docs)
      .filter((name) => !(mapping.query && name in mapping.query))
      .map((name) => queryParameter(name, docs[name], undefined, schemas));
    const defaultFilters =
      mapping.query?.defaultFilter !== undefined && options.defaultFilters !== "none"
        ? defaultFilterParameters(
            informationSchema[mapping.type],
            options.defaultFilters ?? "basic",
          )
        : [];
    // a parameter is only documented once (a query function overrides the default filter)
    const seen = new Set<string>();
    return [...LIST_PARAMETERS, ...queryFunctions, ...documented, ...defaultFilters].filter((p) => {
      if (seen.has(p.name)) {
        return false;
      }
      seen.add(p.name);
      return true;
    });
  };

  const customOperation = (
    record: TBatchHandlerRecord,
    docs: TOpenApiOperationDocs | undefined,
  ) => {
    const name = componentName(record.mapping.type);
    const successContent = docs?.responseContentType
      ? {
          [docs.responseContentType]: {
            schema: docs.responseBody ? convertSchema(docs.responseBody, name, schemas) : {},
          },
        }
      : jsonContent(docs?.responseBody ? convertSchema(docs.responseBody, name, schemas) : {});
    return {
      tags: [name],
      summary: docs?.summary ?? `Custom route ${record.route}`,
      ...(docs?.description ? { description: docs.description } : {}),
      ...(docs?.security ? { security: docs.security } : {}),
      parameters: [
        ...pathParameters(record.route, record.mapping),
        ...Object.entries(docs?.queryParameters ?? {}).map(([parameterName, parameterDocs]) =>
          queryParameter(parameterName, parameterDocs, undefined, schemas),
        ),
      ],
      ...(docs?.requestBody
        ? {
            requestBody: {
              required: true,
              content: jsonContent(convertSchema(docs.requestBody, name, schemas)),
            },
          }
        : {}),
      responses: {
        "200": {
          description: record.streaming ? "OK (streamed)" : "OK",
          content: successContent,
        },
        ...ERROR_RESPONSES,
      },
    };
  };

  routes.forEach((record) => {
    const { mapping, route, verb, func } = record;
    const name = componentName(mapping.type);
    const tagsOf = [name];
    const params = pathParameters(route, mapping);
    const isLike = record.customRoute !== undefined && "like" in record.customRoute;
    const docs = record.customRoute?.openApi;
    const summary = (text: string) => docs?.summary ?? text;
    const description = docs?.description ? { description: docs.description } : {};

    if (record.customRoute !== undefined && !isLike) {
      addOperation(route, verb, customOperation(record, docs));
    } else if (func === listResource.getListResource) {
      addOperation(route, verb, {
        tags: tagsOf,
        summary: summary(`List ${mapping.type}`),
        ...description,
        parameters: [...params, ...listParameters(mapping)],
        responses: {
          "200": { description: "A page of the list", content: jsonContent(ref(`${name}_list`)) },
          ...ERROR_RESPONSES,
        },
      });
    } else if (func === regularResource.getRegularResource) {
      addOperation(route, verb, {
        tags: tagsOf,
        summary: summary(`Get one of ${mapping.type}`),
        ...description,
        parameters: [
          ...params,
          queryParameter(
            "expand",
            "The (dotted) names of the properties with an href to expand, comma separated.",
          ),
        ],
        responses: {
          "200": { description: "The resource", content: jsonContent(ref(name)) },
          ...ERROR_RESPONSES,
        },
      });
    } else if (func === regularResource.createOrUpdateRegularResource) {
      addOperation(route, verb, {
        tags: tagsOf,
        summary: summary(`Create or update one of ${mapping.type}`),
        ...description,
        parameters: params,
        requestBody: { required: true, content: jsonContent(ref(`${name}_input`)) },
        responses: {
          "200": { description: "Updated (or not changed)" },
          "201": { description: "Created" },
          ...ERROR_RESPONSES,
        },
      });
    } else if (func === regularResource.patchRegularResource) {
      addOperation(route, verb, {
        tags: tagsOf,
        summary: summary(`Patch one of ${mapping.type}`),
        ...description,
        parameters: params,
        requestBody: { required: true, content: jsonContent(ref("JsonPatch")) },
        responses: { "200": { description: "Patched" }, ...ERROR_RESPONSES },
      });
    } else if (func === regularResource.deleteRegularResource) {
      addOperation(route, verb, {
        tags: tagsOf,
        summary: summary(`Delete one of ${mapping.type}`),
        ...description,
        parameters: params,
        responses: { "200": { description: "Deleted" }, ...ERROR_RESPONSES },
      });
    } else if (func === listResource.isPartOf) {
      if (route.endsWith("/ispartof")) {
        return; // the lower case alias of /isPartOf is not documented
      }
      addOperation(route, verb, {
        tags: tagsOf,
        summary: summary("Which of the lists in b are part of list a"),
        ...description,
        parameters: params,
        requestBody: { required: true, content: jsonContent(ref("IsPartOfRequest")) },
        responses: {
          "200": {
            description: "The hrefs of b that are part of a",
            content: jsonContent({ type: "array", items: { type: "string" } }),
          },
          ...ERROR_RESPONSES,
        },
      });
    } else if (func === batch.batchOperation || func === batch.batchOperationStreaming) {
      addOperation(route, verb, batchOperation(tagsOf, func === batch.batchOperationStreaming));
    } else {
      addOperation(route, verb, customOperation(record, docs));
    }
  });

  if (input.globalBatchPath !== undefined) {
    ["PUT", "POST"].forEach((verb) => {
      addOperation(input.globalBatchPath as string, verb, batchOperation(["batch"], false));
      addOperation(`${input.globalBatchPath}_streaming`, verb, batchOperation(["batch"], true));
    });
    tags.push({ name: "batch", description: "Batches over all resources" });
  }

  addOperation("/resources", "GET", {
    tags: ["sri4node"],
    summary: "The resources of the API",
    responses: {
      "200": { description: "The resources", content: jsonContent({ type: "object" }) },
    },
  });
  ["/health/live", "/health/ready"].forEach((path) =>
    addOperation(path, "GET", {
      tags: ["sri4node"],
      summary: path === "/health/live" ? "Liveness check" : "Readiness check (database)",
      security: [],
      responses: {
        "200": { description: "OK", content: jsonContent({ type: "object" }) },
        "503": { description: "Not ready", content: jsonContent({ type: "object" }) },
      },
    }),
  );
  tags.push({ name: "sri4node", description: "The standard routes of sri4node" });

  return {
    openapi: OPENAPI_VERSION,
    info: {
      title: options.title ?? input.apiDescription ?? "sri4node API",
      version: options.version ?? "1.0.0",
      ...(options.description ? { description: options.description } : {}),
    },
    ...(options.servers ? { servers: options.servers } : {}),
    ...(options.security ? { security: options.security } : {}),
    tags,
    paths,
    components: {
      schemas,
      ...(options.securitySchemes ? { securitySchemes: options.securitySchemes } : {}),
    },
  };
}

function batchOperation(tagsOf: string[], streaming: boolean) {
  return {
    tags: tagsOf,
    summary: streaming
      ? "Run a batch of requests in one transaction (the response is streamed)"
      : "Run a batch of requests in one transaction",
    requestBody: { required: true, content: jsonContent(ref("BatchRequest")) },
    responses: {
      "200": {
        description: "The responses of the requests",
        content: jsonContent(ref("BatchResponse")),
      },
      ...ERROR_RESPONSES,
    },
  };
}

export { generateOpenApiDocument, convertSchema, TOpenApiInput };
