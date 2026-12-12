import { RunError } from "../domain/run.mjs";

const context = (project, owner, id, sequence) => JSON.stringify(["conversation", project, owner, id, Number(sequence)]);

export class ConversationStore {
  constructor(driver, codec) {
    this.driver = driver;
    this.codec = codec;
  }

  message(project, owner, row) {
    return {
      id: row.message_id,
      sequence: Number(row.sequence),
      created_at: new Date(Number(row.created_at)).toISOString(),
      ...this.codec.open(row.payload, context(project, owner, row.message_id, row.sequence)),
    };
  }

  latest(project, owner) {
    return this.driver.withConnection(async db => {
      const rows = await db.all(
        `SELECT message_id, sequence, payload, created_at FROM conversation_messages
         WHERE project_id=? AND owner_id=? ORDER BY sequence DESC LIMIT 100`,
        [project, owner],
      );
      return rows.reverse().map(row => this.message(project, owner, row));
    });
  }

  append(project, owner, id, payload) {
    return this.driver.withConnection(async db => {
      await db.all(
        `INSERT INTO conversation_threads (project_id, owner_id) VALUES (?, ?)
         ON CONFLICT (project_id, owner_id) DO NOTHING`,
        [project, owner],
      );
      // Only this account's thread is locked while assigning its next message order.
      const [thread] = await db.all(
        "SELECT last_sequence FROM conversation_threads WHERE project_id=? AND owner_id=?" + (this.driver.lock ?? ""),
        [project, owner],
      );
      const [previous] = await db.all(
        `SELECT message_id, sequence, payload, created_at FROM conversation_messages
         WHERE project_id=? AND owner_id=? AND message_id=?`,
        [project, owner, id],
      );
      if (previous) {
        const stored = this.codec.open(previous.payload, context(project, owner, id, previous.sequence));
        if (JSON.stringify(stored) !== JSON.stringify(payload)) throw new RunError("idempotency_conflict", 409);
        return this.message(project, owner, previous);
      }
      const sequence = Number(thread.last_sequence) + 1;
      const createdAt = await db.now();
      const sealed = this.codec.seal(payload, context(project, owner, id, sequence));
      await db.all(
        `INSERT INTO conversation_messages (project_id, owner_id, message_id, sequence, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [project, owner, id, sequence, sealed, createdAt],
      );
      await db.all("UPDATE conversation_threads SET last_sequence=? WHERE project_id=? AND owner_id=?", [sequence, project, owner]);
      return { id, sequence, created_at: new Date(createdAt).toISOString(), ...payload };
    }, "write");
  }
}
