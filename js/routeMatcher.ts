/**
 * Matches a path (for example the href of a batch element) against a route like '/persons/:key'.
 * It replaces the route-parser package, of which sri4node only used named parameters.
 *
 * - ':name' matches one path segment (no '/' and no '?'); the value is URI-decoded
 * - everything else in the route is matched literally
 * - the whole path must match; a query string after it ('?...') is allowed
 *
 * Other route-parser, express or Hono syntax (splats like '*rest', optional parts '(...)', '?' or
 * regular expressions) is not supported: compileRoute throws for it, so that a custom route
 * using it fails at startup instead of silently not matching in a batch.
 */

type TRouteParams = Record<string, string>;

type TRouteMatcher = {
  /** the route this matcher was made for */
  route: string;
  /** the parameters when the path matches the route, false otherwise */
  match: (path: string) => TRouteParams | false;
};

const PARAM_PATTERN = /:(\w+)/g;
const UNSUPPORTED_SYNTAX = /[*()?]/;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function compileRoute(route: string): TRouteMatcher {
  if (UNSUPPORTED_SYNTAX.test(route)) {
    throw new Error(
      `Route '${route}' is not supported: only literal text and named parameters (':name') can be used.`,
    );
  }

  const paramNames: string[] = [];
  let regExpSource = "";
  let lastIndex = 0;
  for (const m of route.matchAll(PARAM_PATTERN)) {
    regExpSource += escapeRegExp(route.slice(lastIndex, m.index));
    regExpSource += "([^/?]+)";
    paramNames.push(m[1]);
    lastIndex = (m.index as number) + m[0].length;
  }
  regExpSource += escapeRegExp(route.slice(lastIndex));
  const regExp = new RegExp(`^${regExpSource}(?=\\?|$)`);

  return {
    route,
    match: (path: string) => {
      const result = regExp.exec(path);
      if (result === null) {
        return false;
      }
      const params: TRouteParams = {};
      paramNames.forEach((name, i) => {
        params[name] = decodeURIComponent(result[i + 1]);
      });
      return params;
    },
  };
}

export { compileRoute };
export type { TRouteMatcher, TRouteParams };
