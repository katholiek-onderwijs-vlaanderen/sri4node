import { TResourceDefinition } from "../../sri4node";
import * as Sri4Node from "../../index";

module.exports = function (sri4node: typeof Sri4Node) {
  const $s = sri4node.schemaUtils;

  const r: TResourceDefinition = {
    type: "/cities",
    metaType: "SRI4NODE_CITY",
    map: {
      key: {},
      name: {},
      nisCode: {},
    },
    schema: {
      $schema: "http://json-schema.org/schema#",
      title: "A city.",
      type: "object",
      properties: {
        key: $s.numeric("Identifier."),
        name: $s.string("Name of the package."),
        nisCode: $s.numeric("nisCode"),
      },
      required: ["key", "name", "nisCode"],
    },
    beforeInsert: [
      (_tx, sriRequest, _elements) => {
        if (sriRequest.body?.key === 100001) {
          sriRequest.generateError = true;
        }
      },
    ],
    beforeRead: [
      (_tx, sriRequest) => {
        if (sriRequest.params?.key === "100002") {
          sriRequest.generateError = true;
        }
        if (sriRequest.params?.key === "100003") {
          // fail in the beforePhase that fetches the keys requested by the GETs
          sriRequest.userData.generateErrorInPhases = 2;
        }
        if (sriRequest.params?.key === "100004") {
          sriRequest.userData.generateUnlinkedError = true;
        }
      },
    ],
  };
  return r;
};
