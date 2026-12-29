"use client";

import { createContext, type ComponentProps, type ComponentType } from "react";
import type { McpAppCall } from "@cogniplane/shared-types";

import type { DeepAgentsBrowserAgent } from "../lib/agui/deep-agents-browser-agent";
import type { ToolStatusRow } from "./chat-cards/chat-cards.types";
import type { ChatStarter } from "./chat-starters.logic";
import type { DraftScope } from "./generative-ui-drafts.logic";
import type { InputContext } from "./generative-ui-input-context.logic";
import type { WidgetDraftComposer, WidgetDraftSeam } from "./widget-draft";

export const AGENT_ID = "deepAgents";

export type McpAppViewContext = {
  apps: Record<string, McpAppCall>;
  sessionId: string;
  /** How a tool view puts text in the message box. It never sends a message. */
  draft: WidgetDraftSeam;
  canEdit: boolean;
  busy: boolean;
};

export const McpAppContext = createContext<McpAppViewContext | null>(null);

// CopilotKit types a component slot as its default component, with that
// component's static parts. renderSlot renders any component with the same
// props, so only the type needs this cast.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function asSlot<Default extends ComponentType<any>>(component: ComponentType<ComponentProps<Default>>): Default {
  return component as unknown as Default;
}

// Live tool failures. Saved failures also reach the cards through the
// `error` of their saved tool message.
export const ToolStatusContext = createContext<ToolStatusRow[]>([]);

export type ChatStatus = {
  canEdit: boolean;
  ready: boolean;
  running: boolean;
  remoteRunning: boolean;
  /** Puts a starter in the message box. Null when the empty chat offers none. */
  onStarter: ((starter: ChatStarter) => void) | null;
};

export const ChatStatusContext = createContext<ChatStatus | null>(null);

export type ComposerControls = {
  agent: DeepAgentsBrowserAgent;
  draftScope: DraftScope | undefined;
  canEdit: boolean;
  /** The latest session connection delivered its history, and the host
   *  plans no other one. */
  ready: boolean;
  refused: boolean;
  /** This tab streams the turn: a sent message, or an attached connection. */
  running: boolean;
  /** The turn runs on the server without a stream in this tab. */
  remoteRunning: boolean;
  messageRefused: boolean;
  isStopping: boolean;
  stopError: string | null;
  onStop: () => void;
  /** The message box and the draft that a tool view wrote in it. */
  widgetDraft: WidgetDraftComposer;
  /** The generated-view values that the next message sends. */
  inputContext: InputContext;
};

// CopilotChat takes the composer as a component type, not an element. A
// context gives the module-level component its per-host values without a new
// component type on each render, which would remount the composer.
export const ComposerContext = createContext<ComposerControls | null>(null);
