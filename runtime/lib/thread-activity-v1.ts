// What T3 records about whether a thread and its subagents are at work. This only says what is there. Which of it counts is each
// caller's own decision: work that can still change a worktree is more than work that can still change an answer.
import { rowsLater } from "./worker-v1.ts";

// The states after which a turn, an attempt or a subagent does nothing more, as an SQL list.
export const OVER = "('completed','failed','cancelled','interrupted','rolled_back','superseded')";
const P = "orchestration_v2_projection_";
// Conditions on a row, given its alias.
export const turnOpen = (r: string) => `(${r}.completed_at IS NULL OR ${r}.status NOT IN ${OVER})`;
export const attemptOpen = (a: string) => `${a}.status NOT IN ${OVER}`;
// Something that T3 still has to do for the thread, such as to start a turn.
export const effectOpen = (e: string) => `${e}.status NOT IN ('succeeded','failed','cancelled')`;
export const helperOpen = (s: string) => `${s}.status NOT IN ${OVER}`;
// T3 hands the result of a subagent that it runs itself to the thread that started it, in another turn of that thread.
export const resultWaits = (s: string) => `(${s}.origin='app_owned' AND coalesce(${s}.completion_delivery_state,'') NOT IN ('acknowledged','delivered','disposed'))`;

/** A subagent. `open`: it is at work. `waits`: its result was not handed on yet. `at`: when it started, or its last change when
 *  T3 has no start. */
export type Helper = { title: string; at: number; open: boolean; waits: boolean };
/** One thread. `gone`: it is deleted or T3 has no record of it, so the rest proves nothing. `turns`, `attempts`: how many are not
 *  over. `effects`: the types of those that are not over. `helpers`: every subagent that this thread itself started. */
export type Activity = { thread: string; gone: boolean; turns: number; attempts: number; effects: string[]; helpers: Helper[] };

const query = (thread: string) => `WITH RECURSIVE
  under(id) AS (VALUES ('${thread.replaceAll("'", "''")}') UNION SELECT s.child_thread_id FROM under u CROSS JOIN ${P}subagents s ON s.thread_id=u.id WHERE s.child_thread_id IS NOT NULL)
SELECT u.id AS thread, NOT EXISTS (SELECT 1 FROM ${P}threads t WHERE t.thread_id=u.id AND t.deleted_at IS NULL) AS gone,
  (SELECT count(*) FROM ${P}runs r WHERE r.thread_id=u.id AND ${turnOpen("r")}) AS turns,
  (SELECT count(*) FROM ${P}run_attempts a WHERE a.thread_id=u.id AND ${attemptOpen("a")}) AS attempts,
  (SELECT json_group_array(e.effect_type) FROM orchestration_v2_effect_outbox e WHERE e.thread_id=u.id AND ${effectOpen("e")}) AS effects,
  (SELECT json_group_array(json_object('title', coalesce(json_extract(s.payload_json,'$.title'),''), 'at', coalesce(s.started_at,s.updated_at),
    'open', ${helperOpen("s")}, 'waits', ${resultWaits("s")})) FROM ${P}subagents s WHERE s.thread_id=u.id) AS helpers
FROM under u;`;

/** The thread and its subagents' threads at any depth, the thread itself first. Fails with a RecordsError. */
export const activity = (root: string, thread: string): any => Effect.map(rowsLater(root, query(thread)), (found: any[]): Activity[] =>
  found.map((x) => ({ thread: x.thread, gone: !!x.gone, turns: x.turns, attempts: x.attempts, effects: JSON.parse(x.effects),
    helpers: JSON.parse(x.helpers).map((h: any) => ({ title: h.title, at: Date.parse(h.at), open: !!h.open, waits: !!h.waits })) }))
    .sort((a, b) => Number(b.thread === thread) - Number(a.thread === thread)));
