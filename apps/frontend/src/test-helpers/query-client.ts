import { QueryClient, type QueryClientConfig } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { onTestFinished } from "vitest";

export function createTestQueryClient(
  options: QueryClientConfig = { defaultOptions: { queries: { retry: false } } }
) {
  const client = new QueryClient(options);
  onTestFinished(() => client.clear());
  return client;
}

// renderHook updates result.current without changing the DOM. The mutation
// observer cannot wake waitFor, so the default 50 ms poll costs a full tick
// even when a query finishes immediately. Keep the usual timeout.
export const waitForHook: typeof waitFor = (check, options) =>
  waitFor(check, { interval: 5, ...options });
