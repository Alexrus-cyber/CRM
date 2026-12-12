import { afterAll } from "vitest";
import type Database from "better-sqlite3";

export function closeTestSqlite() {
  const state = globalThis as typeof globalThis & {
    __crmSqlite?: Database.Database;
    __crmDatabase?: Promise<unknown>;
  };
  if (!state.__crmSqlite) return;
  state.__crmSqlite.close();
  delete state.__crmSqlite;
  delete state.__crmDatabase;
}

afterAll(closeTestSqlite);
