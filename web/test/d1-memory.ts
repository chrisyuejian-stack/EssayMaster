import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

type SqlValue = string | number | bigint | null | Uint8Array;

function normalizeParams(params: unknown[]): SqlValue[] {
  return params.map((p) => {
    if (p === undefined) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    return p as SqlValue;
  });
}

class MemoryStatement {
  constructor(
    private readonly db: DatabaseSync,
    readonly sql: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...params: unknown[]): MemoryStatement {
    return new MemoryStatement(this.db, this.sql, params);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...normalizeParams(this.params)) as T | undefined;
    return row ?? null;
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: true; meta: { changes: number } }> {
    const results = this.db.prepare(this.sql).all(...normalizeParams(this.params)) as T[];
    return { results, success: true, meta: { changes: 0 } };
  }

  async run(): Promise<{ success: true; meta: { changes: number } }> {
    const info = this.db.prepare(this.sql).run(...normalizeParams(this.params));
    return { success: true, meta: { changes: Number(info.changes ?? 0) } };
  }
}

export class MemoryD1 {
  readonly sqlite: DatabaseSync;

  constructor() {
    this.sqlite = new DatabaseSync(':memory:');
    this.sqlite.exec('PRAGMA foreign_keys = ON');
    const dir = join(dirname(fileURLToPath(import.meta.url)), '../../migrations');
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      this.sqlite.exec(readFileSync(join(dir, file), 'utf8'));
    }
  }

  prepare(sql: string): MemoryStatement {
    return new MemoryStatement(this.sqlite, sql);
  }

  async batch(statements: MemoryStatement[]): Promise<unknown[]> {
    this.sqlite.exec('BEGIN');
    try {
      const out = [];
      for (const stmt of statements) {
        const sql = stmt.sql.trim();
        if (/^(SELECT|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) out.push(await stmt.all());
        else {
          const r = await stmt.run();
          out.push({ results: [], success: true, meta: r.meta });
        }
      }
      this.sqlite.exec('COMMIT');
      return out;
    } catch (e) {
      this.sqlite.exec('ROLLBACK');
      throw e;
    }
  }

  asD1(): D1Database {
    return this as unknown as D1Database;
  }
}

export function oauthEnv(db: MemoryD1) {
  return {
    DB: db.asD1(),
    PAPERS: {} as R2Bucket,
    ASSETS: {} as Fetcher,
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD_HASH: 'x',
    SESSION_SECRET: 'test-session-secret-value-32bytes!!',
  };
}
