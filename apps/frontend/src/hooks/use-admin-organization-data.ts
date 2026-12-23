"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import {
  getTenantDetails,
  updateTenantProviderKey
} from "../lib/admin-api";
import { toErrorMessage } from "../lib/error-utils";
import { queryKeys } from "../lib/query-keys";
import type { ModelProvider } from "@cogniplane/shared-types";
import { MODEL_PROVIDER_META } from "@cogniplane/shared-types";

// Per-provider save keys are `save-<provider>-key` so they line up with
// providerKeyBusyKey() in provider-key-rows.tsx.
type MutationKey = `save-${ModelProvider}-key`;

type OrgMutationContext = {
  key: MutationKey;
  successMessage?: string;
  errorFallback: string;
};

export function useAdminOrganizationData() {
  const queryClient = useQueryClient();
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [successKey, setSuccessKey] = useState<MutationKey | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<MutationKey | null>(null);
  const [activeMutation, setActiveMutation] = useState<MutationKey | null>(null);

  const tenantQuery = useQuery({
    queryKey: queryKeys.admin.tenant(),
    queryFn: getTenantDetails
  });

  const invalidateTenant = () =>
    queryClient.invalidateQueries({ queryKey: queryKeys.admin.tenant() });

  const run = async <T>(ctx: OrgMutationContext, fn: () => Promise<T>): Promise<T | undefined> => {
    setActiveMutation(ctx.key);
    setMutationError(null);
    setErrorKey(null);
    setSuccessMessage(null);
    setSuccessKey(null);
    try {
      const result = await fn();
      if (ctx.successMessage) {
        setSuccessMessage(ctx.successMessage);
        setSuccessKey(ctx.key);
      }
      return result;
    } catch (error) {
      setMutationError(toErrorMessage(error, ctx.errorFallback));
      setErrorKey(ctx.key);
      setSuccessMessage(null);
      setSuccessKey(null);
      return undefined;
    } finally {
      setActiveMutation(null);
    }
  };

  const tenantLoadError = tenantQuery.error
    ? toErrorMessage(tenantQuery.error, "Failed to load organization details.")
    : null;

  return {
    tenant: tenantQuery.data ?? null,
    tenantLoading: tenantQuery.isPending,
    tenantLoadError,
    retryTenantLoad: () => tenantQuery.refetch(),
    mutationError,
    errorKey,
    busyKey: activeMutation,
    error: mutationError ?? tenantLoadError,
    successMessage,
    successKey,
    handleSaveProviderKey: async (provider: ModelProvider, apiKey: string) => {
      const label = MODEL_PROVIDER_META[provider].label;
      // An empty key is the removal path (the backend clears the stored key).
      const removing = apiKey.trim() === "";
      return (await run(
        {
          key: `save-${provider}-key`,
          successMessage: removing
            ? `${label} API key removed.`
            : `${label} API key saved.`,
          errorFallback: removing
            ? `Failed to remove ${label} API key.`
            : `Failed to save ${label} API key.`
        },
        async () => {
          await updateTenantProviderKey({ provider, apiKey });
          // Key presence feeds both the admin key-source pills and the chat catalog.
          await Promise.all([
            invalidateTenant(),
            queryClient.invalidateQueries({ queryKey: queryKeys.models.all })
          ]);
          return true;
        }
      )) === true;
    }
  };
}
