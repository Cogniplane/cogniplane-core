"use client";

import { useRef, useState } from "react";

import { createAdminArtifactDownload } from "../lib/admin-api";
import { API_URL } from "../lib/api-client";

/**
 * Admin downloads of member files, one state for each file. A second click on
 * a file whose download is being prepared does nothing. A failure stays with
 * its file until the next attempt.
 */
export function useAdminArtifactDownload() {
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const active = useRef(new Set<string>());
  const [errors, setErrors] = useState<Record<string, string>>({});

  const download = async (artifactId: string) => {
    if (active.current.has(artifactId)) return;
    active.current.add(artifactId);
    setBusyIds(new Set(active.current));
    setErrors(current => ({ ...current, [artifactId]: "" }));
    try {
      const handle = await createAdminArtifactDownload(artifactId);
      // Not an internal Next route. API_URL is the backend origin: a different
      // port in dev, a different domain in production. A full browser
      // navigation is what we want here, so the browser follows the signed URL
      // and takes the attachment. The lint rule fires because the template
      // literal starts with an expression, leaving an empty static prefix, so
      // the rule reads the URL as relative. Same reasoning as
      // use-artifact-actions.ts.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- absolute cross-origin download URL, see above
      window.location.assign(`${API_URL}${handle.url}`);
    } catch (err) {
      setErrors(current => ({ ...current, [artifactId]: err instanceof Error ? err.message : "Failed to start download." }));
    } finally {
      active.current.delete(artifactId);
      setBusyIds(new Set(active.current));
    }
  };

  return { busyIds, errors, download };
}
