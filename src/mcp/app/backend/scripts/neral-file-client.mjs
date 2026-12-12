import { open, readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { joinProject, openMember } from '../src/net/client.mjs';
import { networkInvitation } from '../src/net/invitations.mjs';
import { text } from 'node:stream/consumers';

function mainUsage() {
  return [
    'join <invitation.json|-> <member.json> <name> [alias] [role] [--relay-only]',
    'project <member.json>',
    'files <member.json> [cursor]',
    'seed <member.json> <file> [export.torrent] [--torrent <existing.torrent>]',
    'publish <member.json> <file> [export.torrent] --category <type> --key <operation-key> [--task <task-id>] [--base <version-id>] [--complete --task-rev <revision>] [--torrent <existing.torrent>]',
    'download <member.json> <magnet|info-hash|file.torrent> <destination>',
    'download-version <member.json> <version-id> <destination>',
  ].map(line => 'node scripts/neral-file-client.mjs ' + line).join('\n');
}

const [command, ...args] = process.argv.slice(2);
const bindAddress = process.env.NERAL_M01_BIND;
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const report = value => console.log(JSON.stringify(value, null, 2));

async function join(args) {
  const relayOnly = args.includes('--relay-only');
  const [invitationFile, memberFile, name, alias, role] = args.filter(value => value !== '--relay-only');
  if (!invitationFile || !memberFile || !name) throw new Error(mainUsage());
  const value = (invitationFile === '-' ? await text(process.stdin) : await readFile(invitationFile, 'utf8')).trim();
  const invitation = value.startsWith('neral:') ? networkInvitation(value) : JSON.parse(value.replace(/^\uFEFF/, ''));
  // Reserve the destination before redeeming the one-time invitation.
  const output = await open(memberFile, 'wx', 0o600);
  let completed = false;
  try {
    const state = await joinProject(invitation, {
      identityFile: memberFile + '.key',
      bindAddress,
      relayOnly,
      profile: { name, alias, role },
    });
    await output.writeFile(JSON.stringify(state, null, 2));
    completed = true;
    report({ project: state.projectName, memberId: state.memberId, stateFile: memberFile });
  } finally {
    await output.close();
    if (!completed) await rm(memberFile, { force: true });
  }
}

async function runMember(command, args) {
  const parsed = ['publish', 'seed'].includes(command) ? parseArgs({ args, allowPositionals: true, options: {
    category: { type: 'string' }, key: { type: 'string' }, task: { type: 'string' },
    base: { type: 'string' }, complete: { type: 'boolean' }, 'task-rev': { type: 'string' },
    torrent: { type: 'string' },
  } }) : { positionals: args, values: {} };
  const [memberFile, input, output] = parsed.positionals;
  const { category, key, task, base, complete, torrent } = parsed.values;
  const rawRevision = parsed.values['task-rev'];
  const taskRev = rawRevision && /^[1-9]\d*$/.test(rawRevision) ? Number(rawRevision) : undefined;
  if (!memberFile || (!['project', 'files'].includes(command) && !input) ||
      (command.startsWith('download') && !output) ||
      (command === 'publish' && (!category || !key))) {
    throw new Error(mainUsage());
  }
  if (complete && ((!task && !base) || !Number.isSafeInteger(taskRev))) {
    throw new Error('请用 project 查询任务的 task_rev，再通过 --task 或 --base 指定任务，并传入 --complete --task-rev <修订号>。');
  }
  if (!complete && rawRevision !== undefined) throw new Error('--task-rev 需与 --complete 一起使用。');
  const state = await readJson(memberFile);
  const member = await openMember(state, { identityFile: memberFile + '.key', bindAddress });
  try {
    if (command === 'project') {
      const { project, path, stats } = await member.project();
      report({ project, path, stats });
    } else if (command === 'files') {
      report(await member.files(input));
    } else if (command === 'seed' || command === 'publish') {
      const version = command === 'publish' ? {
        operationKey: key, category, ...(task ? { taskId: task } : {}),
        ...(base ? { baseVersionId: base } : {}), ...(complete ? { completeTask: true, taskRev } : {}),
      } : undefined;
      const seed = await member.seed(input, error => console.error('更新种源状态失败:', error.code ?? error.message), version,
        torrent ? { torrent: await readFile(torrent) } : {});
      if (output) await writeFile(output, seed.torrent, { flag: 'wx' });
      report({ name: seed.name, infoHash: seed.infoHash, sha256: seed.sha256, length: seed.length, magnet: seed.magnet,
        ...(seed.version ? { version: seed.version } : {}) });
      console.log('正在做种。按 Ctrl+C 停止。');
      const stop = new AbortController();
      const signal = () => stop.abort();
      process.once('SIGINT', signal);
      process.once('SIGTERM', signal);
      try {
        while (!stop.signal.aborted) await delay(1000, undefined, { signal: stop.signal });
      } catch (error) {
        if (error.name !== 'AbortError') throw error;
      } finally {
        process.off('SIGINT', signal);
        process.off('SIGTERM', signal);
      }
    } else if (command === 'download-version') {
      report(await member.downloadVersion(input, output));
    } else {
      const reference = input.startsWith('magnet:') || /^[a-f0-9]{40}$/i.test(input) ? input : await readFile(input);
      report(await member.download(reference, output));
    }
  } finally {
    await member.close();
  }
}

try {
  if (command === 'join') await join(args);
  else if (['project', 'files', 'seed', 'publish', 'download', 'download-version'].includes(command)) await runMember(command, args);
  else console.log(mainUsage());
} catch (error) {
  console.error(error.code ? `${error.code}: ${error.message}` : error.message);
  process.exitCode = 1;
}
