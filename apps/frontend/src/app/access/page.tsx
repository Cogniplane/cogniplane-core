import { AuthGuard } from "../../lib/auth-guard";
import { ConsolePageHeader } from "../../components/console-page-header";
import { WorkAccessView } from "../../components/work-access-view";

export default async function AccessPage({ searchParams }: { searchParams: Promise<{ team?: string | string[] }> }) {
  const { team } = await searchParams;
  return (
    <AuthGuard>
      <main className="mx-auto min-h-dvh max-w-5xl px-4 py-6 text-on-surface sm:px-8">
        <ConsolePageHeader title="Access" destinations={["home", "settings", "admin"]} />
        <WorkAccessView team={typeof team === "string" ? team : undefined} />
      </main>
    </AuthGuard>
  );
}
