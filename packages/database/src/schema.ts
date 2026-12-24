import { sqliteTable, text, integer, uniqueIndex, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import type {
  TicketStatus,
  JobStatus,
  ExecutionMode,
  Role,
  PendingQuestion,
  TicketDraft,
  TicketDraftBatch,
  IntegrationPreparationContext,
} from '../../shared/src/index.js';

const timestamps = () => ({
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});
export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  repositoryPath: text('repository_path').notNull(),
  repositoryKey: text('repository_key').notNull().unique(),
  defaultBranch: text('default_branch').notNull(),
  status: text('status').notNull().default('ACTIVE'),
  deploymentMode: text('deployment_mode').notNull().default('AUTO'),
  deploymentConfigPath: text('deployment_config_path').notNull().default('.workbench/deploy.json'),
  currentDeploymentId: text('current_deployment_id'),
  developerMode: text('developer_mode').$type<'NATIVE' | 'DOCKER'>().notNull().default('NATIVE'),
  developerImage: text('developer_image').notNull().default('dev-workbench/developer:1'),
  parallelTickets: integer('parallel_tickets').notNull().default(3),
  reviewBatchSize: integer('review_batch_size').notNull().default(3),
  reviewLockId: text('review_lock_id'),
  acceptingBatchId: text('accepting_batch_id'),
  autoCleanupEnabled: integer('auto_cleanup_enabled', { mode: 'boolean' }).notNull().default(true),
  cleanupRequestedAt: integer('cleanup_requested_at'),
  ...timestamps(),
});
const projectId = () =>
  text('project_id')
    .notNull()
    .references(() => projects.id);
