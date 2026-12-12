import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";

// Awaited store operations on two local SQLite connections must not block each other.
const sqliteQueues = new Map();

export function sqliteDriver(filename, clock = Date.now) {
  const db = new DatabaseSync(filename);
  const key = filename === ":memory:" ? Symbol() : resolve(filename).toLowerCase();
  db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL");
  const connection = {
    all: (sql, values = []) => db.prepare(sql).all(...values),
    exec: sql => db.exec(sql),
    now: clock,
    columns: table => db.prepare("SELECT name FROM pragma_table_info(?)").all(table).map(row => row.name),
  };
  const schedule = operation => {
    const pending = (sqliteQueues.get(key) ?? Promise.resolve()).then(operation);
    const tail = pending.catch(() => {});
    sqliteQueues.set(key, tail);
    tail.then(() => {
      if (sqliteQueues.get(key) === tail) sqliteQueues.delete(key);
    });
    return pending;
  };
  return {
    withConnection: (fn, mode) => schedule(async () => {
      if (mode) db.exec(mode === "write" ? "BEGIN IMMEDIATE" : "BEGIN");
      try {
        const result = await fn(connection);
        if (mode) db.exec("COMMIT");
        return result;
      } catch (error) {
        if (mode) db.exec("ROLLBACK");
        throw error;
      }
    }),
    close: () => schedule(() => db.close()),
  };
}

export async function postgresDriver(config) {
  const { Pool } = await import("pg");
  const pool = new Pool(config);
  return {
    lock: " FOR UPDATE",
    skipLocked: " FOR UPDATE SKIP LOCKED",
    withConnection: async (fn, mode) => {
      const client = await pool.connect();
      const connection = {
        all: async (sql, values = []) => {
          let index = 0;
          return (await client.query(sql.replace(/\?/g, () => "$" + ++index), values)).rows;
        },
        exec: sql => client.query(sql),
        columns: async table => (await client.query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1",
          [table],
        )).rows.map(row => row.column_name),
        now: async () => Number((await client.query(
          "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms",
        )).rows[0].ms),
      };
      try {
        if (mode) await client.query(mode === "write" ? "BEGIN" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const result = await fn(connection);
        if (mode) await client.query("COMMIT");
        return result;
      } catch (error) {
        if (mode) await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}
