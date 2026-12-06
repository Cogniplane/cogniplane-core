"use client";

import { Suspense } from "react";

import { AdminArtifactsSection } from "../../../components/admin/artifacts/admin-artifacts-section";

// AdminArtifactsSection reads URL filters inside a client Suspense boundary.
export default function AdminArtifactsPage() {
  return (
    <Suspense fallback={<p role="status" className="pt-5 text-sm text-on-surface-variant">Loading files…</p>}>
      <AdminArtifactsSection />
    </Suspense>
  );
}
