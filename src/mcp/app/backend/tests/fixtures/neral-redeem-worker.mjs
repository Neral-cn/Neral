import { parentPort, workerData } from "node:worker_threads";
import { openDatabase } from "../../src/store/database.mjs";
import { createCore } from "../../src/domain/core.mjs";

const { path, key, credential, input, operationKey, barrier } = workerData;
const db = openDatabase(path);
try {
  const core = createCore(db, { secretKey: Buffer.from(key, "hex") });
  parentPort.postMessage({ ready: true });
  Atomics.wait(new Int32Array(barrier), 0, 0, 30000);
  const result = core.execute("redeem_invite", credential, input, operationKey);
  parentPort.postMessage({ member_id: result.member_id });
} catch (error) {
  if (error.status) parentPort.postMessage({ status: error.status, code: error.code });
  else throw error;
} finally {
  db.close();
}
