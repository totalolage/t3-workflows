"""Install the unmodified stock server and CLI privately from this Mac's T3 app."""
from hashlib import sha256
import json
import os
from pathlib import Path
import shlex
import shutil
import stat
import struct
import subprocess
import tempfile


VERSION = "0.1.16"
ARCHIVE = Path("/Applications/T3 Code (Beta).app/Contents/Resources/app.asar")


def private(directory):
    directory.mkdir(mode=0o700, exist_ok=True)
    st = directory.lstat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise ValueError(f"Expected an owner-only directory at {directory}")


def unpack(archive, target):
    """Read the Electron archive's file table and verify the installed bytes."""
    with archive.open("rb") as source:
        _, total, _, size = struct.unpack("<4I", source.read(16))
        tree = json.loads(source.read(size))

        def content(row, relative):
            if row.get("unpacked"):
                # The native modules in app.asar.unpacked are signed after
                # packaging. Their signed bytes are covered by the app seal.
                file = Path(str(archive) + ".unpacked") / relative
                if not file.resolve(strict=True).is_relative_to(archive.parent.resolve()):
                    raise ValueError(f"External module link at {relative}")
                return file.read_bytes()
            else:
                source.seek(8 + total + int(row["offset"]))
                data = source.read(int(row["size"]))
            check = row.get("integrity", {})
            if len(data) != row["size"] or check.get("algorithm") != "SHA256" or sha256(data).hexdigest() != check.get("hash"):
                raise ValueError(f"Incomplete or changed application file {relative}")
            return data

        meta = json.loads(content(tree["files"]["package.json"], "package.json"))
        if (meta["name"], meta["version"]) != ("t3code", VERSION):
            raise ValueError(f"Use only the tested stock T3 {VERSION} server and desktop together")

        def visit(nodes, path):
            for name, row in nodes.items():
                if "/" in name or name in ("", ".", ".."):
                    raise ValueError("Invalid archive entry")
                relative = path / name
                if relative.parts[0] == "apps" and len(relative.parts) > 1 and relative.parts[1] != "server":
                    continue
                dest = target / relative
                if "files" in row:
                    dest.mkdir()
                    visit(row["files"], relative)
                elif "link" in row:
                    link = Path(row["link"])
                    if link.is_absolute() or ".." in link.parts:
                        raise ValueError("Invalid archive link")
                    dest.symlink_to(os.path.relpath(target / link, dest.parent))
                else:
                    dest.write_bytes(content(row, relative))
                    if row.get("executable"):
                        dest.chmod(0o700)

        visit(tree["files"], Path())


def install(root):
    os.umask(0o077)
    safety = root / "workflow-safety"
    private(safety)
    dest = safety / ("stock-" + VERSION)
    node = Path(shutil.which("node") or "missing").resolve(strict=True)
    if subprocess.check_output([node, "-p", "process.versions.node.split('.')[0]"], text=True).strip() != "24":
        raise ValueError("Use Node 24 for the stock T3 tools")
    subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", "-R",
                    '=anchor apple generic and identifier "com.t3tools.t3code" and certificate leaf[subject.OU] = "ARK85ZXQ4Z"',
                    ARCHIVE.parents[2]], check=True)
    with tempfile.TemporaryDirectory(dir=safety) as folder:
        tmp = Path(folder)
        unpack(ARCHIVE, tmp)
        cli = "apps/server/dist/bin.mjs"
        text = f'#!/bin/sh\nexec {shlex.quote(str(node))} {shlex.quote(str(dest / cli))} "$@"\n'
        (tmp / "t3").write_text(text)
        (tmp / "t3").chmod(0o700)
        if dest.exists() or dest.is_symlink():
            private(dest)
            def manifest(d):
                def proof(file):
                    if file.is_symlink():
                        return ("link", os.readlink(file))
                    if file.is_dir():
                        return ("dir",)
                    return (file.stat().st_mode & 0o111, sha256(file.read_bytes()).hexdigest())
                return {f.relative_to(d): proof(f) for f in d.rglob("*")}
            if manifest(tmp) != manifest(dest):
                raise ValueError("Installed stock files differ. Inspect the previous installation.")
        else:
            tmp.rename(dest)
    print(f"Verified stock T3 {VERSION} at {dest}")


if __name__ == "__main__":
    install(Path(os.environ.get("T3CODE_HOME", Path.home() / ".t3")).resolve(strict=True))
