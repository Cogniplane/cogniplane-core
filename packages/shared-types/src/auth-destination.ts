// Return only to pages that render workspace content. Never forward OAuth
// responses, link secrets, nested redirects or Next's internal query fields.
// The page still loads the selected resource through its authenticated API.
const destinations = [
  /^\/$/,
  /^\/reports\/[a-zA-Z0-9_-]+(?:\/periods\/[a-zA-Z0-9_-]+)?$/,
  /^\/teams$/,
  /^\/access$/,
  /^\/projects$/,
  /^\/artifacts$/,
  /^\/sessions\/archived$/,
  /^\/applications(?:\/[a-zA-Z0-9_-]+(?:\/publication)?)?$/,
  /^\/settings(?:\/[a-zA-Z0-9_-]+)?$/,
  /^\/admin(?:\/(?:overview|artifacts|capabilities|connections|history|integrations|mcp|message-feedback|models|organization|policy|project-owners|runtime|skills|token-usage|(?:sessions|users)(?:\/[a-zA-Z0-9_-]+)?))?$/
];

function selectionKeys(path: string): string[] {
  if (path === "/") return ["chat", "session", "newSession"];
  if (/^\/applications\/[a-zA-Z0-9_-]+$/.test(path)) return ["run"];
  if (path === "/teams" || path === "/access") return ["team"];
  if (path === "/projects") return ["project", "view", "archived"];
  if (path === "/artifacts" || path === "/admin/artifacts") return ["tag", "sort", "q", "userId", "type", "status", "mimeClass"];
  if (path.startsWith("/admin/")) return [
    ...(path === "/admin/token-usage" ? ["budget"] : []),
    "tab", "userId", "status", "alert", "from", "to", "category", "event", "compareTo",
    "review", "provider", "connection", "view", "submission", "skill"
  ];
  if (path === "/settings/capabilities") return ["tab", "view", "submission"];
  return [];
}

function parseDestination(input: string | null | undefined, strict = false): string | null {
  if (!input || input.length > 2048 || /[\\#\p{Cc}]/u.test(input)) return null;
  const split = input.indexOf("?");
  const path = split < 0 ? input : input.slice(0, split);
  if (!destinations.some(pattern => pattern.test(path))) return null;
  if (split < 0) return path;
  const params = new URLSearchParams(input.slice(split + 1));
  const selected = new URLSearchParams();
  for (const key of selectionKeys(path)) {
    const values = params.getAll(key);
    const multiple = (path === "/artifacts" || path === "/admin/artifacts") && ["type","status","mimeClass"].includes(key);
    if (values.length > 1 && !multiple) continue;
    for (const value of values) if (value && !/[\p{Cc}]/u.test(value)) selected.append(key, value);
  }
  if (strict && selected.size !== params.size) return null;
  const result = selected.size ? path + "?" + selected : path;
  return result.length <= 2048 ? result : null;
}

export function resolveDestination(input: string | null | undefined): string {
  return parseDestination(input) ?? "/";
}

export function invitationDestination(path: string): string | null {
  return parseDestination(path, true);
}

export function authDestination(params: Pick<URLSearchParams, "getAll"> | null): string {
  const candidates = params?.getAll("returnTo") ?? [];
  return candidates.length === 1 ? resolveDestination(candidates[0]) : "/";
}

export function authHref(page: "/login" | "/auth/forgot-password", destination: string): string {
  const target = resolveDestination(destination);
  return target === "/" ? page : page + "?" + new URLSearchParams({ returnTo: target });
}
