export type AdminSkillRevisionRecord = {
  skillRevisionId: number;
  skillId: string;
  revisionNumber: number;
  sourceType: string;
  sourceLabel: string | null;
  bundleName: string | null;
  bundleStorageUri: string | null;
  bundleHash: string;
  validationStatus: string;
  validationMessages: Array<Record<string, unknown>>;
  reviewStatus: string;
  reviewNotes: string | null;
  metadata: Record<string, unknown>;
  createdBy: string;
  createdAt: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  activatedAt: string | null;
};

export type ActiveRuntimeSkillReference = {
  sessionId: string;
  skillId: string;
  revisionId: number | null;
  bundleHash: string | null;
};
