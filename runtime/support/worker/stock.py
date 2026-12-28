"""Install the unmodified stock server and CLI privately from this host's T3 installation.

macOS reads the signed app bundle. Linux snapshots the installed stock runtime
version from $T3CODE_HOME/runtime/versions."""
from hashlib import sha256
import json
import os
from pathlib import Path
import shlex
import shutil
import stat
import struct
import subprocess
import sys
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


def proof(file):
    if file.is_symlink():
        return ("link", os.readlink(file))
    if file.is_dir():
        return ("dir",)
    return (file.stat().st_mode & 0o111, sha256(file.read_bytes()).hexdigest())


def manifest(d):
    return {f.relative_to(d): proof(f) for f in d.rglob("*")}


def install(root, platform=sys.platform, home=None):
    """`home`: the T3 home with the Linux runtime to copy, when the copy goes to another folder."""
    if platform == "darwin":
        install_macos(root)
    elif platform == "linux":
        install_linux(root, home or root)
    else:
        raise ValueError(f"Unsupported platform {platform}")


def install_macos(root):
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
            if manifest(tmp) != manifest(dest):
                raise ValueError("Installed stock files differ. Inspect the previous installation.")
        else:
            tmp.rename(dest)
    print(f"Verified stock T3 {VERSION} at {dest}")


def trusted(path, st, strict=False):
    """Owned by this user and never writable by others. The executable and its
    version directory must not be group-writable either."""
    # Link permission bits are not used on Linux. Only the owner counts there.
    writable = 0 if stat.S_ISLNK(st.st_mode) else st.st_mode & (0o022 if strict else 0o002)
    if st.st_uid != os.getuid() or writable:
        raise ValueError(f"Untrusted stock runtime path {path}")


def verify_links(root_dir):
    """Ensure every symlink inside root_dir resolves within root_dir, following chained links."""
    base = root_dir.resolve(strict=True)
    for current, dirs, files in os.walk(base, followlinks=False):
        current_path = Path(current)
        for name in dirs + files:
            path = current_path / name
            if not path.is_symlink():
                continue
            link = os.readlink(path)
            if os.path.isabs(link):
                raise ValueError(f"External link in the stock runtime at {path.relative_to(base)}")
            if not path.resolve(strict=False).is_relative_to(base):
                raise ValueError(f"External link in the stock runtime at {path.relative_to(base)}")
            try:
                resolved = path.resolve(strict=True)
            except (OSError, RuntimeError) as error:
                raise ValueError(f"Broken or cyclic link in the stock runtime at {path.relative_to(base)}") from error
            if not resolved.is_relative_to(base):
                raise ValueError(f"External link in the stock runtime at {path.relative_to(base)}")


def snapshot(source, target=None):
    """Return the expected manifest of a private copy and optionally write it.

    Regular files keep only the owner executable bit. Links must be relative
    and resolve inside the version directory. Anything else is rejected."""
    expected = {}
    source_root = source.resolve(strict=True)

    def visit(folder, relative):
        for entry in sorted(os.scandir(folder), key=lambda e: e.name):
            path = Path(entry.path)
            rel = relative / entry.name
            st = path.lstat()
            trusted(path, st)
            if stat.S_ISLNK(st.st_mode):
                link = os.readlink(path)
                inside = os.path.normpath(os.path.join(rel.parent.as_posix(), link))
                if os.path.isabs(link) or inside == ".." or inside.startswith("../"):
                    raise ValueError(f"External link in the stock runtime at {rel}")
                if not path.resolve(strict=False).is_relative_to(source_root):
                    raise ValueError(f"External link in the stock runtime at {rel}")
                try:
                    resolved = path.resolve(strict=True)
                except (OSError, RuntimeError) as error:
                    raise ValueError(f"Broken or cyclic link in the stock runtime at {rel}") from error
                if not resolved.is_relative_to(source_root):
                    raise ValueError(f"External link in the stock runtime at {rel}")
                expected[rel] = ("link", link)
                if target is not None:
                    (target / rel).symlink_to(link)
            elif stat.S_ISDIR(st.st_mode):
                expected[rel] = ("dir",)
                if target is not None:
                    (target / rel).mkdir(mode=0o700)
                visit(path, rel)
            elif stat.S_ISREG(st.st_mode):
                data = path.read_bytes()
                executable = 0o100 if st.st_mode & 0o111 else 0
                expected[rel] = (executable, sha256(data).hexdigest())
                if target is not None:
                    with (target / rel).open("xb") as out:
                        out.write(data)
                    (target / rel).chmod(0o700 if executable else 0o600)
            else:
                raise ValueError(f"Unexpected special file in the stock runtime at {rel}")

    visit(source, Path())
    verify_links(source_root)
    if target is not None:
        verify_links(target)
    return expected


def binary_version(t3):
    """The stock CLI prints its own version without contacting a server."""
    env = {"PATH": "/usr/bin:/bin", "HOME": str(Path.home()), "LANG": "C.UTF-8"}
    with tempfile.TemporaryDirectory() as scratch:
        out = subprocess.run([str(t3), "--version"], check=True, capture_output=True, text=True,
                             timeout=60, cwd=scratch, env={**env, "T3CODE_HOME": scratch}).stdout
    return out.strip()


def stock_source(root):
    source = root / "runtime" / "versions" / VERSION
    st = source.lstat()
    if not stat.S_ISDIR(st.st_mode):
        raise ValueError(f"Install stock T3 {VERSION} first. Missing {source}")
    trusted(source, st, strict=True)
    marker = source / ".install-complete"
    if not stat.S_ISREG(marker.lstat().st_mode) or marker.read_text().strip() != VERSION:
        raise ValueError(f"Incomplete stock T3 {VERSION} installation at {source}")
    t3 = source / "t3"
    st = t3.lstat()
    if not stat.S_ISREG(st.st_mode) or not st.st_mode & 0o100:
        raise ValueError(f"Expected the stock T3 executable at {t3}")
    trusted(t3, st, strict=True)
    with t3.open("rb") as f:
        if f.read(4) != b"\x7fELF":
            raise ValueError(f"Expected a native stock T3 executable at {t3}")
    return source


def install_linux(root, home):
    os.umask(0o077)
    safety = root / "workflow-safety"
    private(safety)
    dest = safety / ("stock-" + VERSION)
    source = stock_source(home)
    if dest.exists() or dest.is_symlink():
        private(dest)
        verify_links(dest)
        if snapshot(source) != manifest(dest):
            raise ValueError("Installed stock files differ. Inspect the previous installation.")
    else:
        with tempfile.TemporaryDirectory(dir=safety) as folder:
            tmp = Path(folder) / "stock"
            tmp.mkdir(mode=0o700)
            expected = snapshot(source, tmp)
            if manifest(tmp) != expected or snapshot(source) != expected:
                raise ValueError("The stock runtime changed while it was copied")
            if binary_version(tmp / "t3") not in (VERSION, "v" + VERSION, "t3 v" + VERSION):
                raise ValueError(f"Use only the tested stock T3 {VERSION} server")
            tmp.rename(dest)
    print(f"Verified stock T3 {VERSION} at {dest}")


if __name__ == "__main__":
    install(Path(os.environ.get("T3CODE_HOME", Path.home() / ".t3")).resolve(strict=True))
