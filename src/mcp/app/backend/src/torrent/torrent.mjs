import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, open, link, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { promisify } from 'node:util'
import bencode from 'bencode'
import Wire from 'bittorrent-protocol'
import createTorrent from 'create-torrent'

const generateTorrent = promisify(createTorrent)
const blockSize = 16 * 1024
const pieceSize = 256 * 1024
const fileLimit = 1024 ** 3
const metadataLimit = 256 * 1024
const peerTimeout = 15_000
const infoHashPattern = /^[0-9a-f]{40}$/i
const digest = (algorithm, bytes) => createHash(algorithm).update(bytes).digest('hex')

function privateTracker (value) {
  if (typeof value !== 'string' || value.length > 512) throw new Error('Invalid private tracker')
  const address = new URL(value)
  if (address.protocol !== 'neral:' || !address.hostname || address.username ||
      address.password || address.search || address.hash || address.port) {
    throw new Error('Only a private neral:// tracker is allowed')
  }
  return value
}

function readText (value) {
  return value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : null
}

function validName (name) {
  return typeof name === 'string' && name.length > 0 && Buffer.byteLength(name) <= 255 &&
    !/[/\\\u0000-\u001f\u007f]/u.test(name) && name !== '.' && name !== '..'
}

export function inspectTorrent (torrent) {
  if (!(torrent instanceof Uint8Array) || !torrent.length || torrent.length > metadataLimit) {
    throw new Error('Invalid torrent metadata length')
  }
  const raw = Buffer.from(torrent)
  const parsed = bencode.decode(raw)
  if (!parsed?.info || !raw.equals(Buffer.from(bencode.encode(parsed)))) {
    throw new Error('Torrent metadata must use canonical bencoding')
  }
  const info = parsed.info
  const announce = privateTracker(readText(parsed.announce))
  const tiers = parsed['announce-list']
  if ((tiers !== undefined && (!Array.isArray(tiers) || tiers.length !== 1 ||
       !Array.isArray(tiers[0]) || tiers[0].length !== 1 || readText(tiers[0][0]) !== announce)) ||
      parsed.nodes !== undefined || parsed['url-list'] !== undefined || parsed.httpseeds !== undefined) {
    throw new Error('Torrent contains an additional tracker or peer discovery source')
  }
  const name = readText(info.name)
  const length = info.length
  const pieceLength = info['piece length']
  const pieces = info.pieces
  if (info.private !== 1 || info.files !== undefined || !validName(name) ||
      !Number.isSafeInteger(length) || length < 1 || length > fileLimit ||
      !Number.isSafeInteger(pieceLength) || pieceLength < blockSize || pieceLength > 1024 * 1024 ||
      !(pieces instanceof Uint8Array) || pieces.length !== Math.ceil(length / pieceLength) * 20) {
    throw new Error('Invalid private single-file torrent')
  }
  return {
    infoHash: digest('sha1', bencode.encode(info)),
    announce,
    name,
    length,
    pieceLength,
    pieces: Buffer.from(pieces)
  }
}

// An existing private torrent may only be seeded from a file that matches it piece by piece.
export async function verifySeedFile (torrent, filePath, { announce }) {
  privateTracker(announce)
  const meta = inspectTorrent(torrent)
  if (meta.announce !== announce) throw new Error('Torrent uses a different private tracker')
  const source = await open(filePath, 'r')
  try {
    const initial = await source.stat({ bigint: true })
    if (!initial.isFile() || initial.size !== BigInt(meta.length)) {
      throw new Error('Source file size does not match the torrent')
    }
    const hash = createHash('sha256')
    const pieceCount = meta.pieces.length / 20
    for (let index = 0; index < pieceCount; index++) {
      const start = index * meta.pieceLength
      const length = Math.min(meta.pieceLength, meta.length - start)
      const piece = Buffer.allocUnsafe(length)
      let offset = 0
      while (offset < length) {
        const { bytesRead } = await source.read(piece, offset, length - offset, start + offset)
        if (!bytesRead) throw new Error('Source file changed while verifying')
        offset += bytesRead
      }
      if (digest('sha1', piece) !== meta.pieces.subarray(index * 20, (index + 1) * 20).toString('hex')) {
        throw new Error('Source file does not match the torrent pieces')
      }
      hash.update(piece)
    }
    const final = await source.stat({ bigint: true })
    if (final.size !== initial.size || final.mtimeNs !== initial.mtimeNs || final.ctimeNs !== initial.ctimeNs) {
      throw new Error('Source file changed while verifying')
    }
    return { torrent: Buffer.from(torrent), infoHash: meta.infoHash, sha256: hash.digest('hex'), name: meta.name, length: meta.length }
  } finally {
    await source.close()
  }
}

