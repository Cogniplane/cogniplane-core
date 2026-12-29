"use client";

import { ProfileSection } from "@/components/profile-section";
import { SecuritySection } from "@/components/security-section";
import { useAuth } from "@/lib/auth-context";
import { DEV_MODE } from "@/lib/dev-mode";

export default function SettingsSecurityPage() {
  const { user } = useAuth();
  if (!user) return null;
  if (DEV_MODE) {
    return <p className="text-sm text-on-surface-variant">This build uses a development identity, so there is no account to manage.</p>;
  }
  // Remount on a change of account, so no state carries over to another user.
  return (
    <div key={`${user.tenantId}:${user.userId}`} className="space-y-8">
      <ProfileSection />
      <SecuritySection />
    </div>
  );
}
