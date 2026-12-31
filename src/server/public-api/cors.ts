/**
 * CORS for the calls a careers page makes: list jobs, get one job, apply.
 * Everything else stays server-to-server. A key used in browser code is visible
 * to every visitor, so those calls refuse keys that can do more than this.
 */
import type { EndpointId } from "./endpoints";

const BROWSER_ENDPOINTS: ReadonlySet<EndpointId> = new Set(["listBatches", "getBatch", "applyToBatch"]);

export const isBrowserEndpoint = (id: EndpointId) => BROWSER_ENDPOINTS.has(id);

/** True for a browser call made from another website (the dashboard's own calls are not). */
export function isCrossOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  const host = (request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? new URL(request.url).host)
    .split(",")[0]
    .trim();
  return origin.replace(/^https?:\/\//, "") !== host;
}

export function withCors(res: Response): Response {
  res.headers.set("Access-Control-Allow-Origin", "*");
  return res;
}

/** Answer to the browser's preflight check, which carries no API key. */
export function preflight(): Response {
  return withCors(
    new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Methods": "GET, POST",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Max-Age": "86400",
      },
    }),
  );
}
