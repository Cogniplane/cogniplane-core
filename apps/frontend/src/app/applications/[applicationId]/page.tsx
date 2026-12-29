"use client";

import { useParams, useSearchParams } from "next/navigation";

import { ApplicationReportView } from "../../../components/applications/application-report-view";

export default function ApplicationDetailPage() {
  const params = useParams<{ applicationId: string }>();
  const run = useSearchParams().get("run");
  const applicationId = typeof params.applicationId === "string" ? params.applicationId : "";
  return <ApplicationReportView key={applicationId + ":" + (run ?? "")} applicationId={applicationId} linkedRun={run} />;
}
