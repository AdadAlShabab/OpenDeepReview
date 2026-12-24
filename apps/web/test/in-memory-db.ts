import type { OpenDeepReviewDB } from "../src/db/index.js";

class InMemoryTable<T extends Record<string, unknown>, K extends keyof T & string> {
  private rows = new Map<string, T>();
  private readonly pk: K;

  constructor(primaryKey: K) {
    this.pk = primaryKey;
  }

  async get(key: string): Promise<T | undefined> {
    const val = this.rows.get(key);
    return val ? { ...val } : undefined;
  }

  async put(item: T): Promise<string> {
    const k = String(item[this.pk]);
    this.rows.set(k, { ...item });
    return k;
  }

  async delete(key: string): Promise<void> {
    this.rows.delete(key);
  }

  async clear(): Promise<void> {
    this.rows.clear();
  }

  async toArray(): Promise<T[]> {
    return Array.from(this.rows.values(), (r) => ({ ...r }));
  }

  where(field: keyof T & string) {
    const table = this;
    return {
      equals(value: unknown) {
        return {
          async toArray(): Promise<T[]> {
            return (await table.toArray()).filter((r) => r[field] === value);
          },
          async delete(): Promise<number> {
            let count = 0;
            for (const [k, v] of table.rows.entries()) {
              if (v[field] === value) {
                table.rows.delete(k);
                count++;
              }
            }
            return count;
          },
        };
      },
    };
  }
}

export function createInMemoryDb(): OpenDeepReviewDB {
  const documents = new InMemoryTable("docId");
  const ragIndexes = new InMemoryTable("docSha256");
  const reviews = new InMemoryTable("reviewId");
  const checkpoints = new InMemoryTable("runId");
  const revisions = new InMemoryTable("id");
  const diffs = new InMemoryTable("diffId");
  const customRubrics = new InMemoryTable("id");
  const keyPool = new InMemoryTable("id");
  const vaultMeta = new InMemoryTable("id");

  const tables = [
    documents,
    ragIndexes,
    reviews,
    checkpoints,
    revisions,
    diffs,
    customRubrics,
    keyPool,
    vaultMeta,
  ];

  const mockDb = {
    documents,
    ragIndexes,
    reviews,
    checkpoints,
    revisions,
    diffs,
    customRubrics,
    keyPool,
    vaultMeta,
    tables,
    async transaction(
      _mode: string,
      _tables: unknown,
      scope: () => Promise<unknown>,
    ) {
      return scope();
    },
  };

  return mockDb as unknown as OpenDeepReviewDB;
}

export function bindInMemoryTablesToRealDb(targetDb: OpenDeepReviewDB): OpenDeepReviewDB {
  const mem = createInMemoryDb();
  const tableNames = [
    "documents",
    "ragIndexes",
    "reviews",
    "checkpoints",
    "revisions",
    "diffs",
    "customRubrics",
    "keyPool",
    "vaultMeta",
  ] as const;

  for (const name of tableNames) {
    Object.defineProperty(targetDb, name, {
      configurable: true,
      writable: true,
      value: mem[name],
    });
  }
  Object.defineProperty(targetDb, "tables", {
    configurable: true,
    get: () => mem.tables,
  });
  Object.defineProperty(targetDb, "transaction", {
    configurable: true,
    writable: true,
    value: mem.transaction,
  });
  return targetDb;
}
