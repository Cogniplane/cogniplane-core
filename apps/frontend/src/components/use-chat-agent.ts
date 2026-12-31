"use client";

import { useLayoutEffect, useMemo, useRef } from "react";
import { DeepAgentsBrowserAgent } from "../lib/agui/deep-agents-browser-agent";
import type { ChatHostProps } from "./copilot-chat-host";

const EMPTY_PROJECT_FILE_IDS: string[] = [];

export function useChatAgent(props: ChatHostProps) {
  const { session, modelSelection, artifactIds, projectFileIds } = props;
  const sessionId = session.id;
  // Per-turn inputs (model, effort, checkboxed artifact ids) are held in refs the
  // agent reads at send time, so a change between turns is picked up WITHOUT
  // re-keying the agent. Re-keying would rebind CopilotKit to a fresh agent and
  // wipe the live transcript — and model/effort settle asynchronously (they
  // validate once /models resolves, possibly mid-turn), so keying on them risks
  // orphaning an in-flight run. Only `sessionId` (the threadId) fixes identity.
  const modelRef = useRef(modelSelection.model);
  const effortRef = useRef(modelSelection.effort);
  const artifactIdsRef = useRef(artifactIds);
  const stableProjectFileIds = projectFileIds ?? EMPTY_PROJECT_FILE_IDS;
  const projectFileIdsRef = useRef(stableProjectFileIds);
  useLayoutEffect(() => {
    modelRef.current = modelSelection.model;
    effortRef.current = modelSelection.effort;
    artifactIdsRef.current = artifactIds;
    projectFileIdsRef.current = stableProjectFileIds;
  }, [modelSelection.model, modelSelection.effort, artifactIds, stableProjectFileIds]);

  // One agent per session. The getters read their refs at send time, not
  // during render, so they are safe despite the react-hooks/refs heuristic.
  return useMemo(
    () =>
      // eslint-disable-next-line react-hooks/refs
      new DeepAgentsBrowserAgent({
        sessionId,
        getModel: () => modelRef.current,
        getEffort: () => effortRef.current,
        getArtifactIds: () => artifactIdsRef.current,
        getProjectFileIds: () => projectFileIdsRef.current
      }),
    [sessionId]
  );
}
