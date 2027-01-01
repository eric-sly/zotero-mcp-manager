/**
 * Session-scoped creation coordinator shared by protected single-item manual
 * creation and protected batch bibliography import. One async mutex serializes
 * check-revalidate-create windows across both entries, and one payload registry
 * prevents an equivalent record from being created twice in the same session.
 */
export class CreationCoordinator {
  private lock: Promise<void> = Promise.resolve();
  private readonly createdPayloads = new Map<string, string>();

  withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  payloadKey(libraryID: number, payloadDigest: string): string {
    return libraryID + ":" + payloadDigest;
  }

  getCreatedPayload(key: string): string | undefined {
    return this.createdPayloads.get(key);
  }

  registerCreatedPayload(key: string, operationId: string): void {
    this.createdPayloads.set(key, operationId);
  }
}
