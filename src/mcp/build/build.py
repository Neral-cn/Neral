"""Windows x64 source build. No dependency on an existing Neral installation."""
import argparse, hashlib, json, os, shutil, subprocess, sys, urllib.request, zipfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
cache = root / '.cache'
lock = json.loads((root/'build/tools.lock.json').read_text())
release = json.loads((root/'build/release.sha256.json').read_text())
parser = argparse.ArgumentParser()
parser.add_argument('--verify',action='store_true',help='require exact v0.1.2 NetworkUI payload')
parser.add_argument('--no-installer',action='store_true')
parser.add_argument('--shell-only',action='store_true')
parser.add_argument('--out',default='NetworkUI')
args = parser.parse_args()
out = (root/'dist'/args.out).resolve()
if out.parent != root/'dist': sys.exit('Use a single output directory name')
out.mkdir(parents=True,exist_ok=False)
app = out/'Neral v0.1.2 Desktop'
app.mkdir()
cache.mkdir(exist_ok=True)

def sha(p):
    with p.open('rb') as f: return hashlib.file_digest(f,'sha256').hexdigest()

def check(p):
    if sha(p)!=lock['hashes'][p.name]: sys.exit('Unexpected SHA256: '+str(p))
    return p

def fetch(name,url):
    path=cache/name
    if not path.exists():
        print('Downloading',name,flush=True)
        tmp=path.with_suffix('.part')
        with urllib.request.urlopen(url,timeout=120) as response, tmp.open('wb') as f:
            shutil.copyfileobj(response,f)
        if sha(tmp)!=lock['hashes'][name]: sys.exit('Invalid download: '+name)
        tmp.replace(path)
    return check(path)

def run(cmd,cwd=root):
    subprocess.run(cmd,cwd=cwd,check=True)

sdk=lock['webview2']
wv=fetch(sdk,'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4370.26/'+sdk)
with zipfile.ZipFile(wv) as z:
    for part in ['Core','WinForms']:
        dll='Microsoft.Web.WebView2.'+part+'.dll'
        (app/dll).write_bytes(z.read('lib/net462/'+dll))
    (app/'WebView2Loader.dll').write_bytes(z.read('runtimes/win-x64/native/WebView2Loader.dll'))
    for name in ['LICENSE.txt','NOTICE.txt']:
        (app/('WebView2-'+name)).write_bytes(z.read(name))

shell=root/'src/shell'
icon=root/'src/Neral.ico'
exe=app/'Neral.exe'
csc=Path(os.environ['WINDIR'])/'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
refs=['System.dll','System.Drawing.dll','System.Windows.Forms.dll',app/'Microsoft.Web.WebView2.Core.dll',app/'Microsoft.Web.WebView2.WinForms.dll']
sources=['AssemblyInfo','ShellCommon','BackendProcess','MainForm','Program']
run([csc,'/nologo','/target:winexe','/platform:x64','/optimize+','/codepage:65001',
     '/out:'+str(exe),'/win32icon:'+str(icon),'/win32manifest:'+str(shell/'app.manifest'),
     '/resource:'+str(icon)+',Neral.ico',*['/r:'+str(x) for x in refs],*[shell/(s+'.cs') for s in sources]])
print('Compiler output:',sha(exe),flush=True)
# Legacy csc writes a new COFF timestamp and module GUID on every build.
# Never modify a different binary; only accept the exact known release digest.
candidate=bytearray(exe.read_bytes())
for offset,hex_data in lock['metadata'].items():
    start=int(offset)
    value=bytes.fromhex(hex_data)
    candidate[start:start+len(value)]=value
if hashlib.sha256(candidate).hexdigest()==lock['exe']:
    exe.write_bytes(candidate)
    print('Exact Neral.exe:',sha(exe),flush=True)
elif args.verify: sys.exit('Compiler or shell sources differ from this release')
else: print('Custom build: keeping original compiler metadata')
if args.shell_only: sys.exit(0)

node=Path(shutil.which('node.exe')).resolve()
npm=shutil.which('npm.cmd')
if subprocess.check_output([node,'-p','process.versions.node+"-"+process.arch'],text=True).strip() != lock['node']+'-x64':
    sys.exit('Use Node.js '+lock['node']+' x64')
runtime=app/'app/runtime'
runtime.mkdir(parents=True)
for file in [node,node.parent/'LICENSE']: shutil.copyfile(check(file),runtime/file.name)
web=root/'app/web'
backend=root/'app/backend'
for folder in [backend,web]:
    run([npm,'ci','--no-audit','--no-fund','--prefer-offline'],folder)
run([npm,'run','build'],web)
shutil.copytree(root/'resources',app,dirs_exist_ok=True)
target=app/'app/web'
shutil.copytree(web/'dist',target/'dist')
for file in web.glob('*.mjs'): shutil.copyfile(file,target/file.name)

def exclude(folder,names):
    rel=Path(folder).relative_to(backend).as_posix()
    skip={'.git','__pycache__','.env','coverage','.cache','data','logs','secrets','credentials','sessions','tokens','.neral'}
    if not rel.startswith('node_modules'):
        skip.update(n for n in names if (n.startswith('.env.') and n!='.env.example') or n.endswith(('.sqlite','.key','.db','.pem','.log','.bak','.pfx')))
    if rel=='node_modules': skip.add('.bin')
    if rel=='node_modules/zod': skip.add('src')
    if rel=='node_modules/@modelcontextprotocol/server/dist':
        skip.update(n for n in names if n.endswith('.map'))
    return skip

shutil.copytree(backend,app/'app/backend',ignore=exclude)
# Git checks out this fixture as LF. Restore release line endings only
# in the staged copy, and only if the result matches the published hash.
fixture = 'app/backend/tests/fixtures/demo-baseline.json'
if (app/fixture).is_file():
    raw = (app/fixture).read_bytes()
    crlf = raw.replace(b'\r\n', b'\n').replace(b'\n', b'\r\n')
    if raw != crlf and hashlib.sha256(crlf).hexdigest() == release[fixture]:
        (app/fixture).write_bytes(crlf)
files=sorted(p for p in app.rglob('*') if p.is_file())
actual={p.relative_to(app).as_posix():sha(p) for p in files}
diff=[p for p in sorted(set(actual)|set(release)) if actual.get(p)!=release.get(p)]
print('Payload files:',len(files),'differences:',len(diff),diff[:15],flush=True)
if diff and args.verify: sys.exit('Payload differs from release')
archive=out/'Neral-v0.1.2-Motion-Windows-x64-NetworkUI.zip'
with zipfile.ZipFile(archive,'w',zipfile.ZIP_DEFLATED,compresslevel=7) as z:
    for p in files:z.write(p,p.relative_to(out))
(out/'package.json').write_text(json.dumps(dict(version='0.1.2',zipSha256=sha(archive),fileCount=len(files))))
if not args.no_installer:
    name=lock['nsis']
    fetch(name,'https://downloads.sourceforge.net/project/nsis/NSIS%203/3.13/'+name)
    run([sys.executable,root/'build/build-installer.py',out])
print(out)
