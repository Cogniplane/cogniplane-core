"use client";

import { useEffect, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { LoaderCircleIcon } from "lucide-react";

import Link from "next/link";
import { authHref } from "./auth-destination";
import { useAuth, type AuthUser } from "./auth-context";

type Role = AuthUser["role"];

export function AuthGuard({
  children,
  requiredRoles
}: {
  children: ReactNode;
  requiredRoles?: Role[];
}) {
  const { user, isLoading, sessionUnavailable } = useAuth();
  const router = useRouter();

  const authorized = !requiredRoles || (user !== null && requiredRoles.includes(user.role));

  useEffect(() => {
    if (!isLoading && !user && !sessionUnavailable) {
      router.replace(authHref("/login", window.location.pathname + window.location.search));
    }
  }, [user, isLoading, sessionUnavailable, router]);

  if (isLoading) {
    return (
      <div role="status" className="flex min-h-dvh items-center justify-center gap-2 bg-background text-sm text-on-surface-variant">
        <LoaderCircleIcon aria-hidden="true" className="size-4 text-brand motion-safe:animate-spin" />
        Checking your session…
      </div>
    );
  }

  if ((!user && sessionUnavailable) || (user && !authorized)) {
    return (
      <main className="mx-auto flex min-h-svh max-w-md flex-col items-start justify-center gap-4 px-6">
        <h1 className="text-2xl font-semibold">{user ? "Page unavailable" : "Could not check your session"}</h1>
        {user ? (
          <>
            <p role="alert">Your account does not have access to this page.</p>
            <Link className="text-brand-strong underline" href="/">Go to Home</Link>
          </>
        ) : (
          <>
            <p role="alert">Check your connection and try again. Your link is still here.</p>
            <button className="text-brand-strong underline" onClick={() => window.location.reload()}>Try again</button>
          </>
        )}
      </main>
    );
  }
  if (!user) return null;

  return <>{children}</>;
}
