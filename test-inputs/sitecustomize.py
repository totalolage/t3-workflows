import inspect
import itertools
import os
import subprocess
import sys

root = os.environ["SUITE_ROOT"]
log = os.environ["SUITE_READS"]
fd = os.open(log, os.O_WRONLY | os.O_APPEND)
seen = set()


def observe(path, listing=False):
    if not isinstance(path, (str, bytes, os.PathLike)):
        return
    path = os.fsdecode(path)
    if path.startswith("<"):
        return
    absolute = os.path.abspath(path)
    if not absolute.startswith(root + "/") and not (listing and absolute == root):
        return
    name = (absolute[len(root) + 1:] or ".") + ("/**" if listing else "")
    record("/" + name)


def record(name):
    if name not in seen:
        data = os.fsencode(name) + b"\0"
        try:
            if os.write(fd, data) != len(data):
                raise OSError("Incomplete suite read trace")
        except OSError:
            os.unlink(log)
            raise
        seen.add(name)


def audit(event, args):
    if event not in ("open", "os.listdir", "os.scandir") or not args:
        return
    frame = sys._getframe().f_back
    if frame and frame.f_code.co_filename.startswith("<frozen importlib") and event != "open":
        return
    if frame and frame.f_code.co_name.startswith("_rmtree"):
        return
    observe("." if args[0] is None else args[0], event != "open")


class Probe:
    def __init__(self, fn):
        self.fn = fn

    def __call__(self, path, *args, **kwargs):
        if kwargs.get("dir_fd") is None:
            observe(path)
        return self.fn(path, *args, **kwargs)


def launch(self, args, *rest, **kwargs):
    argv = args if isinstance(args, (list, tuple)) else [args]
    call = signature.bind(self, args, *rest, **kwargs)
    tool = os.path.basename(os.fsdecode(call.arguments.get("executable") or argv[0]))
    token = None
    direct = tool == "node" or tool.startswith("python")
    if direct:
        if len(argv) == 2 and argv[1] in ("--version", "-v" if tool == "node" else "-V"):
            return original(*call.args, **call.kwargs)
        env = call.arguments.get("env")
        if env is None:
            env = os.environ
        isolated = tool.startswith("python") and any(arg in ("-I", "-E", "-S") for arg in argv)
        if not isolated and env.get("SUITE_READS") == log and (tool == "node" or env.get("PYTHONPATH")):
            token = f"{os.getpid()}:{next(sequence)}"
            record("@launch " + token)
            env = dict(env, SUITE_ID=token)
            if tool == "node":
                env["NODE_OPTIONS"] = (env["NODE_OPTIONS"] + " " if "NODE_OPTIONS" in env else "") + preload
            call.arguments["env"] = env
    else:
        record("@child git" if tool == "git" else "@child native")
    try:
        original(*call.args, **call.kwargs)
    except (OSError, ValueError, TypeError):
        if token:
            record("@failed " + token)
        raise
    if token:
        self._suite_id = token
    elif direct:
        record("@untraced " + tool)


def wait(self, *args, **kwargs):
    status = original_wait(self, *args, **kwargs)
    token = getattr(self, "_suite_id", None)
    if token:
        record(("@signal " if status < 0 else "@done ") + token)
    return status


preload = os.environ["SUITE_IMPORT"]
options = os.environ.get("NODE_OPTIONS", "")
if options == preload:
    del os.environ["NODE_OPTIONS"]
elif options.endswith(" " + preload):
    os.environ["NODE_OPTIONS"] = options.removesuffix(" " + preload)

sequence = itertools.count()
original = subprocess.Popen.__init__
signature = inspect.signature(original)
original_wait = subprocess.Popen.wait
subprocess.Popen.__init__ = launch
subprocess.Popen.wait = wait
sys.addaudithook(audit)
for key in ("stat", "lstat", "access", "readlink"):
    setattr(os, key, Probe(getattr(os, key)))
record(f"@ready {os.environ.pop('SUITE_ID', '-')} {os.getpid()}")
