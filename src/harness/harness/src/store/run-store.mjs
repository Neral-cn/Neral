import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { active, RunError, transition } from "../domain/run.mjs";
import { postgresDriver, sqliteDriver } from "./drivers.mjs";
import { ConversationStore } from "./conversation-store.mjs";

const migration = filename => readFileSync(new URL("../../migrations/" + filename, import.meta.url), "utf8");
const activeSql = active.map(state => "'" + state + "'").join(",");
const numeric = ["lease_until", "next_attempt_at", "deadline", "created_at", "updated_at"];
const encode = JSON.stringify;
const decode = JSON.parse;

function hydrate(row) {
  if (!row) return null;
  for (const key of numeric) row[key] = Number(row[key]);
  row.input = decode(row.input);
  row.runtime = decode(row.runtime);
  return row;
}

function checkpointCodec(key) {
  if (key == null) return { seal: encode, open: decode };
  const bytes = Buffer.from(key, "hex");
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new TypeError("checkpointKey must be 32 hex-encoded bytes");
  return {
    encrypted: true,
    seal(value, context) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", bytes, nonce).setAAD(Buffer.from(context));
      const encrypted = Buffer.concat([cipher.update(encode(value), "utf8"), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64");
    },
    open(value, context) {
      const payload = Buffer.from(value, "base64");
      const cipher = createDecipheriv("aes-256-gcm", bytes, payload.subarray(0, 12));
      cipher.setAAD(Buffer.from(context)).setAuthTag(payload.subarray(12, 28));
      return decode(Buffer.concat([cipher.update(payload.subarray(28)), cipher.final()]).toString("utf8"));
    },
  };
}

export async function openSQLite(filename, { clock, checkpointKey } = {}) {
  return open(sqliteDriver(filename, clock), checkpointKey);
}

export async function openPostgres(config, { checkpointKey } = {}) {
  if (!checkpointKey) throw new TypeError("PostgreSQL requires a checkpoint encryption key");
  return open(await postgresDriver(config), checkpointKey);
}

async function open(driver, checkpointKey) {
  try {
    const store = new RunStore(driver, checkpointCodec(checkpointKey));
    await store.migrate();
    return store;
  } catch (error) {
    await driver.close();
    throw error;
  }
}

class RunStore {
  constructor(driver, checkpoints) {
    this.driver = driver;
    this.checkpoints = checkpoints;
    this.conversations = new ConversationStore(driver, checkpoints);
  }

  close() {
    return this.driver.close();
  }

  async migrate() {
    await this.driver.withConnection(async db => {
      if (this.driver.lock) await db.all("SELECT pg_advisory_xact_lock(48120472)");
      await db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)");
      if (!(await db.all("SELECT version FROM schema_migrations WHERE version = 1")).length) {
        await db.exec(migration("001-runtime.sql"));
        await db.all("INSERT INTO schema_migrations (version) VALUES (1)");
      }
      if (!(await db.all("SELECT version FROM schema_migrations WHERE version = 2")).length) {
        if (!(await db.columns("artifacts")).includes("body")) await db.exec("ALTER TABLE artifacts ADD COLUMN body TEXT");
        for (const row of await db.all("SELECT run_id, artifact_key, payload FROM artifacts WHERE body IS NULL")) {
          const { bytes, ...metadata } = decode(row.payload);
          if (bytes === undefined) continue;
          await db.all("UPDATE artifacts SET payload=?, body=? WHERE run_id=? AND artifact_key=?", [
            encode(metadata), this.checkpoints.seal(bytes, row.run_id + ":artifact:" + row.artifact_key),
            row.run_id, row.artifact_key,
          ]);
        }
        await db.exec(migration("002-artifact-retention.sql"));
        await db.all("INSERT INTO schema_migrations (version) VALUES (2)");
      }
      if (this.checkpoints.encrypted &&
          !(await db.all("SELECT version FROM schema_migrations WHERE version = 3")).length) {
        await this.encryptLegacyData(db);
        await db.all("INSERT INTO schema_migrations (version) VALUES (3)");
      }
      if (!(await db.all("SELECT version FROM schema_migrations WHERE version = 4")).length) {
        await db.exec(migration("004-conversations.sql"));
        await db.all("INSERT INTO schema_migrations (version) VALUES (4)");
      }
    }, "write");
  }

  async encryptLegacyData(db) {
    // Legacy codecs stored JSON directly. Ciphertext is encoded as raw base64.
    const sealLegacy = (value, context) => {
      let decoded;
      try {
        decoded = decode(value);
      } catch {
        return undefined;
      }
      return this.checkpoints.seal(decoded, context);
    };
    for (const { run_id, step_no, checkpoint } of await db.all(
      "SELECT run_id, step_no, checkpoint FROM steps WHERE checkpoint IS NOT NULL",
    )) {
      const sealed = sealLegacy(checkpoint, run_id + ":" + step_no);
      if (sealed !== undefined) {
        await db.all("UPDATE steps SET checkpoint=? WHERE run_id=? AND step_no=?", [sealed, run_id, step_no]);
      }
    }
    for (const { run_id, artifact_key, body } of await db.all(
      "SELECT run_id, artifact_key, body FROM artifacts WHERE body IS NOT NULL",
    )) {
      const sealed = sealLegacy(body, run_id + ":artifact:" + artifact_key);
      if (sealed !== undefined) {
        await db.all("UPDATE artifacts SET body=? WHERE run_id=? AND artifact_key=?", [sealed, run_id, artifact_key]);
      }
    }
  }

  enqueue(input, maxRunMs) {
    return this.driver.withConnection(async db => {
      const existing = async () => (await db.all(
        "SELECT * FROM runs WHERE project_id=? AND task_id=? AND dispatch_key=?",
        [input.project_id, input.task_id, input.dispatch_key],
      ))[0];
      const previous = await existing();
      if (previous) return hydrate(previous);
      const now = await db.now();
      const [row] = await db.all(`
        INSERT INTO runs (id, project_id, task_id, spec_rev, dispatch_key, owner_id, agent_id,
          route_id, state, next_attempt_at, deadline, created_at, updated_at, input, runtime)
        VALUES (?,?,?,?,?,?,?,?,'queued',?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING *
      `, [randomUUID(), input.project_id, input.task_id, input.task_rev, input.dispatch_key,
        input.owner_id, input.agent_id, input.route_id, now,
        Math.min(now + maxRunMs, input.deadline ?? Infinity), now, now, encode(input), "{}"]);
      if (!row) return hydrate(await existing());
      await this.event(db, row, "dispatched", now);
      return hydrate(row);
    }, "write");
  }

  leaseNext(ms) {
    return this.driver.withConnection(async db => {
      const now = await db.now();
      const [row] = await db.all(`
        SELECT * FROM runs WHERE
          (state IN ('queued','retry_wait') AND next_attempt_at <= ?) OR
          (state = 'executing' AND lease_until <= ?) OR
          (state = 'waiting_user' AND deadline <= ? AND next_attempt_at <= ?)
        ORDER BY next_attempt_at, created_at, id LIMIT 1
      ` + (this.driver.skipLocked ?? ""), [now, now, now, now]);
      if (!row) return null;
      const run = hydrate(row);
      const expired = run.state === "executing";
      if (run.state === "waiting_user") transition(run, "queued");
      transition(run, "executing");
      run.worker_fence += 1;
      run.lease_until = now + ms;
      run.runtime.first_started_at ??= now;
      await this.save(db, run, now);
      await this.event(db, run, expired ? "lease_taken_over" : "worker_acquired", now, { fence: run.worker_fence });
      return run;
    }, "write");
  }

  get(projectId, id) {
    return this.driver.withConnection(async db => hydrate((await db.all(
      "SELECT * FROM runs WHERE project_id=? AND id=?", [projectId, id],
    ))[0]));
  }

  list(projectId, taskId) {
    return this.driver.withConnection(async db => (await db.all(
      "SELECT * FROM runs WHERE project_id=? AND task_id=? ORDER BY created_at DESC, id DESC LIMIT 100",
      [projectId, taskId],
    )).map(hydrate));
  }

  activeAfter(id, limit) {
    return this.driver.withConnection(async db => (await db.all(
      `SELECT * FROM runs WHERE id > ? AND state IN (${activeSql}) ORDER BY id LIMIT ?`, [id, limit],
    )).map(hydrate));
  }

  mutate(id, { projectId, fence, permitStop = false, skipUnchanged = false } = {}, change) {
    return this.driver.withConnection(async db => {
      const [row] = await db.all("SELECT * FROM runs WHERE id=?" + (this.driver.lock ?? ""), [id]);
      const run = hydrate(row);
      if (!run || (projectId != null && run.project_id !== projectId)) throw new RunError("run_not_found", 404);
      const now = await db.now();
      if (fence != null) {
        if (run.state !== "executing" || run.worker_fence !== fence || run.lease_until <= now) {
          throw new RunError("worker_lease_lost");
        }
        if (!permitStop && run.runtime.stop) throw new RunError("run_stopping");
        if (!permitStop && run.deadline <= now) throw new RunError("deadline_exceeded");
      }
      const before = skipUnchanged && encode(run);
      const tx = this.context(db, run, now);
      const result = await change(run, tx);
      if (!skipUnchanged || encode(run) !== before) await this.save(db, run, now);
      return result ?? run;
    }, "write");
  }

  async save(db, run, now) {
    run.updated_at = now;
    await db.all(`UPDATE runs SET state=?, step=?, worker_fence=?, lease_until=?, next_attempt_at=?,
      updated_at=?, runtime=? WHERE id=?`, [run.state, run.step, run.worker_fence, run.lease_until,
      run.next_attempt_at, now, encode(run.runtime), run.id]);
  }

  async event(db, run, kind, now, details = {}) {
    await db.all(`INSERT INTO events(run_id, project_id, seq, kind, created_at, details)
      SELECT ?, ?, COALESCE(MAX(seq),0)+1, ?, ?, ? FROM events WHERE run_id=?`,
    [run.id, run.project_id, kind, now, encode(details), run.id]);
  }

  context(db, run, now) {
    return {
      now,
      event: (kind, details) => this.event(db, run, kind, now, details),
      step: async (kind, details = {}, checkpoint) => {
        run.step += 1;
        await db.all("INSERT INTO steps VALUES (?,?,?,?,?,?)",
          [run.id, run.step, kind, checkpoint === undefined ? null :
            this.checkpoints.seal(checkpoint, run.id + ":" + run.step), encode(details), now]);
      },
      checkpoint: async () => {
        const [row] = await db.all(
          "SELECT step_no, checkpoint FROM steps WHERE run_id=? AND kind<>'answer' AND checkpoint IS NOT NULL ORDER BY step_no DESC LIMIT 1",
          [run.id],
        );
        return row ? this.checkpoints.open(row.checkpoint, run.id + ":" + row.step_no) : undefined;
      },
      call: async key => {
        const [row] = await db.all("SELECT * FROM calls WHERE run_id=? AND logical_key=?", [run.id, key]);
        return row && { ...row, receipt: decode(row.receipt) };
      },
      putCall: call => db.all(`INSERT INTO calls VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(run_id,logical_key) DO UPDATE SET state=excluded.state,
        receipt=excluded.receipt, updated_at=excluded.updated_at`,
      [run.id, call.logical_key, call.operation_key, call.signature, call.state,
        encode(call.receipt ?? null), now]),
      artifact: ({ bytes, ...artifact }) => db.all(`INSERT INTO artifacts VALUES (?,?,?,?)
        ON CONFLICT(run_id,artifact_key) DO UPDATE SET payload=excluded.payload, body=excluded.body`,
      [run.id, artifact.key, encode(artifact),
        bytes === undefined ? null : this.checkpoints.seal(bytes, run.id + ":artifact:" + artifact.key)]),
      artifacts: async (includeBytes = true) => (await db.all(
        "SELECT artifact_key, payload" + (includeBytes ? ", body" : "") + " FROM artifacts WHERE run_id=? ORDER BY artifact_key",
        [run.id],
      )).map(row => ({
        ...decode(row.payload),
        ...(row.body == null ? {} : { bytes: this.checkpoints.open(row.body, run.id + ":artifact:" + row.artifact_key) }),
      })),
      clearAnswer: () => db.all("UPDATE steps SET checkpoint=NULL WHERE run_id=? AND kind='answer'", [run.id]),
      answer: async () => {
        const [row] = await db.all(
          "SELECT step_no, checkpoint FROM steps WHERE run_id=? AND kind='answer' AND checkpoint IS NOT NULL ORDER BY step_no DESC LIMIT 1",
          [run.id],
        );
        return row ? this.checkpoints.open(row.checkpoint, run.id + ":" + row.step_no) : undefined;
      },
    };
  }

  detail(projectId, id) {
    return this.driver.withConnection(async db => {
      const run = hydrate((await db.all("SELECT * FROM runs WHERE project_id=? AND id=?", [projectId, id]))[0]);
      if (!run) return null;
      const { artifacts } = this.context(db, run, run.updated_at);
      const steps = await db.all(
        "SELECT step_no, kind, details, created_at FROM steps WHERE run_id=? ORDER BY step_no", [id],
      );
      const events = await db.all(
        "SELECT seq, kind, created_at, details FROM events WHERE run_id=? ORDER BY seq", [id],
      );
      return {
        run, steps: steps.map(row => ({ ...row, created_at: Number(row.created_at), details: decode(row.details) })),
        events: events.map(row => ({ ...row, created_at: Number(row.created_at), details: decode(row.details) })),
        artifacts: await artifacts(false),
      };
    }, "read");
  }

  purgeCheckpoints(retentionMs) {
    return this.driver.withConnection(async db => {
      const cutoff = await db.now() - retentionMs;
      await db.all(`UPDATE steps SET checkpoint=NULL WHERE checkpoint IS NOT NULL
        AND run_id IN (SELECT id FROM runs WHERE state NOT IN (${activeSql}) AND updated_at < ?)`,
      [cutoff]);
      await db.all(`UPDATE artifacts SET body=NULL WHERE body IS NOT NULL
        AND run_id IN (SELECT id FROM runs WHERE state NOT IN (${activeSql}) AND updated_at < ?)`,
      [cutoff]);
    }, "write");
  }

  metrics(projectId = null) {
    return this.driver.withConnection(async db => {
      const now = await db.now();
      const counts = await db.all(`SELECT state,count(*) AS total,
        SUM(CASE WHEN state='executing' AND lease_until <= ? THEN 1 ELSE 0 END) AS expired
        FROM runs WHERE (CAST(? AS TEXT) IS NULL OR project_id=?) GROUP BY state`,
      [now, projectId, projectId]);
      return Object.fromEntries(counts.map(row => [
        row.state, { total: Number(row.total), expired: Number(row.expired) },
      ]));
    });
  }

  eventCounts(projectId = null) {
    return this.driver.withConnection(async db => {
      const counts = await db.all(`SELECT kind,count(*) AS total FROM events
        WHERE (CAST(? AS TEXT) IS NULL OR project_id=?) GROUP BY kind`, [projectId, projectId]);
      return Object.fromEntries(counts.map(row => [row.kind, Number(row.total)]));
    });
  }
}
