// A managed copy per logical file. Archive versions remain immutable.
// Only server-generated IDs and the original display name may enter the path.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const supported = /\.(md|txt|csv|tsv|json|yaml|yml|xml|html|css|js|jsx|ts|tsx|mjs|py|sql|toml|rs|go|java|c|cpp|h)$/i;
const reserved = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
export function editable(name) {
  return typeof name === 'string' && name.length <= 160 && supported.test(name) &&
    !reserved.test(name) && !/^[. ]|[\\/:*?"<>|\x00-\x1f]/.test(name);
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export function createWorkspace(config, fail) {
  const root = config.workspaceRoot || path.join(config.dataDir, 'workspaces');
  fs.mkdirSync(root,{recursive:true});
  const base = fs.realpathSync(root);
  function location(project, file, name) {
    if (!/^p_[a-z0-9]+$/i.test(project) || !/^f_[a-z0-9]+$/i.test(file) || !editable(name)) {
      fail(422, 'INVALID_FILE', '该文件暂不支持工作区编辑');
    }
    let dir = base;
    for (const part of [project,file]) {
      dir = path.join(dir,part);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir);
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== dir) {
        fail(409,'WORKSPACE_INVALID','工作区目录已变更，请联系主机管理员');
      }
    }
    return path.join(dir,name);
  }
  function check(dest, previous) {
    const stat = fs.lstatSync(dest,{throwIfNoEntry:false});
    if (!stat) return false;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !previous ||
        stat.size !== Number(previous.size_bytes) || digest(fs.readFileSync(dest)) !== previous.sha256) {
      fail(409,'HOST_CHANGED','主机上的文件已更改，未覆盖。请将主机修改作为新版本合并。');
    }
    return true;
  }
  function write(version, previous, undo) {
    if (version.is_conflict || !editable(version.name)) return;
    const dest = location(version.project_id,version.file_id,version.name);
    const temp = path.join(path.dirname(dest),'.pending-'+randomUUID());
    const existed = check(dest,previous);
    try {
      fs.copyFileSync(path.join(config.dataDir,version.storage_path),temp,fs.constants.COPYFILE_EXCL);
      fs.renameSync(temp,dest);
      undo.push(()=>{
        check(dest,version);
        if (existed) fs.copyFileSync(path.join(config.dataDir,previous.storage_path),dest);
        else fs.unlinkSync(dest);
      });
    } finally { fs.rmSync(temp,{force:true}); }
  }
  return {write};
}
