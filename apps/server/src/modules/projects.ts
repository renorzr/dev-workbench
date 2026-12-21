import { eq, desc } from 'drizzle-orm';
import {
  projects,
  runtimeConfigs,
  agents,
  workspaces,
  conversations,
  type Db,
} from '@workbench/database';
import { projectInput } from '@workbench/shared';
import { id, stamp, emit, requireValue, DomainError } from '@workbench/core';
import { inspectRepository, git } from '../infrastructure/git.js';
export class Projects {
  constructor(readonly db: Db) {}
  get(projectId: string) {
    return requireValue(
      this.db.select().from(projects).where(eq(projects.id, projectId)).get(),
      '项目',
    );
  }
  list() {
    return this.db.select().from(projects).orderBy(desc(projects.updatedAt)).all();
  }
  async create(input: unknown) {
    const parsed = projectInput.parse(input);
    const repo = await inspectRepository(parsed.repositoryPath, parsed.defaultBranch);
    if (this.db.select().from(projects).where(eq(projects.repositoryKey, repo.repositoryKey)).get())
      throw new DomainError('REPOSITORY_REGISTERED', '该 Git 仓库已经注册');
    const project = {
      id: id(),
      name: parsed.name,
      description: parsed.description,
      reviewBatchSize: parsed.reviewBatchSize,
      developerMode: parsed.developerMode,
      developerImage: parsed.developerImage,
      parallelTickets: parsed.parallelTickets,
      deploymentMode: parsed.deploymentMode,
      deploymentConfigPath: parsed.deploymentConfigPath,
      ...repo,
      status: 'ACTIVE',
      ...stamp(),
    };
    const head = await git(repo.repositoryPath, ['rev-parse', 'HEAD']);
    this.db.transaction((tx) => {
      tx.insert(projects).values(project).run();
      tx.insert(runtimeConfigs)
        .values({
          projectId: project.id,
          ...(process.env.WORKBENCH_SANDBOX === 'danger-full-access'
            ? { sandboxMode: 'danger-full-access' }
            : {}),
          updatedAt: Date.now(),
        })
        .run();
      for (const role of ['ASSISTANT', 'MONITOR', 'DEVELOPER'] as const)
        tx.insert(agents)
          .values({ id: id(), projectId: project.id, role, ...stamp() })
          .run();
      tx.insert(workspaces)
        .values({
          id: id(),
          projectId: project.id,
          path: repo.repositoryPath,
          branch: repo.defaultBranch,
          baseCommit: head,
          kind: 'PRIMARY',
          ...stamp(),
        })
        .run();
      tx.insert(conversations)
        .values({ id: id(), projectId: project.id, title: '项目对话', ...stamp() })
        .run();
      emit(tx, project.id, 'project.created', { projectId: project.id });
    });
    return this.get(project.id);
  }
}
