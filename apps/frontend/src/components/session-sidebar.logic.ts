import type { Project, Session } from "@cogniplane/shared-types";

export type SessionGroups = {
  attention: Session[];
  pinned: Session[];
  today: Session[];
  earlier: Session[];
  improvement: Session[];
};

export function formatCompactTime(iso: string, now: number = Date.now()): string {
  const timestamp = new Date(iso).getTime();
  const diffMinutes = Math.max(0, Math.floor((now - timestamp) / 60_000));

  if (diffMinutes < 1) return "now";
  if (diffMinutes < 60) return `${diffMinutes}m`;

  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h`;

  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) return "Yesterday";
  return `${diffDays}d`;
}

export function isToday(iso: string, now: Date = new Date()): boolean {
  const d = new Date(iso);
  return (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  );
}

export function initialsOf(name: string | undefined, email: string | undefined): string {
  const source = (name ?? email ?? "").trim();
  if (!source) return "?";
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return source.slice(0, 2).toUpperCase();
}

/** Keep the display order and live status of sessions that match the server search. */
export function matchingSessions(display: Session[], matches: Session[]): Session[] {
  const ids = new Set(matches.map((session) => session.sessionId));
  return display.filter((session) => ids.has(session.sessionId));
}

export function groupProjectSessions(
  projects: Project[], sessions: Session[], normalizedQuery: string, serverSearch: boolean
) {
  const byProject = new Map<string, Session[]>();
  for (const session of sessions) {
    if (!session.projectId) continue;
    const group = byProject.get(session.projectId);
    if (group) group.push(session);
    else byProject.set(session.projectId, [session]);
  }

  return projects.map((project) => {
    const projectNameMatches = normalizedQuery !== "" && project.name.toLowerCase().includes(normalizedQuery);
    const rows = byProject.get(project.projectId) ?? [];
    const matches = serverSearch || !normalizedQuery || projectNameMatches
      ? rows
      : rows.filter((session) => session.sessionName.toLowerCase().includes(normalizedQuery));
    return { project, sessions: matches, projectNameMatches };
  }).filter((group) => !normalizedQuery || group.projectNameMatches || group.sessions.length > 0);
}

export function groupSessions(
  sessions: Session[],
  pinnedSessionIds: Set<string>,
  query: string,
  now: Date = new Date(),
  attentionSessionIds: ReadonlySet<string> = new Set()
): SessionGroups {
  const q = query.trim().toLowerCase();
  const matches = (s: Session) => !q || s.sessionName.toLowerCase().includes(q);
  const groups: SessionGroups = { attention: [], pinned: [], today: [], earlier: [], improvement: [] };
  for (const session of sessions) {
    if (!matches(session)) continue;
    if (attentionSessionIds.has(session.sessionId)) {
      groups.attention.push(session);
      continue;
    }
    if (session.purpose === "skill_improvement") {
      groups.improvement.push(session);
      continue;
    }
    if (pinnedSessionIds.has(session.sessionId)) {
      groups.pinned.push(session);
    } else if (isToday(session.updatedAt, now)) {
      groups.today.push(session);
    } else {
      groups.earlier.push(session);
    }
  }
  return groups;
}

export function totalGroupedCount(groups: SessionGroups): number {
  return groups.attention.length + groups.pinned.length + groups.today.length + groups.earlier.length + groups.improvement.length;
}
