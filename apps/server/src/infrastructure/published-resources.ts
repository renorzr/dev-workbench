import { readFile, writeFile, readdir, lstat, rm } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { assertOwnedDirectory, processReference } from './resource-safety.js';

export const publishedResourcePolicy = z
  .object({
    directoryRoots: z.array(z.string().min(1)).default([]),
    directoryVersionPath: z.string().default('.workbench-deployment.json'),
    dockerRepositories: z.array(z.string().regex(/^[a-z0-9][a-z0-9._/-]*$/)).default([]),
  })
  .strict();
const registry = z
  .object({
    directories: z
      .array(
        z
          .object({
            path: z.string(),
            versionPath: z.string(),
          })
          .strict(),
      )
      .default([]),
    images: z.array(z.string()).default([]),
  })
  .strict();

export async function publishedResources(artifactPath: string) {
  const value = await readFile(resolve(artifactPath, 'published-resources.json'), 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    },
  );
  return value === null ? { directories: [], images: [] } : registry.parse(JSON.parse(value));
}

export async function registerPublishedResources(
  deploymentId: string,
  artifactPath: string,
  value: unknown,
) {
  if (!value) return;
  const policy = publishedResourcePolicy.parse(value);
  const resources = await publishedResources(artifactPath);
  for (const root of policy.directoryRoots) {
    if (!isAbsolute(root)) throw new Error('发布版本根目录必须使用绝对路径');
    const children = await readdir(root, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      },
    );
    for (const child of children) {
      if (!child.isDirectory() || child.isSymbolicLink()) continue;
      const path = resolve(root, child.name);
      const markerPath = resolve(path, policy.directoryVersionPath);
      if (isAbsolute(policy.directoryVersionPath) || !markerPath.startsWith(path + '/'))
        throw new Error('发布目录版本标识路径无效');
      const marker = await readFile(markerPath, 'utf8')
        .then((s) => JSON.parse(s))
        .catch(() => null);
      if (marker?.deploymentId !== deploymentId) continue;
      await assertOwnedDirectory(path, root);
      if (!resources.directories.some((resource) => resource.path === path))
        resources.directories.push({ path, versionPath: policy.directoryVersionPath });
    }
  }
  await writeFile(
    resolve(artifactPath, 'published-resources.json'),
    JSON.stringify(resources, null, 2),
  );
}

// Called only after the normal rollback, job and public-version
// checks. Never scan shared deployment roots or remove unregistered resources.
export async function cleanPublishedResources(input: {
  deploymentId: string;
  artifactPath: string;
  policy: unknown;
  retainedArtifacts: string[];
}) {
  const resources = await publishedResources(input.artifactPath);
  const policy = publishedResourcePolicy.parse(input.policy ?? {});
  const paths: string[] = [];
  for (const resource of resources.directories) {
    const path = resolve(resource.path);
    if (
      !isAbsolute(resource.path) ||
      !policy.directoryRoots.some((root) => isAbsolute(root) && resolve(root) === dirname(path))
    )
      throw new Error('发布目录不属于冻结配置的专用版本目录');
    if (
      isAbsolute(resource.versionPath) ||
      !resolve(path, resource.versionPath).startsWith(path + '/')
    )
      throw new Error('发布目录版本标识路径无效');
    const exists = await lstat(path).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      },
    );
    if (!exists) continue;
    await assertOwnedDirectory(path, dirname(path));
    const marker = JSON.parse(await readFile(resolve(path, resource.versionPath), 'utf8'));
    if (marker.deploymentId !== input.deploymentId)
      throw new Error('发布目录版本归属不一致，保留资源');
    const reference = await processReference([path]);
    if (reference) throw new Error(reference);
    paths.push(path);
  }
  const retainedImages = new Set<string>();
  if (resources.images.length) {
    for (const artifact of input.retainedArtifacts)
      for (const image of (await publishedResources(artifact)).images) retainedImages.add(image);
  }
  const images = resources.images.filter((image) => {
    if (
      !policy.dockerRepositories.some(
        (repository) =>
          image.startsWith(repository + ':') &&
          /^[a-f0-9]{24,64}$/.test(image.slice(repository.length + 1)),
      )
    )
      throw new Error('镜像不属于冻结配置的版本镜像仓库');
    return !retainedImages.has(image);
  });
  // No force flag: Docker itself refuses images used by any container.
  const run = promisify(execFile);
  for (const image of images) {
    const exists = await run('docker', ['image', 'ls', '--quiet', '--no-trunc', image], {
      timeout: 15000,
    });
    if (exists.stdout.trim()) await run('docker', ['image', 'rm', image], { timeout: 30000 });
  }
  for (const path of paths) {
    await assertOwnedDirectory(path, dirname(path));
    const reference = await processReference([path]);
    if (reference) throw new Error(reference);
    await rm(path, { recursive: true, force: true });
  }
}
