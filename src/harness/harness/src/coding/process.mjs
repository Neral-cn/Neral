import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { stopProcessTree } from '../sandbox/process-tree.mjs';
import { RunError } from '../domain/run.mjs';

export function codingEnvironment(home) {
  const system = process.platform === 'win32'
    ? { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH } : { PATH: '/usr/local/bin:/usr/bin:/bin' };
  return {
    ...system, HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1',
  };
}

function decode(chunks, truncated) {
  const bytes = Buffer.concat(chunks);
  return truncated ? new StringDecoder('utf8').write(bytes) : bytes.toString('utf8');
}

export function runCodingProcess(command, args, { cwd, env, signal, input, maxBytes = 128 * 1024, truncate = false }) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32',
      stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let size = 0;
    let outputLimited = false;
    const stdout = [];
    const stderr = [];
    const stop = () => stopProcessTree(child);
    const collect = chunks => chunk => {
      const remaining = maxBytes - size;
      size += chunk.length;
      if (size > maxBytes) {
        outputLimited = true;
        if (!truncate) stop();
      }
      if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
    };
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.stdin?.on('error', () => {});
    if (input != null) child.stdin.end(input);
    child.once('error', () => reject(new RunError('coding_process_unavailable', 503)));
    child.once('exit', () => stopProcessTree(child, { exited: true }));
    child.once('close', code => {
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) reject(signal.reason);
      else if (outputLimited && !truncate) reject(new RunError('coding_output_limit', 422));
      else resolve({
        exit_code: code,
        stdout: decode(stdout, outputLimited),
        stderr: decode(stderr, outputLimited),
        truncated: outputLimited,
      });
    });
  });
}
