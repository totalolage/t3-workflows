# Guardian for one validate-at-sha job: the only holder of the machine-wide lock (flock on
# ~/.t3/validate-at-sha/lock). argv: <jobDir> <node> <supervisor.mjs> <supervisor args...>
#
# 1. Waits for one line on stdin. The step writes it only after recording this process's pid, so a step that died
#    first leaves nothing running (EOF -> exit).
# 2. Takes the lock (blocking), then drains the process group the previous holder recorded in `last`, in case that
#    holder's guardian was killed before it could.
# 3. Records this job's dir in `last`, runs the supervisor WITHOUT the lock descriptor (the check never holds it, so a
#    daemon it leaves behind cannot keep the lock), waits for it however it ends, then drains the check's process group
#    (TERM unless already sent, KILL at the recorded time or 30 s later) and only then releases the lock.
import fcntl, json, os, signal, subprocess, sys, time

GRACE = 30.0
job_dir, argv = sys.argv[1], sys.argv[2:]
root = os.path.join(os.path.expanduser("~"), ".t3", "validate-at-sha")


def read_num(path):
    try:
        t = open(path).read().strip()
        return int(t) if t.isdigit() else None
    except OSError:
        return None


def group_alive(pgid):
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def drain(d):
    if not d:
        return
    pgid = read_num(os.path.join(d, "pgid"))
    if not pgid or pgid <= 1 or not group_alive(pgid):
        return
    if not os.path.exists(os.path.join(d, "term-sent")):
        try:
            os.killpg(pgid, signal.SIGTERM)
        except OSError:
            pass
    kill_at = read_num(os.path.join(d, "kill-at"))
    deadline = kill_at / 1000.0 if kill_at else time.time() + GRACE
    while group_alive(pgid):
        if time.time() >= deadline:
            try:
                os.killpg(pgid, signal.SIGKILL)
            except OSError:
                pass
        time.sleep(0.25)


if sys.stdin.readline().strip() != "go":
    sys.exit(0)

os.makedirs(root, exist_ok=True)
fd = os.open(os.path.join(root, "lock"), os.O_CREAT | os.O_RDWR, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)

last_path = os.path.join(root, "last")
try:
    with open(os.path.join(job_dir, "job.json")) as f:
        boot = json.load(f).get("boot")
except (OSError, ValueError):
    boot = None
try:
    with open(last_path) as f:
        previous = json.load(f)
    # A previous boot's pgid may now belong to an unrelated process.
    if boot and previous.get("boot") == boot and previous.get("dir"):
        old = previous["dir"]
        if not os.path.exists(os.path.join(old, "exit.json")):
            drain(old)
except (OSError, ValueError):
    pass
with open(last_path + ".tmp", "w") as f:
    json.dump({"dir": job_dir, "guardian": os.getpid(), "boot": boot}, f)
os.replace(last_path + ".tmp", last_path)

# A stop request (SIGTERM from cancellation) before or during the handoff must not leave a supervisor running on its
# own: the handler is installed before Popen, the child is always reaped, and its group is always drained.
child = None
stopping = False
def forward(signum, _frame):
    global stopping
    stopping = True
    if child is not None:
        try:
            child.kill()
        except OSError:
            pass
signal.signal(signal.SIGTERM, forward)
signal.signal(signal.SIGINT, forward)
if not stopping:
    child = subprocess.Popen(argv, stdin=subprocess.DEVNULL, close_fds=True)
    if stopping:
        child.kill()
    child.wait()
drain(job_dir)
# Nothing of this job runs any more: forget it, so a later holder never signals a reused process group id.
try:
    if json.load(open(last_path)).get("dir") == job_dir:
        os.remove(last_path)
except (OSError, ValueError):
    pass
os.close(fd)
