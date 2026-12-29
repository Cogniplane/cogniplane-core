"use client";

import { useAuth } from "../lib/auth-context";
import { AccountMenu } from "./account-menu";
import { QuickJump } from "./quick-jump/quick-jump";
import { ThemeToggle } from "./theme-toggle";

export function HomeHeader() {
  const { user } = useAuth();
  return (
    <header className="flex items-center gap-2 border-b border-outline-variant py-4">
      <span className="mr-auto truncate font-semibold">{user?.tenantName || "Cogniplane"}</span>
      <QuickJump />
      <ThemeToggle />
      <AccountMenu destinations={["settings", "admin"]} />
    </header>
  );
}
