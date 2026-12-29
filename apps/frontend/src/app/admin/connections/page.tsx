"use client";

import { useSearchParams } from "next/navigation";
import { AdminIntegrationsSection } from "../../../components/admin/integrations/admin-integrations-section";
import { AdminMcpContent } from "../../../components/admin/mcp/admin-mcp-content";

export default function AdminConnectionsPage() {
  const params = useSearchParams();
  return (
    <div className="flex flex-col gap-5 pt-5">
      <AdminMcpContent targetServerId={params.get("connection")} />
      <AdminIntegrationsSection />
    </div>
  );
}
