"""Offline Neral policy. No task text in argv, error messages or disk logs."""
import asyncio
import json
import re
import sys
import unicodedata


def offline(event, args):
    if event in {"socket.connect", "socket.bind", "socket.getaddrinfo", "subprocess.Popen", "os.system"}:
        raise PermissionError("offline")


from freefall.commands import parse_line
from freefall.safety.gate import SafetyGate


async def check(text):
    if not isinstance(text, str) or not text.strip() or len(text) > 500:
        return False
    if any(unicodedata.category(c) in {"Cc", "Cf", "Cs", "Zl", "Zp"} for c in text):
        return False
    if re.search(r"密码|口令|验证码|密钥|私钥|银行卡|身份证|令牌|password|secret|token|api[ _-]?key|bearer\s|sk-[A-Za-z0-9_-]{12,}|(?:\d[ -]?){13,}", text, re.I):
        return False
    cmd = parse_line("type " + json.dumps(text, ensure_ascii=False))
    if cmd.verb != "type" or cmd.args != {"text": text}:
        return False
    gate = SafetyGate(platform="windows", live=False)
    verdict = await gate.check(cmd)
    # A preview is never permission to write. The host must still obtain
    # native confirmation and verify the target, even for an allow verdict.
    previewable = verdict.action == "allow" or (
        verdict.action == "confirm" and verdict.reason == "the focused element is unknown"
    )
    return previewable and verdict.backend == "local" and verdict.risk == 0


if __name__ == "__main__":
    allowed = False
    try:
        # Windows asyncio creates a loopback wakeup pair before any user data.
        with asyncio.Runner() as runner:
            sys.addaudithook(offline)
            request = json.loads(sys.stdin.buffer.read(8193).decode("utf-8"))
            allowed = set(request) == {"text"} and runner.run(check(request["text"]))
    except Exception:
        pass
    print(json.dumps({"ok": allowed}))
