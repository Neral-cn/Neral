import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex, PassThrough } from 'node:stream'
import test from 'node:test'
import assert from 'node:assert/strict'
import bencode from 'bencode'
import { createSeed, downloadSeed, inspectTorrent, magnetFor, referenceHash, serveSeed } from '../src/torrent/torrent.mjs'

const announce = 'neral://project-host/project-one/announce'

async function fixture (t) {
  const directory = await mkdtemp(join(tmpdir(), 'neral-m01-wire-'))
  t.after(async () => {
    for (const file of ['input.bin', 'output.bin']) await rm(join(directory, file), { force: true })
    await rmdir(directory)
  })
  const bytes = randomBytes(300 * 1024 + 113)
  const input = join(directory, 'input.bin')
  const output = join(directory, 'output.bin')
  await writeFile(input, bytes)
  const seed = await createSeed(input, { announce })
  return { bytes, directory, input, output, seed }
}

function testStreams () {
  const outbound = new PassThrough()
  const inbound = new PassThrough()
  return [
    Duplex.from({ readable: inbound, writable: outbound }),
    Duplex.from({ readable: outbound, writable: inbound })
  ]
}

test('creates a single-tracker private torrent and resolves v1 magnet references', async t => {
  const { bytes, seed } = await fixture(t)
  const info = inspectTorrent(seed.torrent)
  assert.equal(info.announce, announce)
  assert.equal(info.infoHash, seed.infoHash)
  assert.equal(info.length, bytes.length)
  assert.equal(info.pieces.length, 40)
  assert.equal(seed.sha256, createHash('sha256').update(bytes).digest('hex'))
  assert.equal(referenceHash(seed.torrent), seed.infoHash)
  assert.equal(referenceHash(magnetFor({ ...seed, announce })), seed.infoHash)
  assert.equal(referenceHash('magnet:?xt=urn:btih:PS2DKABGE26REKRW3KM7TYSVZSB7RH5K'), '7cb435002626bd122a36da99f9e255cc83f89faa')
  assert.throws(() => referenceHash('magnet:?xt=urn:btih:' + seed.infoHash + '&tr=https://example.org'), /private neral/)
  const altered = bencode.decode(seed.torrent)
  altered['url-list'] = ['https://example.org/file']
  assert.throws(() => inspectTorrent(bencode.encode(altered)), /additional tracker or peer/)
})

test('BitTorrent wire transfers multiple pieces and exposes only verified output', async t => {
  const { bytes, input, output, seed } = await fixture(t)
  const [listener, dialer] = testStreams()
  const serving = serveSeed(listener, input, seed)
  const receiving = downloadSeed(dialer, seed, output)
  const [, result] = await Promise.all([serving, receiving])
  assert.equal(result.length, bytes.length)
  assert.equal(result.sha256, seed.sha256)
  assert.deepEqual(await readFile(output), bytes)
})

test('rejects changed pieces and leaves no partial file', async t => {
  const { bytes, directory, input, output, seed } = await fixture(t)
  bytes[0] ^= 1
  await writeFile(input, bytes)
  const [listener, dialer] = testStreams()
  const serving = serveSeed(listener, input, seed)
  const [sent, received] = await Promise.allSettled([serving, downloadSeed(dialer, seed, output)])
  assert.equal(sent.status, 'rejected')
  assert.match(sent.reason.message, /Seed piece hash mismatch/)
  assert.equal(received.status, 'rejected')
  assert.deepEqual(await readdir(directory), ['input.bin'])
})

test('validates full SHA-256 and preserves an existing destination', async t => {
  const { directory, input, output, seed } = await fixture(t)
  const bad = { ...seed, sha256: '0'.repeat(64) }
  const [firstServer, firstClient] = testStreams()
  const first = await Promise.allSettled([serveSeed(firstServer, input, seed), downloadSeed(firstClient, bad, output)])
  assert.equal(first[1].status, 'rejected')
  assert.match(first[1].reason.message, /SHA-256 mismatch/)
  assert.deepEqual(await readdir(directory), ['input.bin'])
  await writeFile(output, 'old file')
  const [secondServer, secondClient] = testStreams()
  const second = await Promise.allSettled([serveSeed(secondServer, input, seed), downloadSeed(secondClient, seed, output)])
  assert.equal(second[1].status, 'rejected')
  assert.equal(second[1].reason.code, 'EEXIST')
  assert.equal(await readFile(output, 'utf8'), 'old file')
})
