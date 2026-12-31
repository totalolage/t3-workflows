import type { StatusReporter } from "./status1.ts";
import { failedRead } from "./worker-v1.ts";
// An explicit policy for a read or a request with an idempotency check. Never
// replay a model call, arbitrary subprocess or unconfirmed external write here.
const transport = /\b(?:EAI_AGAIN|ENETDOWN|ENETUNREACH|ENETRESET|ECONNABORTED|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|EHOSTDOWN|ENOTFOUND|UND_ERR_(?:CONNECT_TIMEOUT|SOCKET|HEADERS_TIMEOUT))\b/i;
const temporary = /\b(?:could not resolve (?:host(?:name)?|proxy)|no such host|temporary failure in name resolution|name or service not known|no route to host|nodename nor servname provided|network (?:is )?(?:down|unreachable|offline|unavailable)|(?:connection|connect|request|TLS handshake|i\/o) (?:was )?(?:reset|refused|timed? out|timeout|closed|aborted)|error connecting to|(?:could not|failed to|unable to) connect to|socket hang up|fetch failed|remote end hung up unexpectedly|no Exangelos daemon is running|daemon (?:is )?(?:not running|unavailable|unreachable)|HTTP(?:\/\d(?:\.\d)?)?\s+(?:408|502|503|504)|service unavailable|bad gateway|gateway timeout)\b/i;
const refusal = /\b(?:401|403|407|429|disabled|cancelled|canceled|denied|forbidden|unauthorized|authentication|permission|usage limit|quota|rate limit|certificate|invalid payload|invalid credentials|missing credentials|lease lost)\b/i;

// A wrapped "fetch failed" may actually be a bad certificate or a refusal.
// Inspect the whole chain before declaring anything recoverable.
function classify(error: unknown): "offline" | "refused" | "unknown" {
  // A read of T3's own records never touches the network, whatever its error says.
  if (failedRead(error)) return "unknown";
  let offline = false;
  for (let depth = 0; error && depth < 8; depth++) {
    const err = error as { message?: unknown; code?: unknown; cause?: unknown };
    const code = String(err.code ?? "");
    const raw = String(err.message ?? error);
    // CLI prefixes can include user-controlled search text or a watch intent.
    // Strip only the echoed command. A diagnostic such as "authentication
    // failed: connection reset" is itself a refusal, even inside a wrapper.
    const msg = raw.replace(/^(?:Error: )?(?:gh|exangelos|git|t3)\b[^\r\n]*? failed: /, "").trim();
    if (refusal.test(msg) || refusal.test(code) || /^(?:EACCES|EPERM|CERT_|ERR_TLS_|UNABLE_TO_VERIFY_|SELF_SIGNED_)/i.test(code))
      return "refused";
    if (transport.test(code) || transport.test(msg) || temporary.test(msg) || /^offline\.?$/i.test(msg))
      offline = true;
    error = err.cause;
  }
  return offline ? "offline" : "unknown";
}

export const disconnected = (error: unknown) => classify(error) === "offline";
// General logs may contain quoted errors, test names and unrelated warnings.
// Require a terminal diagnostic in a format emitted by the network client.
export function validationDisconnected(tail: string): boolean {
  const lines = tail.replace(/\x1b\[[0-9;]*m/g, "").trimEnd().split(/\r?\n/);
  const last = lines.at(-1)?.trim() ?? "";
  // npm appends stack frames, proxy help and a log path after the error.
  // Inspect only its terminal block. A later exit code, test failure or
  // unrelated diagnostic must not turn an earlier download into the verdict.
  const npm = /^npm (?:ERR!|error)(?:\s+|$)/;
  if (npm.test(last)) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      if (!npm.test(line)) break;
      const detail = line.replace(npm, "");
      const code = /^code (\S+)$/i.exec(detail)?.[1];
      if (code) return transport.exec(code)?.[0] === code;
      if (/^(?:command failed|lifecycle|assertionerror|test failed)\b/i.test(detail)) return false;
    }
  }
  if (!disconnected(last)) return false;
  const error = last.replace(/^(?:(?:error|fatal):\s*|npm (?:ERR!|error) (?:code )?)/i, "");
  const cause = error.replace(/^(?:download failed: |(?:ERR_PNPM_\w+\s+)?(?:GET|POST) \S+ (?:failed: )?|(?:network )?request to \S+ failed, reason: )/i, "");
  const code = cause.replace(/^(?:getaddrinfo|connect|read|write|syscall) /i, "").split(/\s+/)[0];
  return transport.exec(code)?.[0] === code ||
    /^(?:unable to access '[^']+': |curl: \(\d+\) )?(?:could not resolve (?:host(?:name)?|proxy)|failed to connect to|network is unreachable)\b/i.test(cause);
}

export const refused = (error: unknown) => classify(error) === "refused";

// Keep the workflow's existing recovery policy for a terminal connector
// message. A network cause may also qualify, never an explicit refusal.
export function recoverableConnector(reason: unknown, existing: RegExp): boolean {
  const state = classify(reason);
  return state === "offline" || (state === "unknown" && existing.test(String(reason)));
}

export const retryDelay = (attempt: number) => 60_000 * Math.min(15, 2 ** (attempt - 1));
const marker = "t3wf/disconnected-v1", busyMarker = "t3wf/busy-v1";
// T3's records can be too busy to be read. That passes sooner than a lost connection, so the read is tried again sooner. After
// about an hour it fails as what it is, so that somebody hears of it.
const busyDelay = (attempt: number) => 15_000 * Math.min(8, 2 ** (attempt - 1));
const BUSY_TRIES = 32;
type Passing = "busy" | "offline";
const passing = (error: unknown, busy: number): Passing | null =>
  failedRead(error) === "busy" ? busy < BUSY_TRIES ? "busy" : null : waitsOut(error) ? "offline" : null;
