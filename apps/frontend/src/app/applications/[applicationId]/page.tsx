"use client";

import { useParams } from "next/navigation";

import { ApplicationReportView } from "../../../components/applications/application-report-view";

export default function ApplicationDetailPage() {
  const params = useParams<{ applicationId: string }>();
  const applicationId = typeof params.applicationId === "string" ? params.applicationId : "";
  return <ApplicationReportView applicationId={applicationId} />;
}
