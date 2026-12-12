import { join } from "node:path";
import { openPostgres, openSQLite } from "../src/store/run-store.mjs";
import { Worker } from "../src/worker.mjs";
import { Scheduler } from "../src/scheduler.mjs";
import { fixturePort, routes } from "./fixtures.mjs";

const [dir, checkpoint, timestamp] = process.argv.slice(2);
const schema = process.env.NERAL_PG_SCHEMA;
const clock = schema ? Date.now : () => Number(timestamp);
const store = schema
  ? await openPostgres({ connectionString: process.env.HARNESS_TEST_PG, options: "-c search_path=" + schema },
    { checkpointKey: process.env.NERAL_PG_CHECKPOINT_KEY })
  : await openSQLite(join(dir, "runs.sqlite"), { clock });
const { port: project } = fixturePort(dir, { clock });
const routing = routes();
const scheduler = new Scheduler({ store, project, routes: routing });
await scheduler.scan();
const worker = new Worker({
  store, project, routes: routing, limits: schema ? { workerLeaseMs: 450, heartbeatMs: 120 } :
    { workerLeaseMs: 100, heartbeatMs: 30 },
  fault(phase, { name }) {
    if (phase + ":" + name === checkpoint) process.exit(71);
  },
});
await worker.once();
await store.close();