export async function createSeed (filePath, { announce }) {
  privateTracker(announce)
  const name = basename(filePath)
  if (!validName(name)) throw new Error('Invalid seed filename')
  const source = await open(filePath, 'r')
  try {
    const initial = await source.stat()
    if (!initial.isFile() || !initial.size || initial.size > fileLimit) {
      throw new Error('Seed must be a non-empty single file of at most 1 GiB')
    }
    const hash = createHash('sha256')
    const input = Readable.from((async function * () {
      for await (const chunk of source.createReadStream({ autoClose: false, start: 0, end: initial.size - 1 })) {
        hash.update(chunk)
        yield chunk
      }
    })())
    const torrent = Buffer.from(await generateTorrent(input, {
      name,
      private: true,
      announceList: [[announce]],
      pieceLength: pieceSize,
      filterJunkFiles: false
    }))
    const after = await source.stat()
    const meta = inspectTorrent(torrent)
    if (after.size !== initial.size || after.mtimeMs !== initial.mtimeMs || meta.length !== initial.size) {
      throw new Error('Seed changed while hashing')
    }
    return { torrent, infoHash: meta.infoHash, sha256: hash.digest('hex'), name, length: meta.length }
  } finally {
    await source.close()
  }
}

function decodeBase32 (value) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let pending = 0
  const bytes = []
  for (const letter of value.toUpperCase()) {
    pending = (pending << 5) | alphabet.indexOf(letter)
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes.push(pending >> bits)
      pending &= (1 << bits) - 1
    }
  }
  return Buffer.from(bytes).toString('hex')
}

export function referenceHash (reference) {
  if (reference instanceof Uint8Array) return inspectTorrent(reference).infoHash
  if (typeof reference !== 'string' || reference.length > 2048) throw new Error('Invalid torrent reference')
  if (infoHashPattern.test(reference)) return reference.toLowerCase()
  const url = new URL(reference)
  if (url.protocol !== 'magnet:' || url.hostname || url.pathname || url.hash) {
    throw new Error('Expected a v1 magnet link')
  }
  for (const key of url.searchParams.keys()) {
    if (!['xt', 'dn', 'tr'].includes(key)) throw new Error('Unsupported magnet parameter')
  }
  const trackers = url.searchParams.getAll('tr')
  if (trackers.length > 1) throw new Error('Expected at most one private tracker')
  if (trackers.length) privateTracker(trackers[0])
  const identities = url.searchParams.getAll('xt')
  const match = identities.length === 1 && /^urn:btih:([0-9a-f]{40}|[A-Z2-7]{32})$/i.exec(identities[0])
  if (!match) throw new Error('Expected one v1 magnet info hash')
  return match[1].length === 40 ? match[1].toLowerCase() : decodeBase32(match[1])
}

export function magnetFor ({ infoHash, name, announce }) {
  if (typeof infoHash !== 'string' || !infoHashPattern.test(infoHash) || !validName(name)) {
    throw new Error('Invalid magnet metadata')
  }
  const parameters = new URLSearchParams({
    xt: 'urn:btih:' + infoHash.toLowerCase(),
    dn: name,
    tr: privateTracker(announce)
  })
  return 'magnet:?' + parameters.toString()
}

