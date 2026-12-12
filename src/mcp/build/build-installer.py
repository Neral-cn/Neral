from hashlib import file_digest
from pathlib import Path
from zipfile import ZipFile
import json
import subprocess
import sys


build = Path(__file__).resolve().parent
root = build.parent
previous = root / "dist" / "reviewed"
output = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else previous
if root / "dist" not in output.parents:
    raise ValueError("Build the installer in a desktop release directory.")
tools = root / ".cache"
compiler_zip = tools / "nsis-3.13.zip"
compiler = tools / "nsis-3.13" / "Bin" / "makensis.exe"
compiler_hash = "ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8"


def digest(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


review = json.loads((output / "package.json").read_text(encoding="utf-8"))
version = review.get("version", "0.1")
version_fields = version.split(".")
if not 2 <= len(version_fields) <= 3 or not all(part.isascii() and part.isdigit() for part in version_fields):
    raise ValueError("Invalid release version.")
version_quad = ".".join(version_fields + ["0"] * (4 - len(version_fields)))
release = output / f"Neral-v{version}-Motion-Windows-x64-NetworkUI.zip"
setup = output / f"Neral-v{version}-NetworkUI-Windows-x64-Setup.exe"
if digest(release) != review["zipSha256"]:
    raise ValueError("The ZIP does not match the reviewed release.")
if digest(compiler_zip) != compiler_hash:
    raise ValueError("The compiler ZIP does not match the published NSIS checksum.")
if not compiler.is_file():
    with ZipFile(compiler_zip) as archive:
        archive.extractall(tools)

payload = output / "unpacked-check" / f"Neral v{version} Desktop"
with ZipFile(release) as archive:
    if not payload.exists():
        archive.extractall(payload.parent)
    archived_files = {item.filename: item for item in archive.infolist() if not item.is_dir()}
    files = sorted(item.relative_to(payload) for item in payload.rglob("*") if item.is_file())
    if {f"{payload.name}/{item.as_posix()}" for item in files} != archived_files.keys():
        raise ValueError("The unpacked file list does not match the reviewed release.")
    for name in archived_files:
        with archive.open(name) as stream:
            if file_digest(stream, "sha256").hexdigest() != digest(payload.parent / name):
                raise ValueError(f"The unpacked release has a modified file: {name}")
    payload_size = sum(item.file_size for item in archived_files.values())

directories = {parent for file in files for parent in file.parents if parent != Path(".")}
lines = [f"!define PAYLOAD_KIB {(payload_size + 1023) // 1024}", "!macro RemoveNeralPayload"]
for file in files:
    lines.append(f'Delete "$INSTDIR\\{str(file).replace("$", "$$")}"')
for directory in sorted(directories, key=lambda item: (-len(item.parts), str(item))):
    lines.append(f'RMDir "$INSTDIR\\{str(directory).replace("$", "$$")}"')
lines.append("!macroend")
lines.append("!macro RemovePreviousFrontendAssets")
earlier_files = {Path(name) for name in json.loads((build/"previous-assets.json").read_text())}
for file in sorted(earlier_files.difference(files)):
    if file.parent != Path('app/web/dist/assets') or file.suffix not in ('.css','.js'):
        raise ValueError('Invalid previous asset')
    lines.append(f'Delete "$INSTDIR\\{str(file).replace("$", "$$")}"')
lines.append("!macroend")
manifest = tools / "payload.nsh"
manifest.write_text("\n".join(lines) + "\n", encoding="utf-8-sig")

subprocess.run([
    str(compiler), "/V2", "/INPUTCHARSET", "UTF8",
    f"/DPAYLOAD_ROOT={payload}", f"/DPAYLOAD_MANIFEST={manifest}",
    f"/DSETUP_PATH={setup}", f"/DNERAL_ICON={root / 'src' / 'Neral.ico'}",
    f"/DAPP_VERSION={version}", f"/DAPP_VERSION_QUAD={version_quad}",
    str(build / "NeralSetup.nsi"),
], check=True)

print(json.dumps({"path": str(setup), "bytes": setup.stat().st_size, "sha256": digest(setup)}))
