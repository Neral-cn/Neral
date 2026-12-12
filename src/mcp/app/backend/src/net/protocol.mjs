import { finished } from 'node:stream/promises';

const maximumHeader = 512 * 1024;

export class ProtocolError extends Error {
  constructor(code, message = code, { status, details } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function readBytes(stream, size) {
  return new Promise((resolve, reject) => {
    function clean() {
      stream.off('readable', receive);
      stream.off('end', closed);
      stream.off('close', closed);
      stream.off('error', failed);
    }

    function closed() {
      failed(new ProtocolError('STREAM_CLOSED'));
    }

    function failed(error) {
      clean();
      reject(error);
    }

    function receive() {
      const data = stream.read(size);
      if (data?.length === size) {
        clean();
        resolve(data);
      } else if (stream.destroyed || stream.readableEnded || data?.length) {
        closed();
      }
    }

    stream.on('readable', receive);
    stream.once('end', closed);
    stream.once('close', closed);
    stream.once('error', failed);
    receive();
  });
}

export async function readHeader(stream, timeoutMs = 15_000) {
  const timeout = setTimeout(() => stream.destroy(new ProtocolError('HEADER_TIMEOUT')), timeoutMs).unref();
  try {
    const prefix = await readBytes(stream, 4);
    const length = prefix.readUInt32BE();
    if (length < 2 || length > maximumHeader) throw new ProtocolError('INVALID_HEADER');
    const data = await readBytes(stream, length);
    try {
      const object = JSON.parse(data.toString('utf8'));
      if (!object || typeof object !== 'object' || Array.isArray(object)) {
        throw new ProtocolError('INVALID_HEADER');
      }
      return object;
    } catch {
      throw new ProtocolError('INVALID_HEADER');
    }
  } finally {
    clearTimeout(timeout);
  }
}

export function writeHeader(stream, header) {
  const encoded = Buffer.from(JSON.stringify(header));
  if (encoded.length > maximumHeader) throw new ProtocolError('HEADER_TOO_LARGE');
  const size = Buffer.alloc(4);
  size.writeUInt32BE(encoded.length);
  return new Promise((resolve, reject) => {
    stream.write(Buffer.concat([size, encoded]), error => error ? reject(error) : resolve());
  });
}

export async function reply(stream, data) {
  await writeHeader(stream, data);
  stream.end();
  await finished(stream, { readable: false, cleanup: true });
}

export async function request(transport, ticket, message, expectedId, { signal } = {}) {
  const { stream, path, stats } = await transport.dial(ticket, { expectedId, signal });
  // The transport handles its native errors; keep a listener between awaits.
  stream.on('error', () => {});
  try {
    await writeHeader(stream, message);
    const response = await readHeader(stream);
    if (!response.ok) throw new ProtocolError(response.code ?? 'M01_REQUEST_FAILED', response.code, response);
    return { ...response, path: path(), ...(stats ? { stats: stats() } : {}) };
  } finally {
    stream.end();
    // Allow the remote FIN to be received and the transport to close the stream.
    stream.resume();
  }
}

export async function sendFailure(stream, error) {
  if (!stream.destroyed && !stream.writableEnded) {
    try {
      const code = error instanceof ProtocolError ? error.code : 'M01_REQUEST_FAILED';
      await reply(stream, { ok: false, code, status: error instanceof ProtocolError ? error.status : undefined,
        details: error instanceof ProtocolError ? error.details : undefined });
    } catch {
      stream.destroy();
    }
  }
}
