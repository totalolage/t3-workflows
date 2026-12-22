// Exercise the last decision before each conditional request, including a 409 retry.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { install, routeExec } from "./support/mock.mjs";

install();
globalThis.__SC = { now: 1 };
const { resumeChecked } = await import("../lib/ml2-ctl.ts");
const target = { harness: "t3-workflow", sessionId: "test/conversation-watch/channel" };

for (const stage of ["read", "conflict"]) {
  for (const change of ["valid", "lease", "deadline"]) {
    test(`recheck ${change} after the ${stage} before sending a resume`, async t => {
      const row = {
        id: "sub_1", wakeTarget: target, revision: "r1-0000000000000001",
        state: { _tag: "Paused", reason: { _tag: "BacklogCount" } },
        ackedThrough: 1, lastNumber: 1,
      };
      let held = true;
      const guard = { until: Infinity, expired: "deadline", holdsLease: () => Effect.succeed(held) };
      const intervene = () => {
        if (change === "lease") held = false;
        if (change === "deadline") guard.until = 0;
      };
      const posts = [];
      const server = createServer(async (req, res) => {
        const reply = (code, body) => {
          res.writeHead(code, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        };
        if (req.method === "GET") {
          if (stage === "read") intervene();
          return reply(200, { subscriptions: [row] });
        }
        let text = "";
        for await (const chunk of req) text += chunk;
        posts.push(JSON.parse(text));
        if (stage === "conflict" && posts.length === 1) {
          intervene();
          return reply(409, { error: "revision_mismatch", subscription: { ...row, revision: "r1-0000000000000002" } });
        }
        reply(200, { subscription: { ...row, state: { _tag: "Active" } } });
      });
      await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      t.after(() => new Promise(resolve => server.close(resolve)));
      routeExec({ exec(command, args) {
        assert.equal(command, "exangelos");
        assert.deepEqual(args.slice(0, 2), ["settings", "local-api"]);
        return JSON.stringify({ enabled: true, url: "http://127.0.0.1:" + server.address().port,
          token: "r".repeat(40), controlEnabled: true, controlToken: "c".repeat(40) });
      } });
      const result = await resumeChecked(row.id, target, guard).run();
      assert.equal(result, change === "valid" ? "resumed" : change === "lease" ? "lease lost" : "deadline");
      const expected = Number(stage === "conflict") + Number(change === "valid");
      assert.deepEqual(posts, [row.revision, "r1-0000000000000002"].slice(0, expected)
        .map(expectedRevision => ({ expectedRevision, expectedTarget: target })));
    });
  }
}
