import { z } from 'zod';

export const ticketStatuses = [
  'CREATED',
  'ANALYZING',
  'NEEDS_INFO',
  'PLAN_READY',
  'AWAITING_APPROVAL',
  'CHANGES_REQUESTED',
  'APPROVED',
  'QUEUED',
  'IN_PROGRESS',
  'PAUSED',
  'BLOCKED',
  'REVIEW',
  'DONE',
  'FAILED',
  'CANCELLED',
] as const;
export const jobStatuses = [
  'PENDING',
  'CLAIMED',
  'RUNNING',
  'INTERRUPTING',
  'PAUSED',
  'BLOCKED',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;
export const modes = ['READ_ONLY', 'ISOLATED_WRITE', 'WORKSPACE_WRITE'] as const;
export type TicketStatus = (typeof ticketStatuses)[number];
export type JobStatus = (typeof jobStatuses)[number];
export type ExecutionMode = (typeof modes)[number];
export type Role = 'ASSISTANT' | 'MONITOR' | 'DEVELOPER';
export const testScopes = ['NONE', 'MINIMAL', 'TARGETED', 'FULL'] as const;
export type TestScope = (typeof testScopes)[number];
export const testScopeLabels: Record<TestScope, string> = {
  NONE: '不回归',
  MINIMAL: '最小验证',
  TARGETED: '按影响范围',
  FULL: '全量回归',
};
export const regressionScopeLabels: Record<TestScope, string> = {
  NONE: '不回归',
  MINIMAL: '最小回归',
  TARGETED: '影响范围回归',
  FULL: '全量回归',
};
export const preparationInput = z.object({
  resultId: z.string().min(1).nullable(),
  includeChanges: z.boolean(),
  workspaceHash: z.string().optional(),
  testScope: z.enum(testScopes).default('TARGETED'),
});
export type PreparationInput = z.input<typeof preparationInput>;
export const testCoverageSchema = z.object({
  scope: z.enum(testScopes),
  reason: z.string().trim().min(1).max(4000),
  covered: z.array(z.string().trim().min(1).max(2000)).max(100),
  omitted: z
    .array(
      z.object({
        check: z.string().trim().min(1).max(2000),
        reason: z.string().trim().min(1).max(2000),
        required: z.boolean().default(false),
      }),
    )
    .max(100)
    .default([]),
  references: z
    .array(
      z.object({
        runId: z.string().min(1),
        reason: z.string().trim().min(1).max(2000),
      }),
    )
    .max(30)
    .default([]),
});
export type TestCoverage = z.infer<typeof testCoverageSchema>;
export type PlanContent = {
  summary: string;
  steps: string[];
  risks: string[];
  affectedFiles: string[];
};
export const planContentSchema = z.object({
  summary: z.string().min(1),
  steps: z.array(z.string().min(1)).min(1),
  risks: z.array(z.string()),
  affectedFiles: z.array(z.string()),
});
export const executionReportSchema = z.object({
  outcome: z.enum(['COMPLETED', 'BLOCKED', 'FAILED']),
  summary: z.string().min(1),
  tests: z.array(
    z.object({
      command: z.string(),
      result: z.enum(['PASSED', 'FAILED', 'NOT_RUN']),
      details: z.string(),
    }),
  ),
  remaining: z.array(z.string()),
  diagnostics: z.array(z.string().trim().min(1)).default([]),
  coverage: testCoverageSchema.optional(),
});
export const developerSettings = z.object({
  developerMode: z.enum(['NATIVE', 'DOCKER']).default('NATIVE'),
  developerImage: z
    .string()
    .trim()
    .max(200)
    .regex(/^(?:[a-z0-9][a-z0-9._:/@-]*|Dockerfile)$/)
    .default('dev-workbench/developer:1'),
  parallelTickets: z.number().int().min(1).max(3).default(3),
});
export const projectInput = z.object({
  ...developerSettings.shape,
  name: z.string().trim().min(1).max(100),
  repositoryPath: z.string().min(1),
  description: z.string().max(4000).default(''),
  defaultBranch: z.string().optional(),
  reviewBatchSize: z.number().int().min(0).max(100).default(3),
  deploymentMode: z.enum(['AUTO', 'NONE']).default('AUTO'),
  deploymentConfigPath: z.string().min(1).default('.workbench/deploy.json'),
});
export const ticketInput = z.object({
  testScope: z.enum(testScopes).default('TARGETED'),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(30000),
  executionAuthorization: z.enum(['REQUIRES_APPROVAL', 'AUTHORIZED']).default('REQUIRES_APPROVAL'),
  conversationId: z.string().optional(),
  dependsOn: z.array(z.string().min(1)).max(50).default([]),
});
export const ticketDraftInput = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(2000),
});
export type TicketDraft = z.infer<typeof ticketDraftInput> & {
  id: string;
  ticketId: string | null;
  executionAuthorization: 'REQUIRES_APPROVAL' | 'AUTHORIZED' | null;
};
export const ticketBatchInput = z.object({
  tickets: z
    .array(
      ticketDraftInput.extend({
        key: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
        dependsOn: z.array(z.string().min(1)).max(50).default([]),
      }),
    )
    .min(1)
    .max(20),
});
export type TicketDraftBatch = {
  id: string;
  tickets: (z.infer<typeof ticketBatchInput>['tickets'][number] & { ticketId: string | null })[];
  executionAuthorization: 'REQUIRES_APPROVAL' | 'AUTHORIZED' | null;
};
export const actionInput = z.object({
  description: z.string().trim().min(1).max(30000),
  type: z.enum(['INVESTIGATION', 'MAINTENANCE', 'COMMAND']).default('MAINTENANCE'),
  executionMode: z.enum(modes).default('WORKSPACE_WRITE'),
  testScope: z
    .enum(testScopes)
    .optional()
    .describe(
      '验证范围：NONE 不回归（仅用户明确要求不运行回归测试时）；MINIMAL 最小验证；TARGETED 按影响范围（维护默认）；FULL 项目约定的全量回归。只读调查仅支持 MINIMAL，指定命令默认 MINIMAL。不得未经本轮用户要求选择 NONE 或 FULL。',
    ),
  workspaceId: z.string().optional(),
  conversationId: z.string().optional(),
  deployAfterTicketId: z.string().optional(),
  priority: z.number().int().min(0).max(100).default(50),
  interruptCurrent: z.boolean().default(false),
  interruptible: z.boolean().default(true),
});
export const messageInput = z.object({
  content: z.string().trim().min(1).max(30000),
  clientMessageId: z.uuid().optional(),
});
export const runtimeConfigInput = z.object({
  model: z.string().max(100).nullable().optional(),
  reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh']).default('medium'),
  sandboxMode: z.enum(['workspace-write', 'danger-full-access']).default('workspace-write'),
  assistantEnabled: z.boolean().default(true),
  monitorEnabled: z.boolean().default(true),
  developerEnabled: z.boolean().default(true),
});
export const terminalJobs = new Set<JobStatus>(['COMPLETED', 'FAILED', 'CANCELLED']);
export const now = () => Date.now();
export type WorkbenchEvent = {
  id: string;
  projectId: string;
  type: string;
  payload: Record<string, unknown>;
  createdAt: number;
};
export interface TicketDiscussionEntry {
  id: string;
  author: 'USER' | 'MONITOR' | 'DEVELOPER' | 'SYSTEM';
  kind: 'COMMENT' | 'CHANGES_REQUESTED' | 'ANSWER' | 'PLAN' | 'EXECUTION' | 'ERROR';
  body: string;
  createdAt: number;
  planId?: string;
  planVersion?: number;
  runId?: string;
  status?: string;
}
export interface ExecutionLogEvent {
  id: string;
  runId: string;
  type: string;
  payload: Record<string, unknown>;
  createdAt: number;
  sequence: number;
}
export interface ExecutionLogPage {
  events: ExecutionLogEvent[];
  nextCursor: number;
  hasMore: boolean;
}
export type PendingQuestion = {
  id: string;
  method: string;
  params: Record<string, unknown>;
  runId: string;
  instanceId: string;
  resolved: boolean;
  answer?: string;
  answeredAt?: number;
};

