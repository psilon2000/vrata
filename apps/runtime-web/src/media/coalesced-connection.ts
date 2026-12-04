export interface CoalescedConnection<T> {
  ensure(): Promise<T>;
  hasInFlight(): boolean;
  owns(resource: T): boolean;
  release(resource: T): void;
  invalidate(): void;
}

export function createCoalescedConnection<T>(options: {
  create: () => T;
  connect: (resource: T) => Promise<void>;
  cleanupFailed: (resource: T) => Promise<void> | void;
  createInvalidatedError?: () => Error;
}): CoalescedConnection<T> {
  let generation = 0;
  let owned: { resource: T; generation: number } | null = null;
  let inFlightPromise: Promise<T> | null = null;

  return {
    ensure(): Promise<T> {
      if (inFlightPromise) {
        return inFlightPromise;
      }
      const resource = options.create();
      const attempt = { resource, generation };
      owned = attempt;
      const promise = (async () => {
        try {
          await options.connect(resource);
          if (attempt.generation !== generation) {
            throw options.createInvalidatedError?.() ?? new Error("connection_invalidated");
          }
          return resource;
        } catch (error) {
          if (owned === attempt) owned = null;
          try {
            await options.cleanupFailed(resource);
          } catch {
            // Preserve the original failure while still attempting cleanup.
          }
          throw error;
        }
      })().finally(() => { inFlightPromise = null; });
      inFlightPromise = promise;
      return promise;
    },
    hasInFlight(): boolean {
      return inFlightPromise !== null;
    },
    owns(resource: T): boolean {
      return owned !== null && owned.generation === generation && owned.resource === resource;
    },
    // Keep ownership across promise delivery until the caller installs or discards the resource.
    release(resource: T): void {
      if (owned?.resource === resource) owned = null;
    },
    invalidate(): void {
      generation += 1;
      owned = null;
    }
  };
}
