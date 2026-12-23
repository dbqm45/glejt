import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll } from "vitest";
import { PostgresStore } from "../postgres-store.js";

/**
 * Where the tests find PostgreSQL, for example
 * `postgres://glejt:glejt@127.0.0.1:5432/glejt_test`. The user needs the right
 * to create schemas in that database.
 */
export const DATABASE_URL = process.env["GLEJT_TEST_POSTGRES_URL"];

/**
 * Without a database the tests are skipped on a developer's machine, where
 * that is a choice, and fail in CI, where it would be an accident.
 */
export function databaseAvailable(): boolean {
  if (DATABASE_URL !== undefined && DATABASE_URL !== "") return true;
  if (process.env["CI"] !== undefined) {
    throw new Error("GLEJT_TEST_POSTGRES_URL is not set, so the PostgreSQL tests cannot run");
  }
  return false;
}

const TABLES = [
  "glejt_executions",
  "glejt_idempotency",
  "glejt_ledger",
  "glejt_ledger_heads",
  "glejt_checkpoints",
];

/**
 * Gives one test file a database schema of its own, so files can run side by
 * side. Call it inside a `describe`.
 */
export function testDatabase() {
  // Lowercase letters and digits only, so the name needs no quoting anywhere.
  const schema = `glejt_test_${randomBytes(6).toString("hex")}`;
  const pools: pg.Pool[] = [];

  function connect(): pg.Pool {
    const pool = new pg.Pool({
      connectionString: DATABASE_URL,
      options: `-c search_path=${schema}`,
      max: 5,
    });
    pools.push(pool);
    return pool;
  }

  let main: pg.Pool | undefined;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: DATABASE_URL });
    await admin.connect();
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
    } finally {
      await admin.end();
    }
    main = connect();
    await new PostgresStore({ pool: main }).migrate();
  });

  afterAll(async () => {
    await Promise.all(pools.map((pool) => pool.end()));
    const admin = new pg.Client({ connectionString: DATABASE_URL });
    await admin.connect();
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  });

  return {
    schema,
    /** A pool of connections that see only this file's schema. */
    connect,
    /** An empty store. Everything written by earlier tests of the file is removed. */
    makeStore: async (): Promise<PostgresStore> => {
      if (main === undefined) throw new Error("The test database is not ready yet");
      await main.query(`TRUNCATE ${TABLES.join(", ")}`);
      return new PostgresStore({ pool: main });
    },
    /** The same data through fresh connections, as a restarted process would see it. */
    reopen: (): Promise<PostgresStore> => Promise.resolve(new PostgresStore({ pool: connect() })),
  };
}
