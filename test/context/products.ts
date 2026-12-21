import { z } from "zod";
import * as Sri4Node from "../../index";

/**
 * This resource is defined with a Zod schema (through defineResource) instead of a JSON schema,
 * to test the support for Standard JSON Schema.
 */
export default function (sri4node: typeof Sri4Node) {
  const $m = sri4node.mapUtils;

  const permalink = (type: string, description: string) =>
    z
      .object({
        href: z
          .string()
          .regex(
            new RegExp(`^${type}/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`),
          )
          .describe(description),
      })
      .describe(description);

  const productSchema = z
    .object({
      key: z
        .string()
        .regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/)
        .describe("Identifier."),
      name: z.string().describe("Name of the package."),
      category: z.string().describe("Name of the package."),
      package: permalink("/store/packages", "Relation to package."),
      package2: permalink("/store/packages", "Relation to package (non-mandatory).").optional(),
      package3: permalink("/store/packages", "Relation to package (non-mandatory).").optional(),
    })
    .meta({ title: "A product linked to a package." });

  return sri4node.defineResource({
    type: "/store/products",
    metaType: "SRI4NODE_STORE_PRODUCT",
    map: {
      key: {},
      name: {},
      category: {},
      package: {
        references: "/store/packages",
      },
      package2: {
        references: "/store/packages",
      },
      package3: {
        references: "/store/packages",
        columnToField: [$m.removeifnull],
      },
    },
    schema: productSchema,
  });
}
