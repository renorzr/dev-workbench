// Serializes backend Git operations only. Model Turns and deployment builds do
// not hold this lock. Durable acceptance/integration rows protect crash recovery.
const operations = new Map<string, Promise<unknown>>();
export function mainlineIdle(projectId: string) {
  return (
    operations.get(projectId)?.then(
      () => {},
      () => {},
    ) ?? Promise.resolve()
  );
}
export function withMainlineLock<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
  const previous = mainlineIdle(projectId);
  const current = previous.then(operation);
  operations.set(projectId, current);
  void current
    .finally(() => {
      if (operations.get(projectId) === current) operations.delete(projectId);
    })
    .catch(() => {});
  return current;
}
