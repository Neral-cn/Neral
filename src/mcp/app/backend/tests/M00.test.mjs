import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const text = (path) => readFileSync(join(root, path), "utf8");
const json = (path) => JSON.parse(text(path));
const fixture = (name) => json("contracts/fixtures/" + name + ".json");

function temporaryDirectory(t) {
  const path = mkdtempSync(join(tmpdir(), "neral-m00-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function withDatabase(callback) {
  const directory = mkdtempSync(join(tmpdir(), "neral-m00-sqlite-"));
  try {
    const path = join(directory, "test.sqlite");
    const database = new DatabaseSync(path);
    try {
      database.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA journal_mode = WAL;
        CREATE TABLE projects (id INTEGER PRIMARY KEY);
        CREATE TABLE tasks (
          id INTEGER PRIMARY KEY,
          project_id INTEGER NOT NULL REFERENCES projects(id)
        );
      `);
      callback(database, path);
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("M00 directories and engineering files are present", () => {
  const boundaries = [
    "src/domain", "src/domain/projects", "src/domain/members", "src/domain/invitations",
    "src/domain/tasks", "src/domain/progress", "src/domain/files", "src/store",
    "src/store/migrations", "src/store/repositories", "src/store/transactions",
    "src/api", "src/mcp", "src/net", "src/torrent", "src/web", "src/web/assets",
    "src/web/components", "src/web/pages", "src/web/styles", "src/web/services",
    "contracts/schemas", "deploy",
  ];
  for (const directory of boundaries) {
    assert.ok(text(directory + "/README.md").trim(), directory);
  }
  const paths = [
    ".gitignore", ".gitattributes", ".github/workflows/ci.yml", "README.md",
    "AGENTS.md", "package.json", "docs/PROJECT_STATE.md", "docs/TASK_TRACKER.md",
    "docs/HANDOFF_A_B.md", "docs/DECISIONS.md", "docs/TEST_REPORT.md",
    "scripts/check-runtime.mjs", "scripts/lint.mjs", "scripts/smoke-demo.mjs",
  ];
  for (const path of paths) assert.ok(statSync(join(root, path)).isFile(), path);
  const config = json("package.json");
  assert.equal(config.productName, "Neral");
  assert.equal(config.type, "module");
  assert.equal(config.private, true);
  assert.equal(config.engines.node, "24.x");
  for (const script of ["test", "lint", "test:m00", "test:demo", "demo"]) {
    assert.ok(config.scripts[script], script);
  }
});

test("Node.js executes the ESM runtime check and loads SQLite", () => {
  const result = execFileSync(process.execPath, ["scripts/check-runtime.mjs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.match(result, /Node\.js 24\.\d+\.\d+ \| SQLite \d+\.\d+\.\d+/);
});

test("SQLite creates an on-disk database with WAL and foreign keys", () => {
  withDatabase((database, path) => {
    assert.ok(statSync(path).isFile());
    assert.equal(database.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    assert.equal(database.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM projects").get().n, 0);
  });
});

test("SQLite commits related writes and makes them visible to a second connection", () => {
  withDatabase((database, path) => {
    database.exec("BEGIN IMMEDIATE");
    database.exec("INSERT INTO projects VALUES (1)");
    database.exec("INSERT INTO tasks VALUES (1, 1)");
    database.exec("COMMIT");
    const reader = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(
        reader.prepare("SELECT COUNT(*) AS n FROM tasks JOIN projects ON projects.id = tasks.project_id").get().n,
        1,
      );
    } finally {
      reader.close();
    }
  });
});

test("SQLite rolls back earlier writes after a foreign key failure", () => {
  withDatabase((database) => {
    database.exec("INSERT INTO projects VALUES (1)");
    database.exec("BEGIN IMMEDIATE");
    database.exec("INSERT INTO projects VALUES (2)");
    database.exec("INSERT INTO tasks VALUES (1, 2)");
    try {
      assert.throws(() => database.exec("INSERT INTO tasks VALUES (2, 99)"), /FOREIGN KEY constraint failed/);
    } finally {
      database.exec("ROLLBACK");
    }
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM projects").get().n, 1);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM tasks").get().n, 0);
  });
});

test("Git ignores local state and secrets while accepting public templates and fixtures", (t) => {
  const path = temporaryDirectory(t);
  execFileSync("git", ["init", "--quiet", "--template="], { cwd: path });
  copyFileSync(join(root, ".gitignore"), join(path, ".gitignore"));
  const ignored = [
    "node_modules/module/index.js", "data/workspace.json", "demo/data/workspace.json",
    "dist/app.exe", "coverage/report.html", "logs/output.txt", "debug.log", "workspace.json",
    ".env", ".env.local", "demo/.env.production", "local/host.pem", "local/host.key",
    "local/cert.p12", "local/cert.pfx", "session.token", "demo/output/file.blob",
    ".neral/config.json", "secrets/host.json", "sessions/device.json", "invites/invite.txt",
    "credentials/session.json", "tokens/local.txt", "private.torrent", "local/file.fastresume",
    "local/project.neralbackup", "local/host-state.json",
  ];
  for (const suffix of ["sqlite", "sqlite3", "db"]) {
    ignored.push("neral." + suffix);
    for (const sidecar of ["wal", "shm", "journal"]) {
      ignored.push("neral." + suffix + "-" + sidecar);
    }
  }
  const allowed = [
    ".env.example", "demo/.env.example", "contracts/fixtures/core-domain.json",
    "tests/fixtures/demo-baseline.json", "deploy/config.example.json",
  ];
  const output = execFileSync(
    "git",
    ["-c", "core.excludesFile=", "check-ignore", "--no-index", "-z", "--stdin"],
    { cwd: path, encoding: "utf8", input: [...ignored, ...allowed].join("\0") + "\0" },
  );
  assert.deepEqual(output.split("\0").filter(Boolean), ignored);
});

test("the three T0.2 documents and their JSON examples are readable and marked Draft", () => {
  for (const name of ["network-transport", "core-domain", "harness-fields"]) {
    const draft = text("contracts/" + name + ".md");
    assert.match(draft, /状态\*\* Draft · draft-1/);
    assert.match(draft, /责任人\*\* A \/ B/);
    assert.match(draft, /待确认事项/);
    const example = fixture(name);
    assert.equal(example.status, "Draft");
    assert.equal(example.revision, "draft-1");
  }
});

test("network examples preserve an operation key across retries and distinguish failure states", () => {
  const { connection, request, timeout_recovery, states, session_revoked } = fixture("network-transport");
  assert.ok(connection.timeout_ms > 0 && request.timeout_ms > 0);
  assert.equal(timeout_recovery.receipt_lookup_by, "idempotency_key");
  assert.notEqual(timeout_recovery.replay_request_id, request.request_id);
  assert.equal(timeout_recovery.idempotency_key, request.idempotency_key);
  assert.deepEqual(states, [
    { state: "direct" }, { state: "relay" }, { state: "reconnecting" },
    { state: "unreachable", reason: "relay_unavailable" },
    { state: "unreachable", reason: "host_offline" },
  ]);
  assert.equal(session_revoked.host_id, connection.host_id);
  assert.equal(session_revoked.project_id, request.project_id);
  assert.equal(session_revoked.session_id, fixture("core-domain").session.session_id);
});

test("core examples link the project, task history, immutable file versions and progress", () => {
  const { project, members, invite, session, preferences, tasks, dependencies, file, completion, progress, event, receipt, errors } =
    fixture("core-domain");
  assert.ok([...members, invite, session, preferences, ...tasks, file, completion, progress, event, receipt]
    .every((object) => object.project_id === project.project_id));
  const memberIds = new Set(members.map((member) => member.member_id));
  assert.ok(memberIds.has(invite.target_member_id));
  assert.ok(memberIds.has(session.member_id));
  assert.equal(invite.target_member_id, preferences.member_id);
  assert.ok(tasks.every((task) => task.assignee_member_id === null || memberIds.has(task.assignee_member_id)));
  for (const dependency of dependencies) {
    assert.ok(tasks.some((task) => task.task_id === dependency.task_id));
    assert.ok(tasks.some((task) => task.task_id === dependency.depends_on_task_id));
    assert.notEqual(dependency.task_id, dependency.depends_on_task_id);
  }
  const completed = tasks.filter((task) => task.state === "completed");
  const completedTask = completed.find((task) => task.task_id === completion.task_id);
  assert.equal(completedTask.task_rev, completion.task_rev);
  assert.equal(completedTask.assignee_member_id, completion.member_id);
  const [version1, version2] = file.versions;
  assert.equal(completion.version_id, version1.version_id);
  assert.notEqual(completion.version_id, version2.version_id);
  assert.notEqual(version1.seed_metadata_ref, version2.seed_metadata_ref);
  assert.equal(version1.task_id, completion.task_id);
  assert.equal(progress.total_tasks, tasks.length);
  assert.equal(progress.completed_tasks, completed.length);
  assert.equal(progress.total_weight, tasks.reduce((weight, task) => weight + task.weight, 0));
  assert.equal(progress.completed_weight, completed.reduce((weight, task) => weight + task.weight, 0));
  assert.equal(event.task_id, completion.task_id);
  assert.equal(receipt.result.completion_id, completion.completion_id);
  assert.equal(errors.revision.status, 409);
  assert.equal(errors.revision.details.current_plan_rev, project.plan_rev);
  assert.equal(errors.idempotency.status, 409);
  assert.notEqual(errors.revision.code, errors.idempotency.code);
});

test("Harness field projection agrees with the core examples", () => {
  const { record } = fixture("harness-fields");
  const { project, completion, file, receipt } = fixture("core-domain");
  assert.deepEqual(record, {
    project_id: project.project_id,
    member_id: completion.member_id,
    task_id: completion.task_id,
    task_rev: completion.task_rev,
    plan_rev: project.plan_rev,
    file_id: file.file_id,
    version_id: completion.version_id,
    idempotency_key: receipt.idempotency_key,
  });
});

test("the original Demo source and static assets match their SHA-256 inventory", () => {
  const baseline = json("tests/fixtures/demo-baseline.json");
  const demoRoot = join(root, "demo");
  const required = [
    ".gitignore", "README.md", "launch.mjs", "mcp.mjs", "server.mjs", "smoke.mjs",
    "启动演示.cmd", "public/app.js", "public/index.html", "public/paper.png", "public/style.css",
  ];
  assert.deepEqual(Object.keys(baseline).sort(), required.sort());
  for (const path of required) {
    const digest = createHash("sha256").update(readFileSync(join(demoRoot, path))).digest("hex");
    assert.equal(digest, baseline[path], path);
  }
});
