"use client";

import { useSessionData } from "./use-session-data";
import { useArtifacts } from "./use-artifacts";

export function useChatWorkspace(input: {
  selectedSessionId: string | null;
  bootstrap?: boolean;
  onError: (message: string) => void;
}) {
  const { selectedSessionId, onError } = input;
  const sessionData = useSessionData({ selectedSessionId, bootstrap: input.bootstrap });
  const artifactState = useArtifacts({
    selectedSessionId,
    artifacts: sessionData.artifacts,
    onError,
    onRefresh: async () => {
      if (selectedSessionId) await sessionData.refreshSessionData(selectedSessionId);
    }
  });

  return { ...sessionData, artifactState };
}
