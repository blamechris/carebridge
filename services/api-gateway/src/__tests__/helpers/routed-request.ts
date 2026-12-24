/**
 * Routing fields a fastify request carries for `/trpc/:path`, derived from a
 * request URL: the path parameter is percent-decoded once by the router.
 */
export function routedFields(url: string): {
  routeOptions: { url: string };
  params: { path: string };
} {
  const [pathAndQuery = ""] = url.split("#");
  const [path = ""] = pathAndQuery.split("?");
  const name = path.startsWith("/trpc/") ? path.slice("/trpc/".length) : path;
  let decoded = name;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    // leave as is
  }
  return { routeOptions: { url: "/trpc/:path" }, params: { path: decoded } };
}
