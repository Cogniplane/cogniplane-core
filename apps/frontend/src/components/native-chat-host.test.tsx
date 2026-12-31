// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ev, FixtureServer, idleHistory, installBrowserLayoutStubs } from "../test-helpers/agui-fixture-server";
import { NativeChatHost } from "./native-chat-host";
import { SessionActions } from "./workspace-session";

vi.mock("./model-effort-selector", () => ({ ModelEffortSelector: () => null }));
vi.mock("./context-window-meter", () => ({ ContextWindowMeter: () => null }));
vi.mock("./generative-ui-catalog", () => ({ COGNIPLANE_GENERATIVE_UI: { manifestComponents: {} } }));
installBrowserLayoutStubs();
let server: FixtureServer;
beforeEach(() => {
  server = new FixtureServer();
  vi.stubGlobal("fetch", server.fetch);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});
function open(canEdit = true) {
  return render(<SessionActions.Provider value={{ refresh: async () => undefined, reports: { files: "Ready files", usage: "", overview: "" } }}>
    <NativeChatHost session={{ id: "s-1", canEdit }}
      draftScope={{ userId: "u", tenantId: "t" }}
      modelSelection={{ model: "m", effort: null, models: [], showEffortSelector: false, onModelChange: vi.fn(), onEffortChange: vi.fn() }}
      artifactIds={["file"]} events={{}} usage={{ contextTokens: 0, contextWindow: 1000, sessionCostUsd: 0 }}>
      <div>Full renderer</div>
    </NativeChatHost>
  </SessionActions.Provider>);
}

async function send(text: string) {
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: text } });
  await waitFor(() => expect((screen.getByTestId("copilot-send-button") as HTMLButtonElement).disabled).toBe(false));
  fireEvent.keyDown(input, { key: "Enter" });
}

test("native chat restores history, handles local commands and sends exactly once", async () => {
  server.connect("s-1", idleHistory([{ id: "u", role: "user", content: "Earlier question" }]));
  server.messageReplies = [stream => {
    stream.push(ev.runStarted("a"), ev.userPersisted("p", "Next question"),
      ev.textStart("a"), ev.text("a", "New answer"), ev.textEnd("a"), ev.runFinished("a"));
    stream.finish();
  }];
  open();
  await screen.findByText("Earlier question");
  await send("/files");
  await screen.findByText("Ready files");
  expect(server.sent).toHaveLength(0);
  await send("Next question");
  await screen.findByText("New answer");
  expect(server.sent).toHaveLength(1);
  expect(server.sent[0]).toMatchObject({ model: "m", artifactIds: ["file"], text: "Next question", generativeUiTransport: "tool" });
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
});

test("an approval transfers the existing turn to the full renderer without resending", async () => {
  server.connect("s-1", idleHistory([]));
  server.messageReplies = [stream => stream.push(ev.runStarted("a"), ev.userPersisted("p", "Run"), ev.approvalRequired("1"))];
  open();
  await send("Run");
  await screen.findByText("Full renderer");
  expect(server.sent).toHaveLength(1);
});

test("a reader gets a bounded transcript and no send controls", async () => {
  server.connect("s-1", idleHistory(Array.from({ length: 41 }, (_, i) => ({ id: String(i), role: "user", content: String(i) }))));
  open(false);
  await screen.findByText("40");
  expect(screen.queryByText("0")).toBeNull();
  fireEvent.click(screen.getByText("Show earlier messages"));
  expect(screen.getByText("0")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
});
