// Auth middleware uses a small allowlist of public paths (login, OAuth
// callbacks, refresh, logout). The match must be exact. A prefix match would
// let a URL such as `/auth/login.attack` skip authentication.
export function isPublicAuthPath(url: string, publicPaths: ReadonlySet<string>): boolean {
  const queryStart = url.indexOf("?");
  const pathname = queryStart === -1 ? url : url.slice(0, queryStart);
  return publicPaths.has(pathname);
}

// POST /webhooks/:tenantId/:triggerId authenticates with the signature of the
// body, which the route checks (routes/application-webhooks.ts). The route
// never reads `request.auth`.
export function isPublicWebhookRequest(method: string, url: string): boolean {
  return method === "POST" && /^\/webhooks\/[^/?]+\/[^/?]+(\?|$)/.test(url);
}

// GET /downloads/:token authenticates with the single-use token itself. A
// browser navigation or an <img> request cannot send the Bearer header, so the
// auth hook must let it through in every mode. The route reads identity from
// the token row, never from `request.auth`.
export function isPublicDownloadRequest(method: string, url: string): boolean {
  return method === "GET" && /^\/downloads\/[^/?]+(\?|$)/.test(url);
}

/**
 * True when a request bypasses user authentication altogether (liveness/readiness
 * probes, allowlisted public auth/OAuth callback paths, signed webhooks, or
 * token-authenticated downloads).
 */
export function isPublicRequest(
  method: string,
  url: string,
  publicAuthPaths: ReadonlySet<string>
): boolean {
  // Compare the path only — request.url includes any query string, so an
  // exact match would send a probe like /health?probe=1 through full auth.
  const queryStart = url.indexOf("?");
  const pathname = queryStart === -1 ? url : url.slice(0, queryStart);
  if (pathname === "/health" || pathname === "/ready") {
    return true;
  }
  return (
    isPublicAuthPath(url, publicAuthPaths) ||
    isPublicDownloadRequest(method, url) ||
    isPublicWebhookRequest(method, url)
  );
}
