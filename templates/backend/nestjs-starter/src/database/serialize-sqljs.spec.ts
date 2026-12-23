import { DataSource, EntitySchema } from 'typeorm';
import { serializeSqljsTransactions } from './serialize-sqljs';

const Item = new EntitySchema<{ id: number }>({ name: 'item', columns: { id: { type: Number, primary: true } } });

describe('serializeSqljsTransactions', () => {
  let source: DataSource;

  beforeEach(async () => {
    source = serializeSqljsTransactions(new DataSource({ type: 'sqljs', synchronize: true, entities: [Item] }));
    await source.initialize();
  });

  afterEach(() => source.destroy());

  it('keeps overlapping transactions and saves independent at every start offset', async () => {
    let id = 0;
    for (let offset = 0; offset < 60; offset += 1) {
      const committed = [++id, ++id, ++id];
      const rolledBack = ++id;
      const insert = (value: number) => source.transaction(async (manager) => { await manager.insert(Item, { id: value }); });
      const first = insert(committed[0]);
      const failing = source.transaction(async (manager) => {
        await manager.insert(Item, { id: rolledBack });
        throw new Error('rollback');
      });
      const rejection = expect(failing).rejects.toThrow('rollback');
      for (let tick = 0; tick < offset; tick += 1) await Promise.resolve();
      await Promise.all([first, rejection, source.getRepository(Item).save({ id: committed[1] }), insert(committed[2])]);

      for (const value of committed) expect(await source.getRepository(Item).existsBy({ id: value })).toBe(true);
      expect(await source.getRepository(Item).existsBy({ id: rolledBack })).toBe(false);
    }
  });

  it('runs a nested call inside the transaction that made it', async () => {
    await source.transaction(async () => {
      await source.transaction(async (manager) => { await manager.insert(Item, { id: 1 }); });
      await source.getRepository(Item).save({ id: 2 });
    });
    expect(await source.getRepository(Item).count()).toBe(2);
  });
});
