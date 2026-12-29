import type { ReactNode } from "react";
import { AuthGuard } from "../../lib/auth-guard";
import { HomeHeader } from "../../components/home-header";

export default function ReaderLayout({ children }: { children: ReactNode }) {
  return (
    <AuthGuard>
      <main className="min-h-dvh bg-background text-on-surface">
        <div className="mx-auto max-w-5xl px-4 pb-12 sm:px-8">
          <HomeHeader />
          {children}
        </div>
      </main>
    </AuthGuard>
  );
}