const base = () => ({ id: text('id').primaryKey(), projectId: projectId(), ...timestamps() });
export const runtimeConfigs = sqliteTable('project_runtime_configs', {
  projectId: projectId().primaryKey(),
  model: text('model'),
  reasoningEffort: text('reasoning_effort').notNull().default('medium'),
  sandboxMode: text('sandbox_mode').notNull().default('workspace-write'),
  assistantEnabled: integer('assistant_enabled', { mode: 'boolean' }).notNull().default(true),
  monitorEnabled: integer('monitor_enabled', { mode: 'boolean' }).notNull().default(true),
  developerEnabled: integer('developer_enabled', { mode: 'boolean' }).notNull().default(true),
  runtimeStatus: text('runtime_status').notNull().default('STOPPED'),
  pid: integer('pid'),
  processStart: text('process_start'),
  instanceId: text('instance_id'),
  error: text('error'),
  updatedAt: integer('updated_at').notNull(),
});
export const conversations = sqliteTable('conversations', {
  ...base(),
  title: text('title').notNull().default('项目对话'),
});
export const messages = sqliteTable(
  'messages',
  {
    ...base(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversations.id),
    role: text('role').notNull(),
    content: text('content').notNull(),
    ticketDraft: text('ticket_draft', { mode: 'json' }).$type<TicketDraft>(),
    ticketDraftBatch: text('ticket_draft_batch', { mode: 'json' }).$type<TicketDraftBatch>(),
    status: text('status').notNull().default('COMPLETED'),
  },
  (t) => [index('messages_history').on(t.conversationId, t.createdAt)],
);
export const agents = sqliteTable(
  'agents',
  {
    ...base(),
    role: text('role').$type<Role>().notNull(),
    status: text('status').notNull().default('IDLE'),
  },
  (t) => [uniqueIndex('agent_role').on(t.projectId, t.role)],
);
export const agentThreads = sqliteTable('agent_threads', {
  conversationId: text('conversation_id').references(() => conversations.id),
  ...base(),
  role: text('role').$type<Role>().notNull(),
  threadId: text('thread_id').notNull(),
  runId: text('run_id'),
});
export const tickets = sqliteTable('tickets', {
  needsBatch: integer('needs_batch', { mode: 'boolean' }).notNull().default(false),
  ...base(),
  title: text('title').notNull(),
  description: text('description').notNull(),
  status: text('status').$type<TicketStatus>().notNull().default('CREATED'),
  purpose: text('purpose').notNull().default('DEVELOPMENT'),
  testScope: text('test_scope')
    .$type<'NONE' | 'MINIMAL' | 'TARGETED' | 'FULL'>()
    .notNull()
    .default('TARGETED'),
  executionAuthorization: text('execution_authorization').notNull().default('REQUIRES_APPROVAL'),
  createdFromConversationId: text('conversation_id').references(() => conversations.id),
  currentPlanId: text('current_plan_id'),
  currentResultId: text('current_result_id'),
  sourceActionId: text('source_action_id'),
  pendingQuestion: text('pending_question', { mode: 'json' }).$type<PendingQuestion>(),
});
export const plans = sqliteTable(
  'plans',
  {
    ...base(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    version: integer('version').notNull(),
    summary: text('summary').notNull(),
    steps: text('steps', { mode: 'json' }).$type<string[]>().notNull(),
    risks: text('risks', { mode: 'json' }).$type<string[]>().notNull(),
    affectedFiles: text('affected_files', { mode: 'json' }).$type<string[]>().notNull(),
    status: text('status').notNull().default('PENDING_APPROVAL'),
    dependencyInputs: text('dependency_inputs', { mode: 'json' }).$type<Record<string, string>>(),
  },
  (t) => [uniqueIndex('plan_version').on(t.ticketId, t.version)],
);
export const approvals = sqliteTable(
  'approvals',
  {
    ...base(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    planId: text('plan_id')
      .notNull()
      .references(() => plans.id),
    source: text('source').notNull(),
  },
  (t) => [uniqueIndex('approval_plan').on(t.planId)],
);
export const workspaces = sqliteTable('workspaces', {
  ...base(),
  ticketId: text('ticket_id').references(() => tickets.id),
  path: text('path').notNull().unique(),
  branch: text('branch').notNull(),
  baseCommit: text('base_commit').notNull(),
  kind: text('kind').notNull(),
  resourceStatus: text('resource_status')
    .$type<'ACTIVE' | 'CLEANING' | 'CLEANED' | 'MISSING' | 'CLEANUP_FAILED'>()
    .notNull()
    .default('ACTIVE'),
  cleanupReason: text('cleanup_reason'),
  cleanupCheckedAt: integer('cleanup_checked_at'),
  cleanedAt: integer('cleaned_at'),
  cleanupResultId: text('cleanup_result_id'),
  cleanupEvidence: text('cleanup_evidence', { mode: 'json' }).$type<Record<string, unknown>>(),
  dependencyInputs: text('dependency_inputs', { mode: 'json' }).$type<Record<string, string>>(),
});
export const actions = sqliteTable('actions', {
  reviewBatch: text('review_batch', { mode: 'json' }).$type<{
    inputs: Record<string, string>;
    manual: boolean;
    resolution?: { failedActionId: string; commit: string };
    step?:
      | { kind: 'CONFLICT'; ticketId: string; files: string[]; index: string }
      | { kind: 'REGENERATE' }
      | { kind: 'REPAIR'; failure: string };
    rebased?: Record<string, { source: string; commit: string; onto: string; base: string }>;
    repaired?: boolean;
    retriedWithoutChanges?: boolean;
    refreshOf?: string;
    incremental?: { actionId: string; commit: string; changed: string[]; reuseChecks: boolean };
    recheck?: { commit: string; commands: string[] };
    resolvedFiles?: string[];
    base?: string;
    commit?: string;
    acceptedAt?: number;
  }>(),
  ...base(),
  description: text('description').notNull(),
  type: text('type').notNull(),
  executionMode: text('execution_mode').$type<ExecutionMode>().notNull(),
  // Null on pre-policy Actions: keep their original execution requirements.
  testScope: text('test_scope').$type<'NONE' | 'MINIMAL' | 'TARGETED' | 'FULL'>(),
  validationOnly: integer('validation_only', { mode: 'boolean' }).notNull().default(false),
  validationSourceActionId: text('validation_source_action_id'),
  validationSnapshot: text('validation_snapshot', { mode: 'json' }).$type<{
    hash: string;
    head: string;
    branch: string;
    sourceRunId: string | null;
    sourceChanged: boolean | null;
  }>(),
  workspaceId: text('workspace_id').references(() => workspaces.id),
  requestedByConversationId: text('conversation_id').references(() => conversations.id),
  interactionTicketId: text('interaction_ticket_id').references(() => tickets.id),
  executionRunId: text('execution_run_id'),
  deploymentTicketId: text('deployment_ticket_id').references(() => tickets.id),
  deploymentOnly: integer('deployment_only', { mode: 'boolean' }).notNull().default(false),
  deploymentArtifactId: text('deployment_artifact_id'),
  integrationContext: text('integration_context', {
    mode: 'json',
  }).$type<IntegrationPreparationContext>(),
  reviewedWorkspace: text('reviewed_workspace', { mode: 'json' }).$type<{
    hash: string;
    head: string;
    branch: string;
  }>(),
  status: text('status').$type<JobStatus>().notNull().default('PENDING'),
});
export const jobs = sqliteTable(
  'queue_jobs',
  {
    ...base(),
    jobType: text('job_type').notNull(),
    targetId: text('target_id').notNull(),
    executionMode: text('execution_mode').$type<ExecutionMode>().notNull(),
    workspaceId: text('workspace_id').references(() => workspaces.id),
    priority: integer('priority').notNull().default(50),
    status: text('status').$type<JobStatus>().notNull().default('PENDING'),
    activeKey: text('active_key').unique(),
    interruptible: integer('interruptible', { mode: 'boolean' }).notNull().default(true),
    interruptedByJobId: text('interrupted_by_job_id'),
    resumeFromJobId: text('resume_from_job_id'),
    retryCount: integer('retry_count').notNull().default(0),
    error: text('error'),
  },
  (t) => [index('queue_order').on(t.projectId, t.status, t.priority, t.createdAt)],
);
export const runs = sqliteTable('agent_runs', {
  ...base(),
  jobId: text('job_id').references(() => jobs.id),
  ticketId: text('ticket_id').references(() => tickets.id),
  role: text('role').$type<Role>().notNull(),
  threadId: text('thread_id'),
  turnId: text('turn_id'),
  workspaceId: text('workspace_id').references(() => workspaces.id),
  planId: text('plan_id').references(() => plans.id),
  previousRunId: text('previous_run_id'),
  status: text('status').notNull(),
  output: text('output').notNull().default(''),
  error: text('error'),
  report: text('report', { mode: 'json' }).$type<Record<string, unknown>>(),
  resumeContext: text('resume_context', { mode: 'json' }).$type<Record<string, unknown>>(),
  startedAt: integer('started_at').notNull(),
  finishedAt: integer('finished_at'),
});
export const locks = sqliteTable('workspace_locks', {
  ...base(),
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspaces.id)
    .unique(),
  holderJobId: text('holder_job_id')
    .notNull()
    .references(() => jobs.id),
  holderRunId: text('holder_run_id')
    .notNull()
    .references(() => runs.id),
  leaseExpiresAt: integer('lease_expires_at').notNull(),
  status: text('status').notNull().default('ACTIVE'),
});
export const projectClaims = sqliteTable('project_write_claims', {
  projectId: projectId(),
  jobId: text('job_id')
    .primaryKey()
    .references(() => jobs.id),
  runId: text('run_id')
    .notNull()
    .references(() => runs.id),
});
export const executionEvents = sqliteTable(
  'execution_events',
  {
    ...base(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id),
    type: text('type').notNull(),
    payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  },
  (t) => [index('execution_events_run').on(t.runId)],
);
export const events = sqliteTable(
  'events',
  {
    ...base(),
    type: text('type').notNull(),
    payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  },
  (t) => [
    index('events_project_recent').on(t.projectId, t.createdAt),
    index('events_type_project').on(t.type, t.projectId),
    index('events_project_timeline')
      .on(t.projectId, t.createdAt)
      .where(
        sql`NOT (${t.type} = 'run.updated' AND json_type(${t.payload}, '$.method') IS NOT NULL)`,
      ),
  ],
);
export const outbox = sqliteTable(
  'outbox_events',
  {
    id: text('id')
      .primaryKey()
      .references(() => events.id),
    projectId: projectId(),
    deliveredAt: integer('delivered_at'),
    attempts: integer('attempts').notNull().default(0),
  },
  (t) => [
    index('outbox_pending')
      .on(t.deliveredAt)
      .where(sql`${t.deliveredAt} IS NULL`),
  ],
);

export const deployments = sqliteTable('deployments', {
  ...base(),
  ticketId: text('ticket_id')
    .notNull()
    .references(() => tickets.id),
  jobId: text('job_id')
    .notNull()
    .references(() => jobs.id),
  runId: text('run_id')
    .notNull()
    .references(() => runs.id),
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspaces.id),
  status: text('status').notNull(),
  phase: text('phase').notNull(),
  phaseTimes: text('phase_times', { mode: 'json' }).$type<
    Array<{ phase: string; startedAt: number }>
  >(),
  url: text('url'),
  config: text('config', { mode: 'json' }).$type<Record<string, unknown>>(),
  // Audited capability upgrade for historical recipes; preserve frozen config/hash.
  executionContract: text('execution_contract', { mode: 'json' }).$type<{
    artifactExecution: boolean;
    artifactManifestPaths?: string[];
    staticPublication?: {
      repositoryPath: string;
      targetRelativePath: string;
      fullInventoryConfigHash?: string;
    };
    publishedResources?: {
      directoryRoots: string[];
      dockerRepositories: string[];
      directoryVersionPath?: string;
    };
  }>(),
  configHash: text('config_hash'),
  sourceHash: text('source_hash'),
  snapshot: text('snapshot', { mode: 'json' }).$type<Record<string, unknown>>(),
  artifactPath: text('artifact_path').notNull(),
  artifactStatus: text('artifact_status')
    .$type<'ACTIVE' | 'CLEANING' | 'CLEANED' | 'CLEANUP_FAILED'>()
    .notNull()
    .default('ACTIVE'),
  artifactCleanupReason: text('artifact_cleanup_reason'),
  artifactCleanupCheckedAt: integer('artifact_cleanup_checked_at'),
  artifactCleanedAt: integer('artifact_cleaned_at'),
  previousDeploymentId: text('previous_deployment_id'),
  batchActionId: text('batch_action_id'),
  restoredFromId: text('restored_from_id'),
  resultId: text('result_id'),
  pid: integer('pid'),
  processStart: text('process_start'),
  stopConfirmed: integer('stop_confirmed', { mode: 'boolean' }).notNull().default(false),
  error: text('error'),
  recoveryAttempts: integer('recovery_attempts').notNull().default(0),
  finishedAt: integer('finished_at'),
});

