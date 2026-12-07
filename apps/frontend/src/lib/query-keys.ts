export const queryKeys = {
  auth: {
    /** Login types this installation offers (GET /auth/config). */
    config: () => ["auth", "config"] as const
  },
  projects: {
    all: ["projects"] as const,
    // Without filters: the prefix of every project list key.
    list: (filters?: { archived: boolean; q: string; editable?: boolean }) =>
      filters ? [...queryKeys.projects.all, "list", filters] as const : [...queryKeys.projects.all, "list"] as const,
    // Every paged library key starts with this prefix, so one invalidation refreshes them all.
    library: (projectId: string) => ["projects", projectId, "library"] as const,
    libraryFiles: (projectId: string, filters: Record<string, unknown>) =>
      [...queryKeys.projects.library(projectId), "files", filters] as const,
    libraryFolders: (projectId: string, filters: Record<string, unknown>) =>
      [...queryKeys.projects.library(projectId), "folders", filters] as const,
    libraryFolder: (projectId: string, folderId: string) =>
      [...queryKeys.projects.library(projectId), "folder", folderId] as const,
    libraryPicker: (projectId: string, filters: Record<string, unknown>) =>
      [...queryKeys.projects.library(projectId), "picker", filters] as const,
    librarySelection: (projectId: string, fileIds: string[]) =>
      [...queryKeys.projects.library(projectId), "selection", fileIds] as const,
    artifacts: (projectId: string) => ["projects", projectId, "artifacts"] as const,
    instructionsStatus: (projectId: string) => ["projects", projectId, "instructions-status"] as const
  },
  admin: {
    all: ["admin"] as const,
    history: () => [...queryKeys.admin.all, "history"] as const,
    historyList: (filters: object) => [...queryKeys.admin.history(), "list", filters] as const,
    historyRecent: (filters: object, limit: number) => [...queryKeys.admin.history(), "recent", filters, limit] as const,
    historyDetail: (eventId: string, compareTo?: string) => [...queryKeys.admin.history(), "detail", eventId, compareTo ?? null] as const,
    skills: () => [...queryKeys.admin.all, "skills"] as const,
    skillSubmissions: (tenantId: string, userId: string) =>
      [...queryKeys.admin.all, "skill-submissions", tenantId, userId] as const,
    skillRevisions: (skillId: string) =>
      [...queryKeys.admin.all, "skills", skillId, "revisions"] as const,
    marketplace: () => [...queryKeys.admin.all, "marketplace"] as const,
    mcpServers: () => [...queryKeys.admin.all, "mcp-servers"] as const,
    mcpWidgetDomains: (serverId: string) => [...queryKeys.admin.all, "mcp-widget-domains", serverId] as const,
    managedTools: () => [...queryKeys.admin.all, "managed-tools"] as const,
    tenant: () => [...queryKeys.admin.all, "tenant"] as const,
    tenantSettings: () => [...queryKeys.admin.all, "tenant-settings"] as const,
    mfaPolicy: () => [...queryKeys.admin.all, "mfa-policy"] as const,
    openRouterModels: () => [...queryKeys.admin.all, "openrouter-models"] as const,
    users: () => [...queryKeys.admin.all, "users"] as const,
    // Keyed by tenant and target so one person's result never shows for another.
    personAccessAll: () => [...queryKeys.admin.all, "person-access"] as const,
    personAccess: (tenantId: string, userId: string) =>
      [...queryKeys.admin.personAccessAll(), tenantId, userId] as const,
    runtimeSessions: () => [...queryKeys.admin.all, "runtime", "sessions"] as const,
    runtimeConfig: () => [...queryKeys.admin.all, "runtime", "config"] as const,
    sessions: <T extends object>(params?: T) =>
      [...queryKeys.admin.all, "sessions", params ?? {}] as const,
    artifacts: <T extends object>(params?: T) =>
      [...queryKeys.admin.all, "artifacts", params ?? {}] as const,
    sessionDetail: (sessionId: string) =>
      [...queryKeys.admin.all, "sessions", "detail", sessionId] as const,
    integrations: () => [...queryKeys.admin.all, "integrations"] as const,
    piiMetricsAll: () => [...queryKeys.admin.all, "pii", "metrics"] as const,
    piiMetrics: (params: { range: string; from?: string; to?: string }) =>
      [...queryKeys.admin.piiMetricsAll(), params] as const,
    piiTop: (params: {
      range: string;
      from?: string;
      to?: string;
      groupBy: "user" | "session";
      limit?: number;
    }) => [...queryKeys.admin.all, "pii", "top", params] as const,
    piiRecent: (params: {
      range: string;
      from?: string;
      to?: string;
      actions?: string[];
      limit?: number;
    }) => [...queryKeys.admin.all, "pii", "recent", params] as const,
    piiJobsStats: (params: { range: string; from?: string; to?: string }) =>
      [...queryKeys.admin.all, "pii", "jobs/stats", params] as const,
    piiProviderStatus: () => [...queryKeys.admin.all, "pii", "provider-status"] as const,
    policyRules: () => [...queryKeys.admin.all, "policy", "rules"] as const,
    // Params are the serializable decisions filter+paging shape; passed verbatim
    // so two different filter sets get distinct cache entries.
    policyDecisions: <T extends object>(params?: T) =>
      [...queryKeys.admin.all, "policy", "decisions", params ?? {}] as const,
    policyDecision: (decisionId: string) =>
      [...queryKeys.admin.all, "policy", "decision", decisionId] as const,
    policyLint: () => [...queryKeys.admin.all, "policy", "lint"] as const,
    policyMonitorSummary: () => [...queryKeys.admin.all, "policy", "monitor-summary"] as const,
    tokenUsage: (days: number) =>
      [...queryKeys.admin.all, "reports", "token-usage", { days }] as const,
    // Every model budget key starts with this prefix, so one invalidation
    // refreshes the Usage panel and the Overview queue together.
    modelSpending: () => [...queryKeys.admin.all, "model-spending"] as const,
    modelSpendingMonth: (utcMonth: string) =>
      [...queryKeys.admin.all, "model-spending", utcMonth] as const,
    memberMonthUsage: (userId: string) =>
      [...queryKeys.admin.all, "reports", "token-usage", { userId, period: "current_month" }] as const,
    messageFeedback: (days: number) =>
      [...queryKeys.admin.all, "reports", "message-feedback", { days }] as const
  },
  settings: {
    all: ["settings"] as const,
    overview: () => [...queryKeys.settings.all, "overview"] as const,
    security: () => [...queryKeys.settings.all, "security"] as const,
    passkeys: () => [...queryKeys.settings.all, "passkeys"] as const,
    sections: () => [...queryKeys.settings.all, "sections"] as const,
    scheduledJobs: () => [...queryKeys.settings.all, "scheduled-jobs"] as const,
    scheduledJobRuns: (jobId: string) =>
      [...queryKeys.settings.all, "scheduled-jobs", jobId, "runs"] as const,
    github: () => [...queryKeys.settings.all, "github"] as const,
    // The account is in the key: the listing of one GitHub account must not
    // show for another one after a reconnect.
    githubRepositories: (githubUserId: string) =>
      [...queryKeys.settings.all, "github", "repositories", githubUserId] as const,
    notion: () => [...queryKeys.settings.all, "notion"] as const,
    jira: () => [...queryKeys.settings.all, "jira"] as const,
    jiraAccounts: () => [...queryKeys.settings.all, "jira", "accounts"] as const,
    tokenUsage: (days: number) =>
      [...queryKeys.settings.all, "reports", "token-usage", { days }] as const,
    integrationsAvailability: () =>
      [...queryKeys.settings.all, "integrations-availability"] as const
  },
  sessions: {
    all: ["sessions"] as const,
    archived: () => [...queryKeys.sessions.all, "archived"] as const,
    list: (scope?: string) =>
      scope ? ([...queryKeys.sessions.all, "list", scope] as const) : ([...queryKeys.sessions.all, "list"] as const),
    detail: (sessionId: string) => [...queryKeys.sessions.all, "detail", sessionId] as const,
    messages: (sessionId: string) =>
      [...queryKeys.sessions.all, "detail", sessionId, "messages"] as const,
    artifacts: (sessionId: string) =>
      [...queryKeys.sessions.all, "detail", sessionId, "artifacts"] as const,
    approvals: (sessionId: string) =>
      [...queryKeys.sessions.all, "detail", sessionId, "approvals"] as const
  },
  // Everything derived from the tenant's model availability shares this prefix,
  // so one invalidateQueries({ queryKey: queryKeys.models.all }) refreshes the
  // chat catalog and the admin key-source view together.
  models: {
    all: ["models"] as const,
    list: () => [...queryKeys.models.all, "list"] as const,
    adminCatalog: () => [...queryKeys.models.all, "admin-catalog"] as const
  },
  artifacts: {
    all: ["artifacts"] as const,
    relationships: (artifactId: string, cursor: string | null) =>
      [...queryKeys.artifacts.all, "relationships", artifactId, cursor] as const,
    browse: <T extends object>(params?: T) =>
      [...queryKeys.artifacts.all, "browse", params ?? {}] as const
  }
} as const;