export interface Project {
  developerMode?: 'NATIVE' | 'DOCKER';
  developerImage?: string;
  parallelTickets?: number;
  reviewBatchSize?: number;
  reviewLockId?: string | null;
  autoCleanupEnabled?: boolean;
  cleanupRequestedAt?: number | null;
  id: string;
  name: string;
  description: string;
  repositoryPath: string;
  repositoryKey: string;
  deploymentMode: string;
  deploymentConfigPath: string;
  currentDeploymentId: string | null;
  defaultBranch: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  overview?: {
    runtimeStatus: string;
    queueCount: number;
    currentTask: string | null;
    recentResult: string | null;
  };
}
export interface Conversation {
  id: string;
  projectId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}
export interface Message {
  id: string;
  projectId: string;
  conversationId: string;
  role: string;
  content: string;
  ticketDraft: TicketDraft | null;
  ticketDraftBatch?: TicketDraftBatch | null;
  status: string;
  createdAt: number;
  updatedAt: number;
}
export interface Ticket {
  needsBatch?: boolean;
  id: string;
  projectId: string;
  title: string;
  description: string;
  status: TicketStatus;
  purpose: string;
  executionAuthorization: string;
  testScope?: TestScope;
  createdFromConversationId: string | null;
  currentPlanId: string | null;
  currentResultId?: string | null;
  sourceActionId: string | null;
  pendingQuestion: PendingQuestion | null;
  createdAt: number;
  updatedAt: number;
}
export interface TicketAcceptance {
  id: string;
  projectId: string;
  ticketId: string;
  resultId: string;
  deploymentId: string | null;
  commit: string;
  ref: string;
  inputs: Record<string, string>;
  unacceptedInputs: string[];
  acceptedBy: string;
  status: 'PENDING' | 'REGISTERING' | 'COMPLETED' | 'FAILED';
  error: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}