function verifyDelivery (metadata) {
  if (!metadata || typeof metadata.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(metadata.sha256)) {
    throw new Error('A trusted SHA-256 is required')
  }
  const parsed = inspectTorrent(metadata.torrent)
  if (metadata.infoHash !== undefined && metadata.infoHash !== parsed.infoHash) {
    throw new Error('Unexpected torrent information hash')
  }
  return parsed
}

function channel (stream) {
  const wire = new Wire()
  let settle
  const ended = new Promise(resolve => { settle = resolve })
  const fail = error => {
    settle(error)
    wire.destroy()
    stream.destroy()
  }
  stream.on('error', fail)
  wire.on('error', fail)
  stream.once('end', () => settle(null))
  stream.once('close', () => {
    settle(new Error('Peer channel closed'))
    wire.destroy()
  })
  wire.once('end', () => {
    settle(new Error('BitTorrent wire ended'))
    if (!stream.writableEnded && !stream.destroyed) stream.end()
  })
  return {
    wire,
    ended,
    fail,
    pipe () {
      stream.pipe(wire).pipe(stream, { end: false })
    },
    close () {
      stream.unpipe(wire)
      wire.destroy()
      stream.destroy()
    }
  }
}

async function finishWrite (stream) {
  const finish = finished(stream, { readable: false, cleanup: true })
  if (!stream.writableEnded) stream.end()
  await finish
}

async function finishDownload (stream, transfer) {
  const timer = setTimeout(() => transfer.fail(new Error('Peer did not finish the transfer')), peerTimeout)
  timer.unref()
  try {
    await finishWrite(stream)
    const error = await transfer.ended
    if (error) throw error
  } finally {
    clearTimeout(timer)
  }
}

function pieceHash (info, index) {
  return info.pieces.subarray(index * 20, (index + 1) * 20).toString('hex')
}

async function loadSeedPiece (file, info, index) {
  const start = index * info.pieceLength
  const piece = Buffer.allocUnsafe(Math.min(info.pieceLength, info.length - start))
  let offset = 0
  while (offset < piece.length) {
    const { bytesRead } = await file.read(piece, offset, piece.length - offset, start + offset)
    if (!bytesRead) throw new Error('Seed file changed during transfer')
    offset += bytesRead
  }
  if (digest('sha1', piece) !== pieceHash(info, index)) throw new Error('Seed piece hash mismatch')
  return piece
}

export async function serveSeed (stream, filePath, metadata) {
  const transfer = channel(stream)
  let file
  let idleTimer
  const { wire } = transfer
  const resetIdle = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => transfer.fail(new Error('Seed connection idle timeout')), peerTimeout)
    idleTimer.unref()
  }
  const reads = new Set()
  try {
    const info = verifyDelivery(metadata)
    file = await open(filePath, 'r')
    const stat = await file.stat()
    if (!stat.isFile() || stat.size !== info.length) throw new Error('Seed is unavailable or changed size')
    const pieceCount = info.pieces.length / 20
    const recentPieces = new Map()
    let handshaken = false
    wire.once('handshake', (hash, _id, extensions) => {
      if (hash !== info.infoHash || extensions.dht) {
        transfer.fail(new Error('Unexpected BitTorrent handshake'))
        return
      }
      handshaken = true
      resetIdle()
      wire.handshake(info.infoHash, randomBytes(20), { dht: false })
      const bits = Buffer.alloc(Math.ceil(pieceCount / 8))
      for (let piece = 0; piece < pieceCount; piece++) bits[piece >> 3] |= 128 >> (piece % 8)
      wire.bitfield(bits)
    })
    wire.on('interested', () => { if (handshaken) wire.unchoke() })
    wire.on('request', (index, offset, length, respond) => {
      const position = index * info.pieceLength + offset
      if (!handshaken || index < 0 || index >= pieceCount || offset < 0 ||
          length < 1 || length > blockSize || offset + length > info.pieceLength ||
          position + length > info.length || reads.size >= 64) {
        transfer.fail(new Error('Invalid BitTorrent block request'))
        return
      }
      resetIdle()
      if (!recentPieces.has(index)) {
        if (recentPieces.size === 4) recentPieces.delete(recentPieces.keys().next().value)
        recentPieces.set(index, loadSeedPiece(file, info, index))
      }
      const read = recentPieces.get(index)
        .then(piece => respond(null, piece.subarray(offset, offset + length)))
        .catch(transfer.fail).finally(() => reads.delete(read))
      reads.add(read)
    })
    resetIdle()
    transfer.pipe()
    const error = await transfer.ended
    if (error) throw error
    await finishWrite(stream)
  } finally {
    clearTimeout(idleTimer)
    transfer.close()
    await Promise.all(reads)
    await file?.close()
  }
}

