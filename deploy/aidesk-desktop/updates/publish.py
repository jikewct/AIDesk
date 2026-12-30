"""在 ECS 上通过 SSH 执行。先校验并保存不可变安装包，最后逐个原子切换清单。"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sys


def version_number(version):
    if not re.fullmatch(r"\d{1,5}\.\d{1,5}\.\d{1,5}", version):
        raise ValueError("版本号无效")
    return tuple(map(int, version.split(".")))


def digest(path):
    with path.open("rb") as stream:
        sha = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(chunk)
        return sha.hexdigest()


def publish(root, incoming, phase):
    plan = json.loads((incoming / "plan.json").read_text())
    version = plan["version"]
    number = version_number(version)
    assets = root / "download" / ("v" + version)
    latest = root / "latest" / "download"
    assets.mkdir(parents=True, exist_ok=True)
    latest.mkdir(parents=True, exist_ok=True)
    changes = []
    for item in plan["items"]:
        target = item["target"]
        if target not in ("win-x64", "mac-arm64", "mac-x64"):
            raise ValueError("未知平台")
        filename = (f"AIDesk-Setup-{version}-x64.exe" if target == "win-x64"
                    else f"AIDesk-{version}-{target}.dmg")
        manifest = incoming / f"latest-{target}.json"
        current = latest / manifest.name
        asset = assets / filename
        if digest(manifest) != item["manifestHash"]:
            raise ValueError(f"清单传输校验失败 {target}")
        data = json.loads(json.loads(manifest.read_text())["payload"])
        if data["file"] != filename or data["version"] != version:
            raise ValueError("清单与发布计划不一致")
        if current.exists():
            old = json.loads(json.loads(current.read_text())["payload"])
            previous = version_number(old["version"])
            if previous > number or (previous == number and digest(current) != item["manifestHash"]):
                raise ValueError(f"禁止降级或改写同版本清单 {target}")
        source = asset if asset.exists() or phase == "activate" else incoming / filename
        if source.stat().st_size != data["size"] or digest(source) != data["sha256"]:
            raise ValueError(f"安装包摘要不符 {filename}")
        changes.append((asset, manifest, current))

    for asset, manifest, current in changes:
        if phase == "stage" and not asset.exists():
            upload = incoming / asset.name
            upload.chmod(0o644)
            os.link(upload, asset)
        elif phase == "activate":
            manifest.chmod(0o644)
            manifest.replace(current)


if __name__ == "__main__":
    phase, directory = sys.argv[1:]
    if phase not in ("stage", "activate"):
        raise ValueError("未知发布步骤")
    with Path(".publish.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        publish(Path("releases"), Path(directory), phase)
