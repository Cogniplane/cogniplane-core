import type { Artifact, Message } from "@cogniplane/shared-types";
import { latestContextTokens, sessionCostUsd } from "./session-usage";
import type { SessionReports } from "./workspace-session";

// Only explicit, complete commands run locally. Never interpret free text,
// generated instructions or tool arguments as an application action.
const commands = ["/usage", "/files", "/overview", "/refresh", "/help", "/reports", "/report"] as const;
export type SessionCommand = typeof commands[number] | `/report ${string}`;
export function sessionCommand(text: string): SessionCommand | undefined {
  const trimmed = text.trim();
  if (trimmed.startsWith("/report ")) return `/report ${trimmed.slice(8).trim()}`;
  return commands.find(command => command === trimmed);
}

export const COMMAND_HELP = "Session shortcuts · /usage · /files · /overview · /refresh · /reports · /report <title> · /help";

export function sessionReports(messages: Message[], artifacts: Artifact[], hasMore: boolean): SessionReports {
  const available = artifacts.filter(file => file.status === "ready");
  const files = available.length
    ? `Ready files (${available.length}): ${available.slice(0, 10).map(file => file.artifactName).join(", ")}${available.length > 10 ? " …" : ""}`
    : "No ready files in this session.";
  const coverage = hasMore ? "Latest messages only" : "Saved messages";
  const usage = `${coverage} · ${latestContextTokens(messages)} context tokens · $${sessionCostUsd(messages).toFixed(4)} recorded cost`;
  return { usage, files, overview: `${messages.length} messages · ${usage} · ${files}` };
}
