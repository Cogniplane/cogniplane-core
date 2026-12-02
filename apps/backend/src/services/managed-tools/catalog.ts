// Managed-tool catalog registry.
//
// Each per-domain module (session-tools, github-tools, notion-tools, ...)
// owns its catalog entries; bootstrap (register-builtin-managed-tools.ts, or
// a built-in connector module) registers them via `catalog.register(entries)`. A private overlay package
// can register additional entries by calling the same method on the shared
// instance — without forking core.
//
// Tools whose authorization is governed by the per-tenant Agent settings
// checklist set `tenantConfigurable: true`. Integration-owned tools
// (for example GitHub and Notion) are gated by the integrations system and
// must NOT appear in the Agent settings picker — checking one there would
// bypass `tenant_integrations` read/write toggles and readiness checks.

import type { ManagedToolAppResource } from "./types.js";

export type ManagedToolCatalogEntry = {
  name: string;
  description: string;
  readOnly: boolean;
  tenantConfigurable: boolean;
  /**
   * Policy Center category. It must equal the domain key of the factory that
   * creates the tool: the graph evaluates policy with this value before the
   * call, and the gateway evaluates it with the factory key.
   */
  category: string;
  appResource?: ManagedToolAppResource;
  /** See ManagedToolDefinition.requiresUserApproval. The runtime reads it before the call. */
  requiresUserApproval?: boolean;
};

export class ManagedToolCatalog {
  private readonly entries = new Map<string, ManagedToolCatalogEntry>();

  private frozen = false;

  freeze(): void {
    this.frozen = true;
  }

  register(entries: readonly ManagedToolCatalogEntry[]): void {
    if (this.frozen) throw new Error("Managed tool catalog frozen. Register tools during bootstrap.");
    for (const entry of entries) {
      if (this.entries.has(entry.name)) {
        throw new Error(`Managed tool already registered: ${entry.name}`);
      }
      this.entries.set(entry.name, entry);
    }
  }

  listIds(): string[] {
    return Array.from(this.entries.keys());
  }

  listReadOnlyIds(): string[] {
    const out: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.readOnly) out.push(entry.name);
    }
    return out;
  }

  get(toolId: string): ManagedToolCatalogEntry | undefined {
    return this.entries.get(toolId);
  }

  listTenantConfigurable(): readonly ManagedToolCatalogEntry[] {
    const out: ManagedToolCatalogEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.tenantConfigurable) out.push(entry);
    }
    return out;
  }
}