async function waitForPeer (transfer, info) {
  const { wire } = transfer
  const ready = new Promise(resolve => wire.once('unchoke', resolve))
  const ended = transfer.ended.then(error => { throw error || new Error('Peer closed during BitTorrent handshake') })
  const marker = setTimeout(() => transfer.fail(new Error('BitTorrent handshake timeout')), peerTimeout)
  marker.unref()
  try {
    wire.once('handshake', (hash, _id, extensions) => {
      if (hash !== info.infoHash || extensions.dht) {
        transfer.fail(new Error('Unexpected BitTorrent handshake'))
        return
      }
      wire.interested()
    })
    transfer.pipe()
    wire.handshake(info.infoHash, randomBytes(20), { dht: false })
    await Promise.race([ready, ended])
  } finally {
    clearTimeout(marker)
  }
}

async function receivePiece (wire, index, length) {
  const pending = []
  for (let offset = 0; offset < length; offset += blockSize) {
    const blockLength = Math.min(blockSize, length - offset)
    pending.push(new Promise((resolve, reject) => {
      wire.request(index, offset, blockLength, (error, bytes) => {
        if (error) reject(error)
        else resolve(Buffer.from(bytes))
      })
    }))
  }
  return Buffer.concat(await Promise.all(pending), length)
}

async function writePiece (file, piece) {
  let offset = 0
  while (offset < piece.length) {
    const { bytesWritten } = await file.write(piece, offset, piece.length - offset)
    if (!bytesWritten) throw new Error('Could not save a complete piece')
    offset += bytesWritten
  }
}

export async function downloadSeed (stream, metadata, outputPath, { signal, onProgress } = {}) {
  const transfer = channel(stream)
  let stage
  let payload
  let file
  try {
    signal?.throwIfAborted()
    const info = verifyDelivery(metadata)
    stage = await mkdtemp(join(dirname(outputPath), '.neral-transfer-'))
    payload = join(stage, 'payload')
    file = await open(payload, 'wx', 0o600)
    await waitForPeer(transfer, info)
    transfer.wire.setTimeout(peerTimeout, true)
    const hash = createHash('sha256')
    for (let index = 0; index < info.pieces.length / 20; index++) {
      const length = Math.min(info.pieceLength, info.length - index * info.pieceLength)
      const piece = await receivePiece(transfer.wire, index, length)
      if (digest('sha1', piece) !== pieceHash(info, index)) throw new Error('BitTorrent piece hash mismatch')
      hash.update(piece)
      await writePiece(file, piece)
      onProgress?.(index * info.pieceLength + length, info.length)
    }
    const sha256 = hash.digest('hex')
    if (sha256 !== metadata.sha256) throw new Error('File SHA-256 mismatch')
    await finishDownload(stream, transfer)
    await file.close()
    file = undefined
    signal?.throwIfAborted()
    await link(payload, outputPath)
    return { name: info.name, length: info.length, sha256, infoHash: info.infoHash }
  } finally {
    transfer.close()
    await file?.close()
    if (payload) await rm(payload, { force: true })
    if (stage) await rmdir(stage)
  }
}