export interface TicketAcceptanceDetail {
  resultId: string | null;
  commit: string | null;
  acceptance: TicketAcceptance | null;
  records: TicketAcceptance[];
  inputs: {
    ticketId: string;
    title: string;
    resultId: string;
    status: string;
    accepted: boolean;
  }[];
  includedInDefaultBranch: boolean | null;
  registrationValid: boolean | null;
  mainline: MainlineDetail;
  workspace: { changed: boolean | null; hash: string | null; files: string; error: string | null };
  preparation: {
    id: string;
    status: JobStatus;
    workspaceId: string | null;
    testScope?: TestScope | null;
  } | null;
}
export interface IntegrationPreparationContext {
  ticketId: string;
  resultId: string | null;
  sourceWorkspaceId: string | null;
  includeChanges: boolean;
  workspaceHash: string | null;
  sourceCommit?: string;
  rebasedCommit?: string;
  mainCommit?: string;
}
export interface MainlineDetail {
  branch: string;
  head: string | null;
  resultCommit: string | null;
  state: 'INCLUDED' | 'FAST_FORWARD' | 'DIVERGED' | 'UNKNOWN';
  containsMain: boolean | null;
  dirty: boolean | null;
  error: string | null;
  integration: TicketIntegration | null;
}
export interface TicketIntegration {
  id: string;
  projectId: string;
  ticketId: string;
  resultId: string;
  purpose: 'ACCEPTANCE' | 'BACKFILL';
  branch: string;
  resultCommit: string;
  beforeCommit: string | null;
  mergedCommit: string | null;
  status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  error: string | null;
  finishedAt: number | null;
  createdAt: number;
  updatedAt: number;
}
export interface Plan extends PlanContent {
  id: string;
  projectId: string;
  ticketId: string;
  version: number;
  status: string;
  createdAt: number;
  updatedAt: number;
}
export type BatchStep = 'CONFLICT' | 'REGENERATE' | 'REPAIR';
export interface Action {
  reviewBatch?: {
    inputs: Record<string, string>;
    step?: { kind: BatchStep };
    resolvedFiles?: string[];
    repaired?: boolean;
    refreshOf?: string;
    incremental?: { actionId: string; commit: string; changed: string[]; reuseChecks: boolean };
    recheck?: { commit: string; commands: string[] };
    commit?: string;
  } | null;
  integrationContext?: IntegrationPreparationContext | null;
  id: string;
  projectId: string;
  description: string;
  type: string;
  executionMode: ExecutionMode;
  testScope?: TestScope | null;
  validationOnly?: boolean;
  validationSourceActionId?: string | null;
  validationSnapshot?: {
    hash: string;
    head: string;
    branch: string;
    sourceRunId: string | null;
    sourceChanged: boolean | null;
  } | null;
  workspaceId: string | null;
  requestedByConversationId: string | null;
  interactionTicketId: string | null;
  executionRunId: string | null;
  deploymentTicketId: string | null;
  deploymentOnly: boolean;
  deploymentArtifactId: string | null;
  status: JobStatus;
  createdAt: number;
  updatedAt: number;
}
export interface CleanupRecord {
  state: 'WAITING' | 'CLEARED' | 'BLOCKED' | 'CHANGED';
  checkedAt: number;
  processes: {
    command: string;
    pid: number | null;
    durationMs: number | null;
    result: 'WAITING' | 'EXITED' | 'TERMINATED' | 'PROTECTED' | 'UNCONFIRMED';
  }[];
}
export interface JobDeployment {
  id: string;
  runId: string;
  status: string;
  phase: string;
  createdAt: number;
  finishedAt: number | null;
  phaseTimes: { phase: string; startedAt: number }[] | null;
  progress?: { label: string; completed: number; total: number };
  steps?: string[];
  milestones?: string[];
  lastOutputAt?: number;
}
export interface Job {
  container?: {
    name: string;
    state: string;
    memoryMiB: number;
    cpu: number;
    currentMiB?: number;
    waitingSince?: number;
    grantedAt?: number;
    queuePosition?: number;
    priorityWait?: boolean;
    waitingCount?: number;
    sliceEndsAt?: number;
    requeuing?: boolean;
    reason?: string;
    oomKills?: number;
    peakMiB: number;
    cpuPercent: number;
  };
  deployment?: JobDeployment;
  finalizeRunId?: string;
  lockHeld?: boolean;
  queuedAt?: number;
  startedAt?: number | null;
  statusChangedAt?: number;
  finishedAt?: number | null;
  id: string;
  projectId: string;
  jobType: string;
  targetId: string;
  executionMode: ExecutionMode;
  workspaceId: string | null;
  priority: number;
  status: JobStatus;
  activeKey: string | null;
  interruptible: boolean;
  interruptedByJobId: string | null;
  resumeFromJobId: string | null;
  retryCount: number;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}
