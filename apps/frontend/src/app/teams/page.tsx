import { AuthGuard } from "../../lib/auth-guard";
import { ConsolePageHeader } from "../../components/console-page-header";
import { Teams } from "../../components/teams";

export default async function TeamsPage({ searchParams }: { searchParams: Promise<{ team?: string | string[] }> }) {
  const { team } = await searchParams;
  const initialTeam = typeof team === "string" ? team : "";
  return (
    <AuthGuard>
      <main className="mx-auto min-h-dvh max-w-5xl px-4 py-6 text-on-surface sm:px-8">
        <ConsolePageHeader title="Teams" destinations={["home", "settings", "admin"]} />
        <Teams key={initialTeam} initialTeam={initialTeam} />
      </main>
    </AuthGuard>
  );
}
