import { ReportReader } from "../../../components/reports/report-reader";

export default async function LatestReport({ params }: { params: Promise<{ applicationId: string }> }) {
  const { applicationId } = await params;
  return <ReportReader reportId={applicationId} />;
}