export interface Run {
  snapshotDetailsOmitted?: boolean;
  id: string;
  projectId: string;
  jobId: string | null;
  ticketId: string | null;
  role: Role;
  threadId: string | null;
  turnId: string | null;
  workspaceId: string | null;
  planId: string | null;
  previousRunId: string | null;
  status: string;
  output: string;
  error: string | null;
  report: Record<string, unknown> | null;
  resumeContext: Record<string, unknown> | null;
  startedAt: number;
  finishedAt: number | null;
  createdAt: number;
  updatedAt: number;
}
export interface Workspace {
  resourceStatus?: 'ACTIVE' | 'CLEANING' | 'CLEANED' | 'MISSING' | 'CLEANUP_FAILED';
  cleanupReason?: string | null;
  cleanupCheckedAt?: number | null;
  cleanedAt?: number | null;
  cleanupResultId?: string | null;
  cleanupEvidence?: Record<string, unknown> | null;
  dependencyInputs?: Record<string, string> | null;
  id: string;
  projectId: string;
  ticketId: string | null;
  path: string;
  branch: string;
  baseCommit: string;
  kind: string;
  createdAt: number;
  updatedAt: number;
}
export interface Agent {
  id: string;
  projectId: string;
  role: Role;
  status: string;
  createdAt: number;
  updatedAt: number;
}
export interface RuntimeState {
  status: string;
  pid: number | null;
  instanceId: string | null;
  error: string | null;
}
export interface RuntimeConfig {
  projectId: string;
  model: string | null;
  reasoningEffort: string;
  sandboxMode: string;
  assistantEnabled: boolean;
  monitorEnabled: boolean;
  developerEnabled: boolean;
  runtimeStatus: string;
  pid: number | null;
  processStart: string | null;
  instanceId: string | null;
  error: string | null;
  updatedAt: number;
}
export interface Snapshot {
  collaborationCount?: number;
  dependencyStates?: Record<
    string,
    { ready: boolean; reasons: string[]; inputs?: Record<string, string> }
  >;
  project: Project;
  conversations: Conversation[];
  tickets: Ticket[];
  actions: Action[];
  jobs: Job[];
  runs: Run[];
  runCount?: number;
  workspaces: Workspace[];
  agents: Agent[];
  runtime: RuntimeConfig;
  locks: {
    id: string;
    workspaceId: string;
    holderJobId: string;
    holderRunId: string;
    leaseExpiresAt: number;
  }[];
  events: WorkbenchEvent[];
}
export interface DeploymentReview {
  batch?: { id: string; inputs: Record<string, string>; acceptedAt?: number } | null;
  latestBatch?: {
    step?: BatchStep;
    id: string;
    status: string;
    error?: string | null;
    scope: TestScope | null;
    inputs: Record<string, string>;
  } | null;
  locked?: boolean;
  projectId: string;
  current: {
    id: string;
    ticketId: string;
    ticketTitle: string;
    resultId: string | null;
    commit: string | null;
    url: string | null;
    createdAt: number;
    latestResult: boolean;
  } | null;
  candidates: {
    ticketId: string;
    title: string;
    resultId: string | null;
    commit: string | null;
    mode: 'CURRENT' | 'ARTIFACT' | 'PREPARE' | 'UNAVAILABLE';
    artifactId: string | null;
    reason: string;
    pending: { actionId: string; status: string; testScope?: TestScope | null } | null;
  }[];
}

export * from './attachments.js';

export interface RepositoryChange {
  path: string;
  status: string;
  staged: boolean;
}
export interface RepositoryCommit {
  sha: string;
  author: string;
  date: string;
  subject: string;
}
export interface RepositoryState {
  destination: string;
  branch: string;
  head: string;
  branches: { name: string; sha: string }[];
  results: { ticketId: string; sha: string }[];
  changes: RepositoryChange[];
  token: string;
  remote: string;
  target: string;
  ahead: number;
  behind: number;
  outgoing: RepositoryCommit[];
  writable: boolean;
}
export * from './collaboration.js';
