"use client";

import { useParams } from "next/navigation";
import { PublicationPage } from "../../../../components/applications/publication-page";

export default function ReviewPage() {
  const { applicationId } = useParams<{ applicationId: string }>();
  return <PublicationPage key={applicationId} applicationId={applicationId} />;
}
