// Model input for the saved history of a project chat. Each turn rebuilds
// history from saved messages with server-written author labels.

export type ProjectHistoryMessage = {
  role: "user" | "assistant";
  content: string;
  userId: string;
};

const CURRENT_MEMBER_LABEL = "[Project chat history: message from the member you are helping now.]";

function otherMemberLabel(ordinal: number): string {
  return `[Project chat history: message from another project member (member ${ordinal}), ` +
    "not from the member you are helping now.]";
}

export function labelProjectHistory(
  messages: readonly ProjectHistoryMessage[],
  actingUserId: string
): Array<{ role: "user" | "assistant"; content: string }> {
  const ordinals = new Map<string, number>();
  return messages.map(({ role, content, userId }) => {
    if (role !== "user") return { role, content };
    if (userId === actingUserId) return { role, content: `${CURRENT_MEMBER_LABEL}\n\n${content}` };
    let ordinal = ordinals.get(userId);
    if (ordinal === undefined) {
      ordinal = ordinals.size + 1;
      ordinals.set(userId, ordinal);
    }
    return { role, content: `${otherMemberLabel(ordinal)}\n\n${content}` };
  });
}
