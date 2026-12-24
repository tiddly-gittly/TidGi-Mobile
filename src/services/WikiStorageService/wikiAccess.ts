/**
 * Shared by the folder Wiki viewer, storage and paired checkout. Keep this
 * independent of React and the storage registry: storage itself imports Git.
 */
class WikiAccess {
  readonly #views = new Set<symbol>();
  #tail = Promise.resolve();
  #checkout?: Promise<void>;
  #revision = 0;

  get isOpen(): boolean {
    return this.#views.size > 0;
  }

  mount(): () => void {
    const view = Symbol();
    this.#views.add(view);
    return () => {
      this.#views.delete(view);
    };
  }

  /** All storage instances observe the same checkout without retaining old services. */
  get revision(): number {
    return this.#revision;
  }

  /** A new viewer must not start streaming files in the middle of a checkout. */
  get pendingCheckout(): Promise<void> | undefined {
    return this.#checkout;
  }

  runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation);
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }

  applyWhileClosed<T>(apply: () => Promise<T>, changed: (result: T) => boolean, signal?: AbortSignal): Promise<T | 'wiki-open'> {
    return this.runExclusive(async () => {
      signal?.throwIfAborted();
      if (this.isOpen) return 'wiki-open';
      // An exception after native checkout does not imply the files stayed unchanged.
      let invalidate = true;
      try {
        const checkout = apply();
        this.#checkout = checkout.then(() => undefined, () => undefined);
        const result = await checkout;
        invalidate = changed(result);
        return result;
      } finally {
        this.#checkout = undefined;
        if (invalidate) this.#revision++;
      }
    });
  }
}

const workspaces = new Map<string, WikiAccess>();

export function wikiAccess(workspaceId: string): WikiAccess {
  let access = workspaces.get(workspaceId);
  if (!access) {
    access = new WikiAccess();
    workspaces.set(workspaceId, access);
  }
  return access;
}
