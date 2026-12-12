import { execFile } from 'node:child_process';
import { open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const runFile = promisify(execFile);

export function desktopWorkspaceAccess(req) {
  return process.env.NERAL_DESKTOP === '1'
    && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
}

export async function pickWorkspaceFolder() {
  const { stdout } = await runFile('powershell.exe', ['-NoProfile', '-STA', '-Command',
    "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding; Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '选择工作区'; if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }"],
  { encoding: 'buffer', timeout: 300000, windowsHide: true });
  const folder = new TextDecoder('utf-8', { fatal: true }).decode(stdout);
  if (!folder) return null;
  if (!path.isAbsolute(folder) || folder.includes('\uFFFD')) throw new Error('文件夹路径无效');
  return { path: folder, name: path.basename(folder) || folder };
}

export function workspaceDocumentBytes({ name, content, encoding }) {
  if (typeof content !== 'string' || !content.trim()) throw new Error('文档正文为空');
  if (encoding != null && typeof encoding !== 'string') throw new Error('不支持的文档编码');
  const normalized = encoding?.trim().toLowerCase() ?? '';
  if (/^base[-_]?64$/.test(normalized)) {
    if (content.length > 2_800_000 || content.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(content)) {
      throw new Error('文件的 Base64 数据无效或过长');
    }
    const bytes = Buffer.from(content, 'base64');
    if (/\.pdf$/i.test(name) && !bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
      throw new Error('返回的数据不是有效的 PDF 文件');
    }
    if (/\.(?:docx|xlsx|pptx|odt|ods|odp|zip)$/i.test(name) && !bytes.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4]))) {
      throw new Error('返回的数据不是有效的文档包');
    }
    return bytes;
  }
  if (normalized && !/^utf[-_]?8$/.test(normalized)) throw new Error('不支持的文档编码');
  if (/\.(?:pdf|docx|xlsx|pptx|doc|xls|ppt|odt|ods|odp|png|jpe?g|gif|webp|zip)$/i.test(name)) {
    throw new Error('该文件格式需要对应的二进制文件内容');
  }
  if (content.length > 200_000) throw new Error('文档正文超过长度限制');
  return Buffer.from(content, 'utf8');
}

export async function writeWorkspaceDocument(folder, requestedName, bytes) {
  if (!folder || !path.isAbsolute(folder)) throw new Error('请先选择一个有效的本机工作区');
  const extension = /\.[a-z0-9]{1,16}$/i.exec(requestedName)?.[0] ?? '.md';
  const base = requestedName.endsWith(extension) ? requestedName.slice(0, -extension.length) : requestedName;
  if (!base || /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(base)
      || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(base)) {
    throw new Error('文档名称无效，请使用普通文件名');
  }
  const root = await realpath(folder).catch(() => {
    throw new Error('所选工作区无法访问，请重新选择文件夹');
  });
  for (let index = 1; index <= 100; index += 1) {
    const name = base + (index === 1 ? '' : ` (${index})`) + extension;
    const destination = path.join(root, name);
    const handle = await open(destination, 'wx').catch((error) => {
      if (error.code === 'EEXIST') return null;
      throw new Error('无法在工作区新建文件，请检查文件夹及写入权限');
    });
    if (!handle) continue;
    try {
      await handle.writeFile(bytes);
      await handle.close();
      return name;
    } catch {
      await handle.close().catch(() => undefined);
      await unlink(destination).catch(() => undefined);
      throw new Error('写入工作区失败，请检查文件夹及剩余空间');
    }
  }
  throw new Error('工作区中已有太多同名文档，请换一个名称');
}
