import { TResourceDefinition } from "../../sri4node";
import * as Sri4Node from "../../index";

module.exports = function (sri4node: typeof Sri4Node) {
  const $s = sri4node.schemaUtils;
  const $q = sri4node.queryUtils;
  const r: TResourceDefinition = {
    type: "/jsonb",
    metaType: "SRI4NODE_JSONB",
    schema: {
      $schema: "http://json-schema.org/schema#",
      title: "jsonb test context.",
      type: "object",
      properties: {
        key: $s.guid(""),
        details: {
          anyOf: [
            {
              type: "object",
            },
            {
              type: "null",
            },
            {
              type: "array",
            },
          ],
        },
        foo: $s.permalink("/foo", "json permalink test"),
      },
      required: ["key", "foo"],
    },
    map: {
      key: {},
      details: {},
      foo: {},
    },
    query: {
      defaultFilter: $q.defaultFilter,
    },
  };
  return r;
};
