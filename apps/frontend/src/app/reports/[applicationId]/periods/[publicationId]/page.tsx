import { ReportReader } from "../../../../../components/reports/report-reader";

export default async function ReportPeriod({
  params
}: {
  params: Promise<{ applicationId: string; publicationId: string }>;
}) {
  const { applicationId, publicationId } = await params;
  return <ReportReader reportId={applicationId} publicationId={publicationId} />;
}
