import { ReaderReportSchema, SharedReportsSchema } from "@cogniplane/shared-types";
import { requestJson } from "./api-client";

export function reportPath(reportId: string, publicationId?: string) {
  const path = "/reports/" + encodeURIComponent(reportId);
  return publicationId ? path + "/periods/" + encodeURIComponent(publicationId) : path;
}

export function listSharedReports(signal: AbortSignal) {
  return requestJson("/reports", SharedReportsSchema, { signal, cache: "no-store" });
}

export function getReaderReport(reportId: string, publicationId: string | undefined, signal: AbortSignal) {
  return requestJson(reportPath(reportId, publicationId), ReaderReportSchema, { signal, cache: "no-store" });
}