type Policy = true | {
  until?: string | number | null;
  onDeadline?: (step: string) => any;
  // A read with a nullable result can expire without ending the enclosing
  // watch. Setup and all other steps retain the terminal deadline by default.
  returnNullOnDeadline?: boolean;
};

// Keep the original name, success codec and result for existing journals. Only
// a transport failure or busy records generate another key. A restart during a delay reuses the
// stored failure and the original durable timer, including time spent powered off.
export function reconnectingSteps(host: typeof T3, status?: StatusReporter) {
  function run(optional: boolean, name: string, options: any, body: any) {
    const { reconnect, ...opts } = options;
    const call = optional ? host.step.try : host.step;
    if (!reconnect) return call(name, opts, body);
    const policy: Policy = reconnect;
    const cutoff = policy === true ? null : policy.until;
    const end = typeof cutoff === "string" ? Date.parse(cutoff) : cutoff;
    // A monitor may need to drain its durable channel or record a gap before
    // cleanup. Invoke that path outside the failed effect, never as a retry.
    const expire = () => Effect.gen(function* () {
      if (policy !== true && policy.onDeadline) yield* policy.onDeadline(name);
      if (!optional && policy !== true && policy.returnNullOnDeadline) return null;
      return yield* host.stop("Watch deadline passed while waiting for the connection.");
    });
    return Effect.gen(function* () {
      if (end != null && !Number.isFinite(end)) return yield* host.stop("Invalid watch deadline.");
      const remaining = (key: string) => host.step(key, {returns: Schema.Number}, Effect.sync(() => end! - Date.now()));
      for (let n = 0, busy = 0, offline = 0; ; n++) {
        let why: Passing | null;
        const key = n ? "reconnect/" + n + "/" + name : name;
        if (n && end != null && !((yield* remaining(key + "/left")) > 0))
          return yield* expire();
        if (optional) {
          const attempt = yield* host.step.try(key, opts, body);
          why = attempt.outcome === "done" ? null : passing(attempt.reason, busy);
          if (!why) {
            if (n && status) yield* status.restore();
            return attempt;
          }
        } else {
          const returns = Schema.Union([Schema.Struct({ _tag: Schema.Literals([marker, busyMarker]) }), opts.returns]);
          const result = yield* host.step(key, { ...opts, returns }, Effect.catch(body, (e: unknown) => {
            const kind = passing(e, busy);
            return kind ? Effect.succeed({ _tag: kind === "busy" ? busyMarker : marker }) : Effect.fail(e);
          }));
          why = result?._tag === marker ? "offline" : result?._tag === busyMarker ? "busy" : null;
          if (!why) {
            if (n && status) yield* status.restore();
            return result;
          }
        }
        let delay = why === "busy" ? busyDelay(++busy) : retryDelay(++offline);
        if (end != null) {
          delay = Math.min(delay, yield* remaining(key + "/remaining"));
          if (!(delay > 0)) return yield* expire();
        }
        if (status) yield* status.hold(why === "busy" ? "Waiting until T3's records can be read" : "Waiting for the connection to recover", { waitsFor: "machine" });
        yield* host.sleep("offline/" + (n + 1) + "/" + name, Duration.millis(delay));
      }
    });
  }
  return Object.assign(
    (name: string, options: any, body: any) => run(false, name, options, body),
    { try: (name: string, options: any, body: any) => run(true, name, options, body) },
  );
}

// GitHub's limit on requests lifts by itself, within the hour. It refuses the account for that long, not the request.
// Only a line of gh that says just that counts. A refusal can quote the same words, for example from a branch name.
const limited = /^(?:Error: )?(?:failed to [\w ]+: )?(?:gh: |GraphQL: |HTTP 403: )?(?:API rate limit (?:already )?exceeded|You have exceeded a secondary rate limit)\b/im;
// A lost connection or that limit: what a step waits out.
export function waitsOut(error: unknown): boolean {
  let e = error as any;
  for (let depth = 0; e && depth < 8; depth++, e = e.cause) {
    const raw = String(e.message ?? e);
    // A request over several lines may quote the limit. What GitHub answered follows the last "failed: ".
    if (limited.test(raw.replace(/^(?:Error: )?(?:gh|exangelos|git|t3)\b[^]* failed: /, ""))) return true;
    if (refused({ message: raw, code: e.code })) return false;
  }
  return disconnected(error);
}

// onEnd runs inside a single stock T3 step. Nesting workflow sleeps inside
// that step is forbidden. Retry only repeatable, ownership-checked cleanup.
// A restart re-enters onEnd and reads the current state from scratch.
export const cleanupWhenOnline = (
  run: () => any,
  wait = (ms: number) => Effect.sleep(Duration.millis(ms)),
) => Effect.gen(function* () {
  for (let busy = 0, offline = 0; ;) {
    const why: Passing | null = yield* Effect.catch(Effect.map(run(), () => null), (error: unknown) => {
      const kind = passing(error, busy);
      return kind ? Effect.succeed(kind) : Effect.fail(error);
    });
    if (!why) return;
    yield* wait(why === "busy" ? busyDelay(++busy) : retryDelay(++offline));
  }
});
