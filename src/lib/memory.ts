import "server-only";

import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
  BaseStore,
  type GetOperation,
  type Item,
  type ListNamespacesOperation,
  type Operation,
  type OperationResults,
  type PutOperation,
  type SearchItem,
  type SearchOperation,
} from "@langchain/langgraph-checkpoint";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";

/**
 * Server-side memory, stored in one local SQLite file (data/memory.sqlite):
 *
 * - Short-term memory: LangGraph's SqliteSaver checkpointer keeps every chat
 *   thread's messages, keyed by thread_id.
 * - Long-term memory: SqliteStore below implements LangGraph's BaseStore so the
 *   agent can save facts about the user that are shared across all chats.
 */

const DB_PATH = process.env.MEMORY_DB_PATH || path.join(process.cwd(), "data", "memory.sqlite");
const NS_SEPARATOR = "\u001f";

type Row = { namespace: string; key: string; value: string; created_at: string; updated_at: string };

function toItem(row: Row): Item {
  return {
    namespace: row.namespace.split(NS_SEPARATOR),
    key: row.key,
    value: JSON.parse(row.value),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

function matchesPath(namespace: string[], pattern: string[], fromEnd: boolean) {
  if (pattern.length > namespace.length) return false;
  const part = fromEnd ? namespace.slice(-pattern.length) : namespace.slice(0, pattern.length);
  return pattern.every((p, i) => p === "*" || p === part[i]);
}

/** A small, persistent implementation of LangGraph's BaseStore on SQLite. */
export class SqliteStore extends BaseStore {
  constructor(private db: Database.Database) {
    super();
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_store (
        namespace  TEXT NOT NULL,
        key        TEXT NOT NULL,
        value      TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (namespace, key)
      )
    `);
  }

  async batch<Op extends Operation[]>(operations: Op): Promise<OperationResults<Op>> {
    const results = operations.map((op) => {
      if ("value" in op) return this.putOp(op);
      if ("key" in op) return this.getOp(op);
      if ("namespacePrefix" in op) return this.searchOp(op);
      return this.listNamespacesOp(op);
    });
    return results as OperationResults<Op>;
  }

  private getOp({ namespace, key }: GetOperation): Item | null {
    const row = this.db
      .prepare("SELECT * FROM memory_store WHERE namespace = ? AND key = ?")
      .get(namespace.join(NS_SEPARATOR), key) as Row | undefined;
    return row ? toItem(row) : null;
  }

  private putOp({ namespace, key, value }: PutOperation): void {
    const ns = namespace.join(NS_SEPARATOR);
    if (value === null) {
      this.db.prepare("DELETE FROM memory_store WHERE namespace = ? AND key = ?").run(ns, key);
      return;
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO memory_store (namespace, key, value, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(ns, key, JSON.stringify(value), now, now);
  }

  private searchOp({ namespacePrefix, filter, query, limit = 10, offset = 0 }: SearchOperation): SearchItem[] {
    const prefix = namespacePrefix.join(NS_SEPARATOR);
    const rows = (
      prefix
        ? this.db
            .prepare(
              `SELECT * FROM memory_store
               WHERE namespace = ? OR substr(namespace, 1, ?) = ?
               ORDER BY updated_at DESC`,
            )
            .all(prefix, prefix.length + 1, prefix + NS_SEPARATOR)
        : this.db.prepare("SELECT * FROM memory_store ORDER BY updated_at DESC").all()
    ) as Row[];

    // No embeddings here: `query` is a simple case-insensitive text match.
    const needle = query?.trim().toLowerCase();
    return rows
      .map(toItem)
      .filter((item) => !filter || Object.entries(filter).every(([k, v]) => item.value[k] === v))
      .filter((item) => !needle || JSON.stringify(item.value).toLowerCase().includes(needle))
      .slice(offset, offset + limit);
  }

  private listNamespacesOp({ matchConditions, maxDepth, limit, offset }: ListNamespacesOperation): string[][] {
    const rows = this.db.prepare("SELECT DISTINCT namespace FROM memory_store").all() as { namespace: string }[];
    const seen = new Set<string>();
    const out: string[][] = [];
    for (const { namespace } of rows) {
      let ns = namespace.split(NS_SEPARATOR);
      const ok = (matchConditions ?? []).every((c) => matchesPath(ns, c.path, c.matchType === "suffix"));
      if (!ok) continue;
      if (maxDepth !== undefined) ns = ns.slice(0, maxDepth);
      const id = ns.join(NS_SEPARATOR);
      if (!seen.has(id)) {
        seen.add(id);
        out.push(ns);
      }
    }
    return out.sort((a, b) => a.join("/").localeCompare(b.join("/"))).slice(offset, offset + limit);
  }
}

type Memory = { checkpointer: SqliteSaver; store: SqliteStore };

// Reuse one connection across requests (and across hot reloads in development).
const globalForMemory = globalThis as typeof globalThis & { __saminMemory?: Memory };

export function getMemory(): Memory {
  if (!globalForMemory.__saminMemory) {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    const db = new Database(DB_PATH);
    db.pragma("journal_mode = WAL");
    globalForMemory.__saminMemory = {
      checkpointer: new SqliteSaver(db),
      store: new SqliteStore(db),
    };
  }
  return globalForMemory.__saminMemory;
}

/** Long-term memories live under this namespace for each user. */
export function memoryNamespace(userId: string) {
  return [userId, "memories"];
}
