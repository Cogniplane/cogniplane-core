"use client";

// Overlay bootstrap. Registers:
//   1. The Microsoft 365 settings section: the account row on Connected
//      accounts, and the detail page that the host's generic
//      `/settings/[integrationId]` route renders at `/settings/microsoft`.
//   2. The Microsoft file-source factory in the file-source picker.
//   3. The "Microsoft import" origin label in the artifact panel.
//
// Imported as a side effect from the host frontend's
// `apps/frontend/src/overlays.ts`.

import dynamic from "next/dynamic";
import type { ReactNode } from "react";

import {
  type FileSourceConnectionState,
  type FileSourceDefinition,
  type FileSourceFactoryInput,
  registerArtifactOrigin,
  registerFileSource,
  registerSettingsSection
} from "../../../../apps/frontend/src/overlay-sdk/registration";

import { MicrosoftConnectedAccountRow } from "../components/microsoft-connected-account-row";
import { useMicrosoftFileSelector } from "../hooks/use-microsoft-file-selector";

// Lazy-load the file picker UI so routes outside the open picker do not pay its
// client bundle cost.
const MicrosoftFileSourceBody = dynamic(
  () => import("../components/microsoft-file-source").then((module) => ({ default: module.MicrosoftFileSourceBody })),
  {
    loading: () => <p role="status" className="text-sm text-on-surface-variant">Loading Microsoft 365 files…</p>
  }
);

// The settings page loads on demand. This file loads on every page, and only
// /settings/microsoft needs the page code.
const SettingsMicrosoftPage = dynamic(() => import("../pages/microsoft-settings"), {
  loading: () => <p role="status" className="text-sm text-on-surface-variant">Loading Microsoft 365 settings…</p>
});

registerSettingsSection({
  id: "microsoft",
  label: "Microsoft 365",
  kind: "integration",
  accountRow: MicrosoftConnectedAccountRow,
  detail: SettingsMicrosoftPage,
  subtitle: "Link OneDrive, SharePoint, and Graph integrations."
});

// The import route stores `detail.source = "microsoft"` on each artifact.
registerArtifactOrigin({ detailSource: "microsoft", label: "Microsoft import", tone: "accent" });

registerFileSource({
  integrationId: "microsoft",
  useEntry: (input: FileSourceFactoryInput): FileSourceDefinition => {
    const microsoft = useMicrosoftFileSelector(input);
    const userConnection = microsoft.connectionStatus?.userConnection ?? null;
    const connection: FileSourceConnectionState = microsoft.isLoadingConnectionStatus
      ? {
          kind: "loading",
          label: "Checking Microsoft 365 connection…"
        }
      : userConnection
        ? {
            kind: "connected",
            label:
              userConnection.microsoftDisplayName ??
              userConnection.microsoftEmail ??
              "Microsoft user"
          }
        : {
            kind: "disconnected",
            label:
              "Connect Microsoft in settings to import deterministic context from OneDrive and SharePoint.",
            settingsHref: "/settings/microsoft"
          };

    const renderBody = ({
      selectedSessionId
    }: {
      selectedSessionId: string | null;
    }): ReactNode => (
      <MicrosoftFileSourceBody
        browseItems={microsoft.browseItems}
        browseStack={microsoft.browseStack}
        importFile={microsoft.importFile}
        importingItemId={microsoft.importingItemId}
        isLoadingBrowse={microsoft.isLoadingBrowse}
        isLoadingSites={microsoft.isLoadingSites}
        isSearching={microsoft.isSearching}
        navigateToBreadcrumb={microsoft.navigateToBreadcrumb}
        openFolder={microsoft.openFolder}
        openOneDriveRoot={microsoft.openOneDriveRoot}
        openSite={microsoft.openSite}
        refreshSites={microsoft.refreshSites}
        runSearch={microsoft.runSearch}
        searchQuery={microsoft.searchQuery}
        searchResults={microsoft.searchResults}
        selectedSessionId={selectedSessionId}
        setSearchQuery={microsoft.setSearchQuery}
        setSiteSearch={microsoft.setSiteSearch}
        siteSearch={microsoft.siteSearch}
        sites={microsoft.sites}
      />
    );

    return {
      id: "microsoft",
      label: "Microsoft 365",
      description: "OneDrive and SharePoint",
      connection,
      renderBody
    };
  }
});
