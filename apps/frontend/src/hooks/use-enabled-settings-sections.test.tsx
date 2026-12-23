// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mode = vi.hoisted(() => ({ dev: false }));
vi.mock("../lib/dev-mode", () => ({ get DEV_MODE() { return mode.dev; } }));
vi.mock("../lib/integrations-api", () => ({ fetchIntegrationsAvailability: vi.fn(async () => []) }));
vi.mock("../lib/settings-api", () => ({ fetchJiraConnectionStatus: vi.fn(async () => ({ accounts: [] })) }));

import { useEnabledSettingsSections } from "./use-enabled-settings-sections";

const clients: QueryClient[] = [];
function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

afterEach(() => {
  cleanup();
  clients.splice(0).forEach(client => client.clear());
  mode.dev = false;
});

describe("useEnabledSettingsSections", () => {
  it.each([
    ["a build with sign-in", false, true],
    ["a dev-headers build", true, false]
  ])("in %s, dev mode %s, shows Sign-in & security: %s", async (_name, dev, shown) => {
    mode.dev = dev;
    const { result } = renderHook(() => useEnabledSettingsSections(), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.liveSections.some((section) => section.id === "security")).toBe(shown);
    expect(result.current.navigationItems.some((item) => item.id === "security")).toBe(shown);
  });
});