export const ticketDependencies = sqliteTable(
  'ticket_dependencies',
  {
    id: text('id').primaryKey(),
    projectId: projectId(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    dependsOnId: text('depends_on_id')
      .notNull()
      .references(() => tickets.id),
  },
  (t) => [
    uniqueIndex('ticket_dependency_edge').on(t.ticketId, t.dependsOnId),
    index('ticket_dependency_reverse').on(t.dependsOnId),
  ],
);

export const ticketResults = sqliteTable(
  'ticket_results',
  {
    ...base(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    commit: text('commit_sha').notNull(),
    snapshot: text('snapshot', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    inputs: text('inputs', { mode: 'json' }).$type<Record<string, string>>().notNull(),
  },
  (t) => [uniqueIndex('ticket_result_run').on(t.runId)],
);

// A durable queue and acceptance ledger. Git registration precedes DONE; retries reuse
// the exact result, commit and ref rather than collecting the current working tree.
export const ticketAcceptances = sqliteTable(
  'ticket_acceptances',
  {
    ...base(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    resultId: text('result_id')
      .notNull()
      .references(() => ticketResults.id),
    deploymentId: text('deployment_id').references(() => deployments.id),
    commit: text('commit_sha').notNull(),
    ref: text('git_ref').notNull(),
    inputs: text('inputs', { mode: 'json' }).$type<Record<string, string>>().notNull(),
    unacceptedInputs: text('unaccepted_inputs', { mode: 'json' }).$type<string[]>().notNull(),
    acceptedBy: text('accepted_by').notNull(),
    status: text('status').$type<'PENDING' | 'REGISTERING' | 'COMPLETED' | 'FAILED'>().notNull(),
    error: text('error'),
    finishedAt: integer('finished_at'),
  },
  (t) => [
    uniqueIndex('ticket_acceptance_result').on(t.ticketId, t.resultId),
    index('ticket_acceptance_queue').on(t.projectId, t.status, t.createdAt),
    uniqueIndex('ticket_acceptance_writer')
      .on(t.projectId)
      .where(sql`${t.status} = 'REGISTERING'`),
  ],
);

export const ticketIntegrations = sqliteTable(
  'ticket_integrations',
  {
    ...base(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    resultId: text('result_id')
      .notNull()
      .references(() => ticketResults.id),
    purpose: text('purpose').$type<'ACCEPTANCE' | 'BACKFILL'>().notNull(),
    branch: text('branch').notNull(),
    resultCommit: text('result_commit').notNull(),
    beforeCommit: text('before_commit'),
    mergedCommit: text('merged_commit'),
    status: text('status').$type<'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED'>().notNull(),
    error: text('error'),
    finishedAt: integer('finished_at'),
  },
  (t) => [
    index('integration_queue').on(t.projectId, t.status, t.createdAt),
    uniqueIndex('integration_active_result')
      .on(t.ticketId, t.resultId)
      .where(sql`${t.status} IN ('PENDING', 'RUNNING')`),
    uniqueIndex('integration_writer')
      .on(t.projectId)
      .where(sql`${t.status} = 'RUNNING'`),
  ],
);

// A short backend-only writer reservation. Resource rows retain their own
// CLEANING/CLEANED state, so a restart can reconcile partial filesystem work.
export const resourceCleanupClaims = sqliteTable('resource_cleanup_claims', {
  projectId: projectId().primaryKey(),
  startedAt: integer('started_at').notNull(),
});

import type {
  StudioTool,
  MediaSource,
  AssetValue,
  WorkItem,
  StudioSession,
} from '../../shared/src/collaboration.js';
export const studioAssets = sqliteTable(
  'studio_assets',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: text('kind').notNull(),
    version: integer('version').notNull(),
    source: text('source', { mode: 'json' }).$type<MediaSource>(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('studio_project').on(t.projectId)],
);
export const assetVersions = sqliteTable(
  'studio_versions',
  {
    assetId: text('asset_id')
      .notNull()
      .references(() => studioAssets.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    values: text('items', { mode: 'json' }).$type<Record<string, AssetValue>>().notNull(),
    sessionId: text('session_id'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [uniqueIndex('asset_version').on(t.assetId, t.version)],
);
export const assetLinks = sqliteTable(
  'studio_links',
  {
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    assetId: text('asset_id')
      .notNull()
      .references(() => studioAssets.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
  },
  (t) => [uniqueIndex('ticket_asset').on(t.ticketId, t.assetId)],
);
export const collaborations = sqliteTable(
  'collaborations',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    ticketId: text('ticket_id').references(() => tickets.id),
    jobId: text('job_id').references(() => jobs.id),
    runId: text('run_id'),
    title: text('title').notNull(),
    tool: text('tool', { mode: 'json' }).$type<StudioTool>().notNull(),
    state: text('state').$type<StudioSession['state']>().notNull(),
    revision: integer('revision').notNull(),
    items: text('items', { mode: 'json' }).$type<WorkItem[]>().notNull(),
    versions: text('versions', { mode: 'json' }).$type<Record<string, number>>().notNull(),
    summary: text('summary').notNull(),
    ...timestamps(),
  },
  (t) => [
    index('collab_project').on(t.projectId, t.state),
    index('collab_job').on(t.jobId, t.state),
  ],
);
