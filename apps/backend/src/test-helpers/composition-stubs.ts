export const noIntegrationTools = {
  resolveSessionIntegrations: async () => ({ toolIds: [], accounts: {} })
};

const unexpectedSpendingCall = async () => { throw new Error("This turn has no spending reservation."); };

export const testTurnControls = {
  policyService: {
    evaluate: async () => ({
      outcome: "allow" as const, matchedRuleId: null, matchedRuleName: null, gating: false, explanation: null
    })
  },
  modelSpending: {
    reserve: async () => null,
    startCall: unexpectedSpendingCall,
    completeCall: unexpectedSpendingCall,
    failCall: unexpectedSpendingCall,
    finish: unexpectedSpendingCall
  },
  toolContexts: {
    extend: async (_tenantId: string, _contextId: string, ttlMs: number) => new Date(Date.now() + ttlMs).toISOString(),
    liveness: async () => "live" as const
  },
  activeTurns: { keepAlive() {}, snapshot: () => new Set<string>() }
};
