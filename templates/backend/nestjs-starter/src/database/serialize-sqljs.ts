import { AsyncLocalStorage } from 'node:async_hooks';
import type { DataSource } from 'typeorm';

// Entity manager methods that open a transaction of their own.
const TRANSACTIONAL_METHODS = ['transaction', 'save', 'remove', 'softRemove', 'recover'] as const;

/**
 * Runs the transactions of a sql.js data source one at a time.
 *
 * sql.js has a single connection and TypeORM shares one query runner, with one
 * transaction depth counter, between all its callers. Two overlapping
 * transactions can therefore both issue BEGIN, or commit each other's work.
 * PostgreSQL gives every transaction its own connection and must not use this.
 */
export function serializeSqljsTransactions(dataSource: DataSource): DataSource {
  const insideTransaction = new AsyncLocalStorage<true>();
  const manager = dataSource.manager as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  let tail: Promise<unknown> = Promise.resolve();

  for (const method of TRANSACTIONAL_METHODS) {
    const original = manager[method];
    const run = (args: unknown[]) => original.call(manager, ...args) as Promise<unknown>;
    manager[method] = (...args) => {
      // A nested call already owns the connection; queueing it would deadlock.
      if (insideTransaction.getStore()) return run(args);
      const result = tail.then(() => insideTransaction.run(true, () => run(args)));
      tail = result.catch(() => undefined);
      return result;
    };
  }
  return dataSource;
}
