import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from "node:crypto";
import {
  constants, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync,
  readFileSync, renameSync, rmSync, writeFileSync, linkSync,
} from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { openDatabase, transaction } from "./database.mjs";

const legacyMagic = Buffer.from("NERAL\x01");
const networkMagic = Buffer.from("NERAL\x02");
const seedMagic = Buffer.from("NERAL\x03");
const saltLength = 16;
const nonceLength = 12;
const tagLength = 16;
const headerLength = legacyMagic.length + saltLength + nonceLength;
const identityLength = 32;
const derive = promisify(scrypt);
const algorithm = "aes-256-gcm";
const databaseFile = "neral.sqlite";
const keyFile = "host.key";
const networkKeyFile = "iroh.key";
const seedDirectory = "enterprise-seeds";
const seedKeyFile = seedDirectory + "/.iroh-key";
const seedName = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.bin$/;
const manifestLimit = 16 * 1024 * 1024;

function isSeedFile(path) {
  return path.startsWith(seedDirectory + "/") && seedName.test(path.slice(seedDirectory.length + 1));
}

function passwordKey(password, salt) {
  if (typeof password !== "string" || password.length < 12 || password.length > 1024) {
    throw new Error("Use a backup password of at least 12 characters.");
  }
  return derive(password, salt, 32, { N: 65536, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
}

function readIdentity(path, required = true) {
  try {
    const identity = readFileSync(path);
    if (identity.length !== identityLength) throw new Error("Invalid Neral identity: " + path);
    return identity;
  } catch (error) {
    if (required || error.code !== "ENOENT") throw error;
    return null;
  }
}

function wantedSeeds(db) {
  return db.prepare(`
    SELECT v.version_id, v.size_bytes, n.sha256 FROM network_versions n
    JOIN file_versions v USING (project_id, version_id)
    WHERE n.server_wanted = 1 ORDER BY v.version_id
  `).all();
}

async function collectSeeds(dataDirectory, snapshot) {
  const db = new DatabaseSync(snapshot, { readOnly: true });
  let wanted;
  try {
    wanted = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'network_versions'").get()
      ? wantedSeeds(db) : [];
  } finally {
    db.close();
  }
  const files = await readdir(join(dataDirectory, seedDirectory), { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const available = new Map(files.map((file) => [file.name, file]));
  const entries = [];
  for (const version of wanted) {
    const name = version.version_id + ".bin";
    if (!seedName.test(name)) throw new Error("Invalid enterprise seed version ID in SQLite.");
    const file = available.get(name);
    if (!file) continue;
    if (!file.isFile()) throw new Error("Invalid enterprise seed file: " + name);
    entries.push({
      name: seedDirectory + "/" + name,
      source: join(dataDirectory, seedDirectory, name),
      size: version.size_bytes,
      sha256: version.sha256,
    });
  }
  return { entries, missing: wanted.length - entries.length };
}

async function* verifiedSeed(stream, { name, size, sha256 }) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > size) throw new Error("Enterprise seed size mismatch: " + name);
    hash.update(chunk);
    yield chunk;
  }
  if (bytes !== size || hash.digest("hex") !== sha256) throw new Error("Enterprise seed verification failed: " + name);
}

async function* payload(entries) {
  const manifest = Buffer.from(JSON.stringify(entries.map(({ name, size }) => ({ name, size }))));
  if (manifest.length > manifestLimit) throw new Error("Neral backup manifest is too large.");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(manifest.length);
  yield length;
  yield manifest;
  for (const entry of entries) {
    if (entry.identity) yield entry.identity;
    else if (isSeedFile(entry.name)) yield* verifiedSeed(createReadStream(entry.source), entry);
    else yield* createReadStream(entry.source);
  }
}

export async function backupHost(dataDirectory, destination, password) {
  const target = resolve(destination);
  if (existsSync(target)) throw new Error("Choose a new backup filename.");
  const database = join(dataDirectory, databaseFile);
  const identity = readIdentity(join(dataDirectory, keyFile));
  const networkIdentity = readIdentity(join(dataDirectory, networkKeyFile), false);
  const staging = mkdtempSync(join(dirname(target), ".neral-backup-"));
  try {
    const snapshot = join(staging, databaseFile);
    const source = new DatabaseSync(database, { readOnly: true, timeout: 5000 });
    try {
      await backup(source, snapshot);
    } finally {
      source.close();
    }
    const seeds = await collectSeeds(dataDirectory, snapshot);
    const seedIdentity = readIdentity(join(dataDirectory, seedKeyFile), false);
    if (seeds.entries.length && !seedIdentity) throw new Error("Enterprise seed identity is missing.");
    const entries = [
      { name: keyFile, size: identityLength, identity },
      { name: databaseFile, size: (await stat(snapshot)).size, source: snapshot },
    ];
    if (networkIdentity) entries.push({ name: networkKeyFile, size: identityLength, identity: networkIdentity });
    if (seedIdentity) entries.push({ name: seedKeyFile, size: identityLength, identity: seedIdentity });
    const salt = randomBytes(saltLength);
    const nonce = randomBytes(nonceLength);
    const header = Buffer.concat([seedMagic, salt, nonce]);
    const cipher = createCipheriv(algorithm, await passwordKey(password, salt), nonce);
    cipher.setAAD(header);
    const encrypted = join(staging, "archive.enc");
    writeFileSync(encrypted, header, { flag: "wx", mode: 0o600 });
    await pipeline(Readable.from(payload(entries.concat(seeds.entries))), cipher, createWriteStream(encrypted, { flags: "a" }));
    const output = await open(encrypted, "a");
    try {
      await output.writeFile(cipher.getAuthTag());
      await output.sync();
    } finally {
      await output.close();
    }
    try { linkSync(encrypted, target); }
    catch (error) {
      if (!["EXDEV", "ENOTSUP", "EPERM"].includes(error.code)) throw error;
      copyFileSync(encrypted, target, constants.COPYFILE_EXCL);
    }
    return { archive: target, includes_files: seeds.entries.length > 0, seed_files: seeds.entries.length, missing_seed_files: seeds.missing };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

async function decryptArchive(path, destination, password) {
  const archive = await open(path, "r");
  try {
    const { size } = await archive.stat();
    if (size < headerLength + identityLength + 100 + tagLength) throw new Error("Neral backup is incomplete.");
    const header = await readExactly(archive, headerLength, 0);
    const tag = await readExactly(archive, tagLength, size - tagLength);
    const signature = header.subarray(0, legacyMagic.length);
    if (![legacyMagic, networkMagic, seedMagic].some((magic) => signature.equals(magic))) {
      throw new Error("Unknown Neral backup format.");
    }
    const salt = header.subarray(legacyMagic.length, legacyMagic.length + saltLength);
    const nonce = header.subarray(legacyMagic.length + saltLength);
    const cipher = createDecipheriv(algorithm, await passwordKey(password, salt), nonce);
    cipher.setAAD(header);
    cipher.setAuthTag(tag);
    try {
      await pipeline(archive.createReadStream({ start: headerLength, end: size - tagLength - 1, autoClose: false }),
        cipher, createWriteStream(destination, { flags: "wx", mode: 0o600 }));
    } catch (error) {
      if (error.message.includes("authenticate")) throw new Error("Incorrect backup password or modified backup.");
      throw error;
    }
    return signature;
  } finally {
    await archive.close();
  }
}

async function readExactly(handle, length, position) {
  const bytes = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(bytes, filled, length - filled, position + filled);
    if (!bytesRead) throw new Error("Neral backup is incomplete.");
    filled += bytesRead;
  }
  return bytes;
}

async function unpackLegacy(handle, directory, hasNetworkKey) {
  const key = await readExactly(handle, identityLength, 0);
  writeFileSync(join(directory, keyFile), key, { flag: "wx", mode: 0o600 });
  if (hasNetworkKey) {
    const networkKey = await readExactly(handle, identityLength, identityLength);
    writeFileSync(join(directory, networkKeyFile), networkKey, { flag: "wx", mode: 0o600 });
  }
  await pipeline(handle.createReadStream({ start: identityLength * (hasNetworkKey ? 2 : 1), autoClose: false }),
    createWriteStream(join(directory, databaseFile), { flags: "wx", mode: 0o600 }));
  return [];
}

async function unpackSeedArchive(handle, directory) {
  const { size } = await handle.stat();
  const manifestSize = (await readExactly(handle, 4, 0)).readUInt32BE();
  if (manifestSize > manifestLimit || manifestSize > size - 4) throw new Error("Invalid Neral backup manifest size.");
  const manifest = JSON.parse((await readExactly(handle, manifestSize, 4)).toString("utf8"));
  if (!Array.isArray(manifest)) throw new Error("Invalid Neral backup manifest.");
  const fixedFiles = new Set([keyFile, networkKeyFile, seedKeyFile, databaseFile]);
  const entries = new Map();
  let offset = 4 + manifestSize;
  for (const entry of manifest) {
    const { name, size: length } = entry ?? {};
    if (typeof name !== "string" || (!fixedFiles.has(name) && !isSeedFile(name)) || entries.has(name) ||
        !Number.isSafeInteger(length) || length < 0 || length > size - offset ||
        (fixedFiles.has(name) && (name === databaseFile ? length < 100 : length !== identityLength))) {
      throw new Error("Invalid Neral backup entry.");
    }
    entries.set(name, { start: offset, length });
    offset += length;
  }
  const seeds = [...entries.keys()].filter(isSeedFile);
  if (offset !== size || !entries.has(keyFile) || !entries.has(databaseFile) || (seeds.length && !entries.has(seedKeyFile))) {
    throw new Error("Neral backup entries do not match the manifest.");
  }
  if (entries.has(seedKeyFile)) mkdirSync(join(directory, seedDirectory), { mode: 0o700 });
  for (const [name, { start, length }] of entries) {
    const path = join(directory, name);
    if (length === 0) {
      writeFileSync(path, Buffer.alloc(0), { flag: "wx", mode: 0o600 });
    } else {
      await pipeline(handle.createReadStream({ start, end: start + length - 1, autoClose: false }),
        createWriteStream(path, { flags: "wx", mode: 0o600 }));
    }
  }
  return seeds;
}

async function validateRestoredSeeds(db, directory, seeds) {
  if (!seeds.length) return;
  const wanted = new Map(wantedSeeds(db).map((version) => [seedDirectory + "/" + version.version_id + ".bin", version]));
  for (const name of seeds) {
    const version = wanted.get(name);
    if (!version) throw new Error("Enterprise seed has no active reference in SQLite: " + name);
    const path = join(directory, name);
    for await (const _ of verifiedSeed(createReadStream(path), { name, size: version.size_bytes, sha256: version.sha256 })) {
      // Verification consumes the encrypted snapshot's restored bytes in bounded chunks.
    }
  }
}

function validateRestore(db) {
  const check = db.prepare("PRAGMA integrity_check").all();
  if (check.length !== 1 || check[0].integrity_check !== "ok" || db.prepare("PRAGMA foreign_key_check").get()) {
    throw new Error("Backup failed SQLite integrity validation.");
  }
  transaction(db, () => {
    const now = new Date().toISOString();
    for (const sql of [
      "UPDATE device_sessions SET revoked_at = COALESCE(revoked_at, ?)",
      "UPDATE invitations SET revoked_at = COALESCE(revoked_at, ?) WHERE used_at IS NULL",
      "UPDATE operator_bindings SET revoked_at = COALESCE(revoked_at, ?)",
    ]) db.prepare(sql).run(now);
    db.exec("DELETE FROM remote_memberships");
  });
  const counts = db.prepare(`SELECT (SELECT COUNT(*) FROM projects) AS projects,
    (SELECT COUNT(*) FROM project_members) AS members, (SELECT COUNT(*) FROM tasks) AS tasks,
    (SELECT COUNT(*) FROM file_versions) AS file_versions,
    (SELECT COUNT(*) FROM completion_records) AS completion_records, (SELECT COUNT(*) FROM events) AS events`).get();
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return counts;
}

export async function restoreHost(archive, destination, password) {
  const target = resolve(destination);
  if (existsSync(target)) throw new Error("Restore into a new data directory.");
  mkdirSync(dirname(target), { recursive: true });
  const temporary = mkdtempSync(join(dirname(target), ".neral-restore-"));
  try {
    const decoded = join(temporary, "data.bin");
    const payloadDirectory = join(temporary, "recovered");
    mkdirSync(payloadDirectory, { mode: 0o700 });
    const format = await decryptArchive(archive, decoded, password);
    const handle = await open(decoded, "r");
    let seeds;
    try {
      seeds = format.equals(seedMagic) ? await unpackSeedArchive(handle, payloadDirectory) :
        await unpackLegacy(handle, payloadDirectory, format.equals(networkMagic));
    } finally {
      await handle.close();
    }
    const db = openDatabase(join(payloadDirectory, databaseFile));
    let counts;
    try {
      counts = validateRestore(db);
      await validateRestoredSeeds(db, payloadDirectory, seeds);
    } finally {
      db.close();
    }
    if (existsSync(target)) throw new Error("The destination directory now exists. Choose a fresh path.");
    renameSync(payloadDirectory, target);
    return { directory: target, ...counts, seed_files: seeds.length, authorizations_reset: true };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
