import { AuthGuard } from "../lib/auth-guard";
import { ChatShell } from "../components/chat-shell";
import { WorkspaceHome } from "../components/workspace-home";
import { NEW_SESSION_PARAM } from "../lib/new-session-link";

export default async function HomePage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  // Session links and recovery links still enter the chat directly. Chat
  // updates its own selection with the History API after the initial render.
  const chat = params.chat === "1" || Boolean(params.session) || params[NEW_SESSION_PARAM] !== undefined;
  return <AuthGuard>{chat ? <ChatShell /> : <WorkspaceHome />}</AuthGuard>;
}
