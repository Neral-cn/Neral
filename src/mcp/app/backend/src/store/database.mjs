import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const migrationsDir = new URL("./migrations/", import.meta.url);

export function openDatabase(path, { migrationDirectory = migrationsDir } = {}) {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    // Table-rebuild migrations (for example widening a CHECK constraint) need foreign key
    // enforcement off while they run. Verify the final schema before enabling it again.
    db.exec("PRAGMA foreign_keys = OFF;");
    migrate(db, migrationDirectory, path);
    const violations = db.prepare("PRAGMA foreign_key_check").all();
    if (violations.length) throw new Error("Database migration left foreign key violations");
    db.exec("PRAGMA foreign_keys = ON;");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transaction(db, callback, mode = "IMMEDIATE") {
  db.exec(mode === "DEFERRED" ? "BEGIN DEFERRED" : "BEGIN IMMEDIATE");
  try {
    const result = callback();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function backupBeforeUpgrade(db, path, versions) {
  if (path === ":memory:" || !db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get("schema_migrations")) return;
  const { version } = db.prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations").get();
  if (version <= 0 || version >= versions) return;
  const source = path instanceof URL ? fileURLToPath(path) : path;
  const backupDirectory = join(dirname(source), "migration-backups");
  mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });
  const name = basename(source) + ".before-v" + (version + 1) + "-" + randomUUID() + ".sqlite";
  db.prepare("VACUUM INTO ?").run(join(backupDirectory, name));
}

function migrate(db, directory, path) {
  const migrations = readdirSync(directory).filter((name) => /^\d{3}-[\w-]+\.sql$/.test(name)).sort();
  backupBeforeUpgrade(db, path, migrations.length);
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        filename TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        applied_at TEXT NOT NULL
      ) STRICT;
    `);
    const applied = db.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
    if (applied.length > migrations.length) throw new Error("Database needs a newer Neral version");
    for (const [index, filename] of migrations.entries()) {
      const version = index + 1;
      if (Number(filename.slice(0, 3)) !== version) throw new Error("Invalid migration sequence: " + filename);
      const sql = readFileSync(new URL(filename, directory), "utf8");
      const digest = createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex");
      const previous = applied[index];
      if (previous) {
        if (previous.version !== version || previous.filename !== filename || previous.sha256 !== digest) {
          throw new Error("Applied migration differs: " + filename);
        }
        continue;
      }
      db.exec(sql);
      db.prepare("INSERT INTO schema_migrations VALUES (?, ?, ?, ?)")
        .run(version, filename, digest, new Date().toISOString());
    }
  });
}
