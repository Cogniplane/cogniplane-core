"use client";

import { useEffect } from "react";
import { DEV_MODE } from "../../lib/dev-mode";
import { authDestination } from "../../lib/auth-destination";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../../lib/auth-context";
import { fetchAuthConfig } from "../../lib/local-auth-api";
import { queryKeys } from "../../lib/query-keys";
import { InstallationWizard } from "../../components/auth/installation-wizard";
import { LoginView } from "../../components/auth/login-view";

export default function LoginPage() {
  const router = useRouter();
  const destination = authDestination(useSearchParams());
  const { user, completeLogin } = useAuth();
  const configQuery = useQuery({ queryKey: queryKeys.auth.config(), queryFn: fetchAuthConfig, retry: 1 });
  // A refresh can restore the session after a reload or a lost response.
  // Wait for /auth/me before continuing, including after MFA or enrollment.
  useEffect(() => {
    if (user && !DEV_MODE) router.replace(destination);
  }, [user, destination, router]);
  const onSignedIn = completeLogin;
  if (configQuery.data?.setupAvailable) {
    return <InstallationWizard passkeys={configQuery.data.passkeys} onSignedIn={onSignedIn} />;
  }
  return <LoginView destination={destination} config={configQuery.data ?? null} configError={configQuery.isError} onConfigRetry={() => configQuery.refetch()} onSignedIn={onSignedIn} />;
}
