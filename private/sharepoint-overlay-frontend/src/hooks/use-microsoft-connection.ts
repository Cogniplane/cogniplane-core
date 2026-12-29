"use client";

import {
  confirmMicrosoftConnection,
  createMicrosoftAuthorizationUrl,
  deleteMicrosoftConnection,
  fetchMicrosoftConnectionStatus
} from "../lib/settings-api";
import { useOAuthConnection } from "../../../../apps/frontend/src/overlay-sdk/oauth-settings";
import { microsoftQueryKeys } from "../lib/query-keys";

export function useMicrosoftConnection() {
  return useOAuthConnection({
    queryKey: microsoftQueryKeys.settings(),
    fetchStatus: fetchMicrosoftConnectionStatus,
    createAuthorizationUrl: createMicrosoftAuthorizationUrl,
    deleteConnection: deleteMicrosoftConnection,
    confirmConnection: async (status) => {
      const account = status.userConnection?.microsoftUserId;
      if (!account) return;
      return confirmMicrosoftConnection(account);
    },
    messages: {
      load: "Failed to load Microsoft connection status.",
      connect: "Failed to start Microsoft authorization.",
      disconnect: "Failed to disconnect Microsoft account.",
      confirm: "Failed to confirm the Microsoft connection."
    }
  });
}
