import assert from "node:assert/strict";
import test from "node:test";
import { loadHarness } from "./session-orchestrator.harness.mjs";

const input = (sessionId) => ({ id: "collaborators", sessionId, locale: "en" });

test("spawn, read the creator/worker group, then open that durable session", async (t) => {
  const h = await loadHarness(t);
  assert.deepEqual(await h.main.onContextCardItems(input("parent")), []);
  for (const name of ["one", "two", "three", "four"]) {
    await h.execute({ action: "spawn", title: name, task: "test" });
  }
  assert.deepEqual(h.refreshes, Array.from({ length: 4 }, () => ({ id: "collaborators", sessionId: "parent" })));
  const items = await h.main.onContextCardItems(input("parent"));
  assert.deepEqual(items.map((row) => row.title), ["one", "two", "three", "four"]);
  const [worker] = items;
  assert.equal(worker.onSelect, "openSession");
  const creator = await h.main.onContextCardItems({ ...input(worker.id), locale: "zh-CN" });
  assert.deepEqual(creator.map(({ id, detail }) => [id, detail]), [["parent", "创建者"]]);
  assert.deepEqual(await h.main.onContextCardItems(input("other")), []);
  await h.main.onContextCardAction({ ...input("parent"), itemId: worker.id, action: worker.onSelect });
  assert.deepEqual(h.calls.at(-1), { operation: "session/open", args: [worker.id] });
  h.sessions.delete(worker.id);
  const opens = () => h.calls.filter((c) => c.operation === "session/open").length;
  for (const [itemId, action] of [[worker.id,"openSession"],["other","openSession"],[items[1].id,"cancel"]]) {
    await assert.rejects(h.main.onContextCardAction({ ...input("parent"), itemId, action }), { code: "NOT_FOUND" });
  }
  assert.equal(opens(), 1);
});

test("a failed refresh leaves the successfully created worker reachable", async (t) => {
  const h = await loadHarness(t);
  h.beforeRefresh = async () => { throw Object.assign(new Error("not supported"), { code: "UNSUPPORTED" }); };
  const result = await h.execute({ action: "spawn", title: "worker", task: "test" });
  assert.equal(result.accepted, true);
  assert.equal((await h.main.onContextCardItems(input("parent")))[0].id, result.sessionId);
});

test("overlong, multiline and empty labels fit the Host's UTF-8 budget", async (t) => {
  const h = await loadHarness(t);
  for (const [id, title] of [["unicode", "🚀\t".repeat(210)], ["empty", "\n"]]) {
    h.sessions.set(id, { sessionId: id, title, status: "completed", createdBySession: { sessionId: "parent" } });
  }
  const [unicode, empty] = await h.main.onContextCardItems(input("parent"));
  assert.ok(Buffer.byteLength(unicode.title) <= 256);
  assert.doesNotMatch(unicode.title, /[\x00-\x1f\x7f\uFFFD]/u);
  assert.equal(empty.title, "empty");
});
