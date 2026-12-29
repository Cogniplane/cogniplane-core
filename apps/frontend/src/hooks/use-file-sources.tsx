"use client";

import { useQuery } from "@tanstack/react-query";

import type { FileSourceDefinition } from "../components/file-source-picker";
import { fetchIntegrationsAvailability } from "../lib/integrations-api";
import { queryKeys } from "../lib/query-keys";

// File-source registration. Each registered entry contributes one tile to
// the file-source picker UI. Private overlays register
// their own file-source factory at module load. The OSS subset has no
// registered factories and the picker simply shows nothing.
//
// Rules-of-hooks compliance: each factory's `useEntry` is invoked in the
// same order on every render (registration happens once at module load,
// before any render).

export type FileSourceFactoryInput = {
  selectedSessionId: string | null;
  /** True when this integration is enabled for the tenant (cheap local connection status). */
  enabled?: boolean;
  /** True only when the file-source picker modal is open (gates upstream provider browse/search queries). */
  isOpen?: boolean;
  onError: (message: string) => void;
  onRefreshArtifacts: () => Promise<void>;
  onImportedArtifact: (artifactId: string) => void;
};

export type FileSourceFactory = {
  /**
   * Integration id the source is gated by — pulled from the
   * `/me/integrations-availability` response. When the id is not in the
   * tenant's enabled set the factory's `useEntry` is still called (to keep
   * hook order stable) but its result is discarded.
   */
  integrationId: string;
  /**
   * Hook that returns the rendered file-source definition. Called once
   * per render of `useFileSources` regardless of whether the integration
   * is enabled — implementations should short-circuit network calls
   * internally.
   */
  useEntry: (input: FileSourceFactoryInput) => FileSourceDefinition;
};

const factories: FileSourceFactory[] = [];

export function registerFileSource(factory: FileSourceFactory): void {
  if (factories.some((f) => f.integrationId === factory.integrationId)) return;
  factories.push(factory);
}

// Must run every render, never memoized: each factory's `useEntry` returns
// fresh closures (search state, selected session) that go stale if cached.
export function selectEnabledFileSources(
  entries: ReadonlyArray<{ factory: FileSourceFactory; entry: FileSourceDefinition }>,
  enabledIntegrationIds: ReadonlyArray<string>
): FileSourceDefinition[] {
  const enabledIds = new Set(enabledIntegrationIds);
  return entries
    .filter(({ factory }) => enabledIds.has(factory.integrationId))
    .map(({ entry }) => entry);
}

export function useFileSources(input: Omit<FileSourceFactoryInput, "enabled"> & { isOpen?: boolean }) {
  const availabilityQuery = useQuery({
    queryKey: queryKeys.settings.integrationsAvailability(),
    queryFn: fetchIntegrationsAvailability
  });

  const enabledIntegrationIds = (availabilityQuery.data ?? []).map((view) => view.id);
  const enabledIdSet = new Set(enabledIntegrationIds);

  // Call every registered factory unconditionally to keep hook order stable.
  // Pass `enabled` for lightweight connection status and `isOpen` so closed
  // pickers skip upstream Graph/provider browsing queries.
  const entries = factories.map((factory) => ({
    factory,
    entry: factory.useEntry({
      ...input,
      enabled: enabledIdSet.has(factory.integrationId),
      isOpen: Boolean(input.isOpen)
    })
  }));

  const sources = selectEnabledFileSources(entries, enabledIntegrationIds);

  return {
    sources,
    isLoading: availabilityQuery.isLoading
  };
}
