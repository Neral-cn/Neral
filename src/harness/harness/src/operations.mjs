import { fingerprint, RunError } from "./domain/run.mjs";

export function operationKey(run, logicalKey) {
  return fingerprint([run.id, logicalKey]);
}

// The adapter's lookup must distinguish authoritative absence from an unavailable lookup.
export async function writeOperation({ mutate, run, project, context, name, logicalKey, payload,
  replaySafe = false, fault, validate = () => {}, beforeSend, invoke }) {
  const call = await mutate(async (_run, tx) => {
    const existing = await tx.call(logicalKey);
    const signature = fingerprint(payload);
    if (existing) {
      if (existing.signature !== signature) throw new RunError("operation_conflict");
      return existing;
    }
    const intent = {
      logical_key: logicalKey, operation_key: operationKey(run, logicalKey), signature, state: "intent",
    };
    await tx.putCall(intent);
    return intent;
  });
  if (call.state === "succeeded") return call.receipt;
  const record = (state, receipt) => mutate(async (current, tx) => {
    if (name === "claim") {
      if (state === "sent" || state === "unknown") current.runtime.lastUncertainClaimKey = logicalKey;
      else if (current.runtime.lastUncertainClaimKey === logicalKey) delete current.runtime.lastUncertainClaimKey;
    }
    await tx.putCall({ ...call, state, receipt });
  });
  const persist = async receipt => {
    validate(receipt);
    await record("succeeded", receipt);
    return receipt;
  };
  const request = { ...context(), operationKey: call.operation_key, signature: call.signature };
  let lookupStatus;
  if (["sent", "unknown"].includes(call.state)) {
    const lookup = await project.lookupReceipt?.(request, name) ?? { status: "unknown" };
    lookupStatus = lookup.status;
    if (lookupStatus === "found") return persist(lookup.receipt);
    if (lookupStatus !== "absent" && !(lookupStatus === "unknown" && replaySafe)) {
      throw new RunError("receipt_unknown");
    }
  }
  await beforeSend?.(lookupStatus);
  await record("sent");
  await fault?.("before_write", { name, logicalKey });
  let receipt;
  try {
    receipt = await invoke(request, payload);
  } catch (error) {
    await record(error.definitive === true ? "failed" : "unknown");
    throw error;
  }
  await fault?.("after_remote_write", { name, logicalKey });
  return persist(receipt);
}
