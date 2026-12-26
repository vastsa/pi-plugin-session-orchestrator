import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clone, deferred, delay, loadHarness, model, pluginRoot, prefix } from "./session-orchestrator.harness.mjs";

const manifest = JSON.parse(readFileSync(join(pluginRoot, "manifest.json"), "utf8"));
const rejectsCode = (code) => (error) => error.code === code;

test("manifest and registration share the bounded reviewed tool schema", async (t) => {
  const h = await loadHarness(t);
  assert.equal(manifest.version, "0.9.1");
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.id, "pi.session-orchestrator");
  assert.deepEqual(manifest.permissions,
    ["agent.tool.register", "agent.prompt.inject", "desktop.control", "models.list", "ui.contextCards"]);
  assert.equal(manifest.contributes.sessionCollaborationSidebar, true);
  assert.equal(manifest.contributes.contextCards[0].id, "collaborators");
  const descriptor = manifest.contributes.agentTools[0];
  assert.deepEqual(h.registered.tool.schema, descriptor.schema);
  assert.equal(h.registered.tool.description, descriptor.description);
  assert.equal(descriptor.risk, "high");
  assert.deepEqual(descriptor.schema.properties.action.enum,
    ["spawn", "send", "supervise", "status", "wait", "result", "accept", "cancel", "list", "models"]);
  for (const locale of ["en", "zh-CN"]) {
    assert.ok(manifest.i18n[locale].description);
    assert.ok(manifest.i18n[locale].safetyNotes);
  }
  assert.equal(descriptor.schema.properties.timeoutMs.maximum, 45_000);
  assert.match(descriptor.schema.properties.notifyOnCompletion.description, /Default true/);
  assert.equal(descriptor.schema.properties.note.maxLength, 4_096);
  assert.equal(descriptor.schema.additionalProperties, false);
  assert.equal(manifest.engines.piDesktop, ">=0.24.0");

  // The two team skills and the concurrency ceiling are the plugin's own surface.
  assert.deepEqual(manifest.contributes.skills,
    ["skills/requirements-brief.md", "skills/development-team.md", "skills/review-panel.md"]);
  assert.deepEqual(manifest.contributes.settings.map((entry) => [entry.key, entry.type, entry.default]),
    [["maxConcurrentSessions", "number", 8]]);

  assert.equal("ui" in manifest, false);
  assert.equal("commands" in manifest.contributes, false);
  assert.equal(h.registered.command, null);
});


test("parallel spawn uses atomic host deliveries, model eligibility and original Session IDs", async (t) => {
  const h = await loadHarness(t);
  let active = 0;
  let maximum = 0;
  h.beforeInvoke = async ({ operation }) => {
    if (operation !== prefix + "spawn") return;
    maximum = Math.max(maximum, ++active);
    await delay(10);
    active -= 1;
  };
  const spawned = await Promise.all(["Frontend", "Electron", "Rust"].map((title) =>
    h.execute({ action: "spawn", task: `Review ${title}`, title })));
  assert.ok(maximum >= 2);
  assert.equal(new Set(spawned.map((entry) => entry.sessionId)).size, 3);
  for (const entry of spawned) {
    assert.equal(entry.status, "queued");
    assert.ok(entry.messageId);
    assert.equal(entry.requestedModel, "allowed/claude-sonnet-4-6");
    assert.equal(entry.modelSelection, "delegation");
    assert.equal("workerId" in entry, false);
    assert.equal(h.messages.get(entry.messageId).sourceSessionId, "parent");
  }
  const creates = h.calls.filter((call) => call.operation === prefix + "spawn");
  assert.equal(creates.length, 3);
  assert.ok(creates.every((call) => call.args[0].modelKey === "allowed/claude-sonnet-4-6"));
  assert.ok(creates.every((call) => !('confirm' in call) && !('sourceSessionId' in call.args[0])));
  assert.equal(h.calls.some((call) => ["session/create", "session/get", "agent/prompt"].includes(call.operation)), false);
  assert.equal(h.settings.sessions.length, 3);
  assert.equal(h.settings.sessions.some((entry) => "status" in entry || "report" in entry), false);
  const callCount = h.calls.length;
  await delay(30);
  assert.equal(h.calls.length, callCount, "pull mode never polls in the background");
});

test("any existing session supports bidirectional messages without reselecting models", async (t) => {
  const h = await loadHarness(t);
  const first = await h.execute({ action: "send", sessionId: "existing", message: "Research", kind: "task", idempotencyKey: "retry-one" });
  const reply = await h.execute({ action: "send", sessionId: "parent", message: "Progress", notifyOnCompletion: false }, { sessionId: "existing" });
  assert.equal(h.messages.get(first.messageId).sourceSessionId, "parent");
  assert.equal(h.messages.get(reply.messageId).sourceSessionId, "existing");
  assert.equal(h.messages.get(reply.messageId).notifyOnCompletion, false);
  assert.equal(h.sessions.get("existing").modelKey, "existing/unchanged");
  assert.equal(h.modelReads, 0);
  assert.equal(h.calls.at(-1).args[0].notifyOnCompletion, false);
  await assert.rejects(h.execute({ action: "send", sessionId: "existing", message: "Change it", model: "default/general" }), rejectsCode("INVALID_ARGUMENT"));
  // #978: some models materialize every schema key with empty values; an
  // empty model string is "not provided", not a model reselection.
  const emptied = await h.execute({ action: "send", sessionId: "existing", message: "Materialized schema", model: "" });
  assert.equal(emptied.sessionId, "existing");
  assert.equal(h.sessions.get("existing").modelKey, "existing/unchanged");
  await assert.rejects(h.execute({ action: "send", sessionId: "existing", message: "Forged completion", kind: "completion" }), rejectsCode("INVALID_ARGUMENT"));
  assert.equal(h.calls.filter((entry) => entry.operation === prefix + "spawn").length, 0);
});

test("list discovers independent top-level sessions without turning plugin history into authority", async (t) => {
  const h = await loadHarness(t);
  const listed = await h.execute({ action: "list" });
  assert.ok(listed.sessions.some((entry) => entry.sessionId === "other"));
  assert.ok(listed.sessions.some((entry) => entry.sessionId === "peer"));
  assert.equal(listed.sessions.find((entry) => entry.sessionId === "other").createdBySession, undefined);

  const spawned = await h.execute({ action: "spawn", task: "Create a linked session", title: "Linked" });
  const refreshed = await h.execute({ action: "list" });
  const linked = refreshed.sessions.find((entry) => entry.sessionId === spawned.sessionId);
  assert.deepEqual(linked.createdBySession, { sessionId: "parent", title: "parent" });
  assert.equal(refreshed.workers[0].sessionId, spawned.sessionId);
});

test("model catalog changes are observed before each new spawn", async (t) => {
  const h = await loadHarness(t);
  const catalog = await h.execute({ action: "models" });
  assert.equal(catalog.defaultModel, "default/general");
  assert.equal(catalog.automaticCandidates[0].alias, "Review");
  const first = await h.execute({ action: "spawn", task: "Inspect", model: "Review" });
  h.models = [model("new/default", { isDefault: true })];
  const second = await h.execute({ action: "spawn", task: "Inspect again" });
  assert.equal(first.requestedModel, "allowed/claude-sonnet-4-6");
  assert.equal(second.requestedModel, "new/default");
  assert.equal(second.modelSelection, "default");
  const before = h.calls.length;
  await assert.rejects(h.execute({ action: "spawn", task: "Impossible", model: "missing" }), rejectsCode("MODEL_NOT_FOUND"));
  assert.equal(h.calls.length, before);
});

test("the host creation limit remains authoritative while workers can reply", async (t) => {
  const h = await loadHarness(t);
  const spawned = await h.execute({ action: "spawn", task: "Independent research" });
  await assert.rejects(h.execute({ action: "spawn", task: "Nested expansion" }, { sessionId: spawned.sessionId }), rejectsCode("LIMIT_EXCEEDED"));
  const reply = await h.execute({ action: "send", sessionId: "parent", message: "My findings" }, { sessionId: spawned.sessionId });
  assert.equal(reply.sessionId, "parent");
});

test("status and result use host outcomes and never accept intermediate failure output", async (t) => {
  const h = await loadHarness(t);
  const receipt = await h.execute({ action: "send", sessionId: "existing", message: "Investigate" });
  h.complete(receipt.messageId, "An intermediate assistant progress paragraph", "failed");
  const status = await h.execute({ action: "status", sessionIds: ["existing"] });
  assert.equal(status.workers[0].status, "failed");
  assert.equal(status.workers[0].currentTask.senderSession.sessionId, "parent");
  const result = await h.execute({ action: "result", sessionId: "existing" });
  assert.equal(result.message.status, "failed");
  assert.equal(result.worker.report, undefined);
  assert.match(result.worker.error, /terminal failure/);
  await assert.rejects(h.execute({ action: "accept", sessionId: "existing" }), rejectsCode("WORKER_NOT_READY"));
  assert.deepEqual(h.settings.acceptances, []);
});

test("specific message and turn selectors keep completed results separate from new work", async (t) => {
  const h = await loadHarness(t);
  const first = await h.execute({ action: "send", sessionId: "existing", message: "First task" });
  h.complete(first.messageId, "Verified first result");
  const accepted = await h.execute({ action: "accept", sessionId: "existing", messageId: first.messageId, note: "Checked evidence" });
  assert.equal(accepted.acceptances[0].messageId, first.messageId);
  const second = await h.execute({ action: "send", sessionId: "existing", message: "Follow-up in the same context" });
  assert.notEqual(second.messageId, first.messageId);
  const firstResult = await h.execute({ action: "result", sessionId: "existing", turnId: first.turnId });
  assert.equal(firstResult.worker.report, "Verified first result");
  const latest = await h.execute({ action: "result", sessionId: "existing" });
  assert.equal(latest.message.id, second.messageId);
  assert.equal(latest.ready, false);
  assert.equal(latest.worker.report, undefined);
  const status = await h.execute({ action: "status", sessionId: "existing" });
  assert.equal(status.workers[0].acceptanceStatus, "pending");
  assert.equal(h.settings.acceptances[0].messageId, first.messageId);
  assert.equal(h.sessions.size, 4, "follow-up must not create another session");
});

test("a concurrent follow-up cannot redirect acceptance to the new delivery", async (t) => {
  const h = await loadHarness(t);
  const first = await h.execute({ action: "send", sessionId: "existing", message: "First" });
  h.complete(first.messageId, "Final first result");
  const observed = deferred();
  const release = deferred();
  h.beforeInvoke = async ({ operation }) => {
    if (operation === prefix + "result") {
      const message = clone(h.messages.get(first.messageId));
      observed.resolve();
      await release.promise;
      return { ready: true, message };
    }
  };
  const accepting = h.execute({ action: "accept", sessionId: "existing" });
  await observed.promise;
  const second = await h.execute({ action: "send", sessionId: "existing", message: "Second" });
  release.resolve();
  const accepted = await accepting;
  assert.equal(accepted.acceptances[0].messageId, first.messageId);
  assert.equal(h.settings.acceptances.some((entry) => entry.messageId === second.messageId), false);
});

test("cancel addresses the original Session ID without a relationship guard", async (t) => {
  const h = await loadHarness(t);
  const receipt = await h.execute({ action: "send", sessionId: "existing", message: "Long task" });
  const cancelled = await h.execute({ action: "cancel", sessionId: "existing" });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.sessionRetained, true);
  assert.equal(h.messages.get(receipt.messageId).status, "cancelled");
  assert.equal(h.calls.filter((entry) => entry.operation === prefix + "cancel").length, 1);
  assert.ok(h.sessions.has("existing"));
  assert.equal(h.calls.some((entry) => entry.operation.includes("delete")), false);
});


test("new deliveries report back on their own unless the caller opts out", async (t) => {
  const h = await loadHarness(t);
  // Push is the default: a worker's completion message arrives without the
  // parent polling, so a dispatch plan never needs a wait step.
  const pushedSpawn = await h.execute({ action: "spawn", task: "Report back when done" });
  assert.equal(h.messages.get(pushedSpawn.messageId).notifyOnCompletion, true);
  assert.equal(h.calls.find((call) => call.operation === prefix + "spawn").args[0].notifyOnCompletion, true);
  const pushedSend = await h.execute({ action: "send", sessionId: "existing", message: "Push mode" });
  assert.equal(h.messages.get(pushedSend.messageId).notifyOnCompletion, true);
  const pushedBatch = await h.execute({ action: "supervise", sessionIds: ["existing", "peer"], message: "Push batch" });
  assert.ok(pushedBatch.workers.every((entry) => h.messages.get(entry.messageId).notifyOnCompletion === true));
  // Pull stays available for a delivery the caller will read itself.
  const pulledSpawn = await h.execute({ action: "spawn", task: "Pull the result myself", notifyOnCompletion: false });
  assert.equal(h.messages.get(pulledSpawn.messageId).notifyOnCompletion, false);
  const pulledSend = await h.execute({ action: "send", sessionId: "existing", message: "Pull mode", notifyOnCompletion: false });
  assert.equal(h.messages.get(pulledSend.messageId).notifyOnCompletion, false);
  const pulledBatch = await h.execute({
    action: "supervise", sessionIds: ["existing", "peer"], message: "Pull batch", notifyOnCompletion: false,
  });
  assert.ok(pulledBatch.workers.every((entry) => h.messages.get(entry.messageId).notifyOnCompletion === false));
});


test("exact wait keeps polling when a terminal-looking result is not ready", async (t) => {
  const h = await loadHarness(t);
  const receipt = await h.execute({ action: "send", sessionId: "existing", message: "Wait for settled data" });
  h.complete(receipt.messageId, "Not yet committed");
  h.beforeInvoke = ({ operation, args }) => operation === prefix + "result"
    ? { ready: false, message: clone(h.messages.get(args[0].messageId)) } : undefined;
  const waited = await h.execute({ action: "wait", sessionId: "existing", messageId: receipt.messageId, timeoutMs: 20 });
  assert.equal(waited.timedOut, true);
});

test("session wait does not report success until each delivery result is ready", async (t) => {
  const h = await loadHarness(t);
  const receipt = await h.execute({ action: "send", sessionId: "existing", message: "Wait for committed data" });
  h.complete(receipt.messageId, "Not yet committed");
  h.beforeInvoke = ({ operation, args }) => operation === prefix + "result"
    ? { ready: false, message: clone(h.messages.get(receipt.messageId)) } : undefined;
  const waited = await h.execute({ action: "wait", sessionId: "existing", timeoutMs: 20 });
  assert.equal(waited.timedOut, true);
});

test("explicit wait retries a slow host read until the overall deadline", async (t) => {
  const h = await loadHarness(t);
  const blocked = deferred();
  const entered = deferred();
  h.beforeInvoke = ({ operation }) => {
    if (operation === prefix + "result") { entered.resolve(); return blocked.promise; }
  };
  const waiting = h.execute({ action: "wait", sessionId: "existing", messageId: "delivery", timeoutMs: 6_000 });
  await entered.promise;
  const result = await waiting;
  assert.equal(result.timedOut, true);
  blocked.resolve(undefined);
});



test("wait propagates a host TIMEOUT instead of misreporting a local wait timeout", async (t) => {
  const h = await loadHarness(t);
  h.beforeInvoke = ({ operation }) => {
    if (operation === prefix + "result") throw Object.assign(new Error("host read timed out"), { code: "TIMEOUT" });
  };
  await assert.rejects(
    h.execute({ action: "wait", sessionId: "existing", messageId: "delivery", timeoutMs: 1_000 }),
    (error) => error.code === "TIMEOUT" && error.message === "host read timed out",
  );
});

test("wait observes its whole deadline even when a host status read never settles", async (t) => {
  const h = await loadHarness(t);
  const blocked = deferred();
  h.beforeInvoke = ({ operation }) => operation === prefix + "status" ? blocked.promise : undefined;
  const began = performance.now();
  const waited = await h.execute({ action: "wait", sessionIds: ["existing"], timeoutMs: 25 });
  assert.equal(waited.timedOut, true);
  assert.ok(performance.now() - began < 400, "wait must not wait for the five-second read budget");
  assert.equal(waited.workers[0].sessionId, "existing");
  blocked.resolve({ sessionId: "existing", status: "idle", recentExchanges: [] });
});

test("AbortSignal cancels during host reads, including a late terminal response", async (t) => {
  const h = await loadHarness(t);
  const blocked = deferred();
  const entered = deferred();
  h.beforeInvoke = ({ operation }) => {
    if (operation === prefix + "status") { entered.resolve(); return blocked.promise; }
  };
  const controller = new AbortController();
  const waiting = h.execute({ action: "wait", sessionIds: ["existing"] }, { sessionId: "parent", signal: controller.signal });
  await entered.promise;
  controller.abort();
  await assert.rejects(waiting, rejectsCode("ABORTED"));
  blocked.resolve({ sessionId: "existing", status: "completed", recentExchanges: [] });
});

test("explicit wait returns host reports and specific receipts without copying transcripts", async (t) => {
  const h = await loadHarness(t);
  const first = await h.execute({ action: "send", sessionId: "existing", message: "Review" });
  h.complete(first.messageId, "Final verified report");
  const waited = await h.execute({ action: "wait", sessionIds: ["existing"] });
  assert.equal(waited.timedOut, false);
  assert.equal(waited.workers[0].report, "Final verified report");
  assert.equal("messages" in waited.workers[0], false);
  await h.execute({ action: "send", sessionId: "existing", message: "New task" });
  const exact = await h.execute({ action: "wait", sessionId: "existing", messageId: first.messageId });
  assert.equal(exact.workers[0].messageId, first.messageId);
  assert.equal(exact.timedOut, false);
});

test("wait pins each observed terminal delivery before a concurrent follow-up arrives", async (t) => {
  const h = await loadHarness(t);
  const first = await h.execute({ action: "send", sessionId: "existing", message: "First" });
  h.complete(first.messageId, "First final result");
  let second;
  h.beforeInvoke = async ({ operation, args }) => {
    if (operation === prefix + "result") {
      assert.equal(args[0].messageId, first.messageId);
      second = await h.execute({ action: "send", sessionId: "existing", message: "New task" });
    }
  };
  const waited = await h.execute({ action: "wait", sessionIds: ["existing"] });
  assert.equal(waited.timedOut, false);
  assert.equal(waited.workers[0].messageId, first.messageId);
  assert.equal(waited.workers[0].report, "First final result");
  assert.equal(h.messages.get(second.messageId).status, "queued");
});

test("unload cancels pending reads, and late responses cannot contaminate a reloaded instance", async (t) => {
  const h = await loadHarness(t);
  const blocked = deferred();
  const entered = deferred();
  h.beforeInvoke = ({ operation }) => {
    if (operation === prefix + "status") { entered.resolve(); return blocked.promise; }
  };
  const waiting = h.execute({ action: "wait", sessionIds: ["existing"] });
  const rejected = assert.rejects(waiting, rejectsCode("ABORTED"));
  await entered.promise;
  await h.main.onUnload();
  await rejected;
  h.beforeInvoke = undefined;
  await h.main.onLoad();
  blocked.resolve({ sessionId: "existing", status: "completed", recentExchanges: [] });
  await delay(5);
  const status = await h.execute({ action: "status", sessionId: "existing" });
  assert.equal(status.workers[0].status, "idle");
  assert.equal(h.settings.sessions.length, 0);
});

test("older hosts fail with a capability error before any untracked creation", async (t) => {
  const h = await loadHarness(t);
  h.operations = [{ id: "session/create" }, { id: "agent/prompt" }];
  await assert.rejects(h.execute({ action: "spawn", task: "Must not start" }), (error) =>
    error.code === "UNSUPPORTED" && /Update PI-Desktop/.test(error.message));

  assert.equal(h.calls.length, 0);
  assert.equal(h.modelReads, 0);
});

test("successful host receipts survive optional reference persistence failure", async (t) => {
  const h = await loadHarness(t);
  h.pi.plugin.setSettings = async () => { throw new Error("settings disk unavailable"); };
  const result = await h.execute({ action: "send", sessionId: "existing", message: "Persist in the host" });
  assert.equal(result.accepted, true);
  assert.ok(result.messageId);
  assert.match(result.warning, /not saved/);
  assert.equal(h.calls.filter((entry) => entry.operation === prefix + "send").length, 1);
  assert.equal(h.settings.sessions.length, 0);
  // The failed optional write is still surfaced by flush; restore it with a successful later update.
  h.pi.plugin.setSettings = async (partial) => Object.assign(h.settings, clone(partial));
  await h.execute({ action: "result", sessionId: "existing" });
});

test("supervise preserves successful receipts when one independent delivery fails", async (t) => {
  const h = await loadHarness(t);
  h.beforeInvoke = ({ operation, args }) => {
    if (operation === prefix + "send" && args[0].sessionId === "peer") {
      throw Object.assign(new Error("permission denied by host"), { code: "PERMISSION_DENIED" });
    }
  };
  const result = await h.execute({ action: "supervise", sessionIds: ["existing", "peer"], message: "Shared review feedback" });
  assert.equal(result.accepted, false);
  assert.equal(result.workers.length, 1);
  assert.equal(result.workers[0].sessionId, "existing");
  assert.ok(result.workers[0].messageId);
  assert.equal(result.failures[0].code, "PERMISSION_DENIED");
});

test("migration preserves legacy Session IDs but ignores old execution and acceptance guesses", async (t) => {
  const h = await loadHarness(t, { initialSettings: {
    version: 2, workers: [{ workerSessionId: "existing", parentSessionId: "parent", title: "Old worker",
      createdAt: new Date().toISOString(), task: "Old task", status: "completed", report: "Stale report", acceptanceStatus: "accepted" }],
  } });
  assert.equal(h.settings.version, 3);
  assert.equal(h.settings.sessions[0].sessionId, "existing");
  assert.deepEqual(h.settings.workers, []);
  const listed = await h.execute({ action: "list" });
  assert.equal(listed.workers[0].status, "idle");
  assert.equal(listed.workers[0].acceptanceStatus, "pending");
  const result = await h.execute({ action: "result", workerId: "existing" });
  assert.equal(result.ready, false);
  assert.equal(result.worker.report, undefined);
  await h.main.onUnload();
  await h.main.onLoad();
  assert.equal((await h.execute({ action: "list" })).workers[0].sessionId, "existing");
});

test("pruning recent references never prevents addressing a known real Session ID", async (t) => {
  const sessions = Array.from({ length: 257 }, (_, index) => ({ sessionId: index === 0 ? "existing" : `old-${index}`, title: "Old reference", referencedBy: ["parent"] }));
  const h = await loadHarness(t, { initialSettings: { version: 3, sessions, acceptances: [] } });
  const sent = await h.execute({ action: "send", sessionId: "existing", message: "Still addressable" }, { sessionId: "other" });
  assert.equal(sent.sessionId, "existing");
  assert.equal(h.settings.sessions.length, 256);
  assert.equal(h.messages.get(sent.messageId).sourceSessionId, "other");
});

test("conflicting legacy aliases, invalid inputs, and mismatched host results fail closed", async (t) => {
  const h = await loadHarness(t);
  await assert.rejects(h.execute({ action: "send", sessionId: "existing", workerId: "peer", message: "Conflict" }), rejectsCode("INVALID_ARGUMENT"));
  await assert.rejects(h.execute({ action: "status", sessionIds: ["existing"], workerIds: ["peer"] }), rejectsCode("INVALID_ARGUMENT"));
  await assert.rejects(h.execute({ action: "wait", sessionIds: [], timeoutMs: 25 }), rejectsCode("INVALID_ARGUMENT"));
  await assert.rejects(h.execute({ action: "spawn", task: "" }), rejectsCode("INVALID_ARGUMENT"));
  await assert.rejects(h.execute({ action: "send", sessionId: "existing", message: "Bad option", notifyOnCompletion: "yes" }), rejectsCode("INVALID_ARGUMENT"));
  assert.equal(h.calls.length, 0);
  h.beforeInvoke = ({ operation }) => operation === prefix + "result"
    ? { ready: true, message: { id: "wrong", targetSessionId: "peer", status: "completed", result: "Other session" } } : undefined;
  await assert.rejects(h.execute({ action: "result", sessionId: "existing" }), rejectsCode("INTERNAL"));
});

test("spawn stops at the configured worker ceiling and resumes once one reports", async (t) => {
  const h = await loadHarness(t, {
    initialSettings: { version: 3, sessions: [], acceptances: [], maxConcurrentSessions: 2 },
  });
  const first = await h.execute({ action: "spawn", task: "Review security" });
  const second = await h.execute({ action: "spawn", task: "Review coverage" });
  assert.equal(first.concurrency.limit, 2);
  assert.equal(second.concurrency.active, 2);
  await assert.rejects(h.execute({ action: "spawn", task: "Review style" }), (error) => {
    assert.equal(error.code, "LIMIT_EXCEEDED");
    assert.equal(error.details.limit, 2);
    assert.deepEqual(
      [...error.details.activeSessionIds].sort(),
      [first.sessionId, second.sessionId].sort(),
    );
    return true;
  });
  // The ceiling is a live capacity, not a lifetime cap: a reported worker frees
  // the slot its plan was waiting for.
  h.complete(first.messageId, "Security review found two issues");
  const third = await h.execute({ action: "spawn", task: "Review style" });
  assert.equal(third.concurrency.active, 2);
  assert.equal(h.calls.filter((call) => call.operation === prefix + "spawn").length, 3);
});

test("list reports the configured ceiling and the workers it already counts", async (t) => {
  const h = await loadHarness(t, {
    initialSettings: { version: 3, sessions: [], acceptances: [], maxConcurrentSessions: 5 },
  });
  const spawned = await h.execute({ action: "spawn", task: "Investigate" });
  const listed = await h.execute({ action: "list" });
  assert.deepEqual(listed.concurrency, {
    limit: 5,
    active: 1,
    activeSessionIds: [spawned.sessionId],
  });
});

test("a stored ceiling outside the supported range is clamped instead of trusted", async (t) => {
  const h = await loadHarness(t, {
    initialSettings: { version: 3, sessions: [], acceptances: [], maxConcurrentSessions: "0" },
  });
  const listed = await h.execute({ action: "list" });
  assert.equal(listed.concurrency.limit, 1);
  await h.execute({ action: "spawn", task: "Only worker allowed" });
  await assert.rejects(h.execute({ action: "spawn", task: "Second worker" }), rejectsCode("LIMIT_EXCEEDED"));
});

test("send chooses queued or immediate delivery, and only send may choose", async (t) => {
  const h = await loadHarness(t);
  // Default stays today's behaviour: no delivery argument reaches the host.
  const queued = await h.execute({ action: "send", sessionId: "existing", message: "Queue it" });
  assert.equal(queued.delivery, undefined);
  assert.equal("delivery" in h.calls.at(-1).args[0], false);
  const immediate = await h.execute({
    action: "send", sessionId: "existing", message: "Jump ahead", delivery: "immediate",
  });
  assert.equal(immediate.delivery, "immediate");
  assert.equal(h.calls.at(-1).args[0].delivery, "immediate");
  // A model that materializes every key sends "" for an unused one (#978).
  const blank = await h.execute({ action: "send", sessionId: "existing", message: "Blank", delivery: "" });
  assert.equal(blank.delivery, undefined);
  assert.equal("delivery" in h.calls.at(-1).args[0], false);
  const callsBefore = h.calls.length;
  await assert.rejects(
    h.execute({ action: "send", sessionId: "existing", message: "Bad", delivery: "later" }),
    rejectsCode("INVALID_ARGUMENT"),
  );
  assert.equal(h.calls.length, callsBefore, "an invalid delivery never reaches the host");
  // A spawn's first task always queues; only follow-ups may ask to jump.
  await assert.rejects(
    h.execute({ action: "spawn", task: "Bad", delivery: "immediate" }),
    rejectsCode("INVALID_ARGUMENT"),
  );
  const batch = await h.execute({
    action: "supervise", sessionIds: ["existing", "peer"], message: "All of you", delivery: "immediate",
  });
  assert.ok(batch.workers.every((entry) => entry.delivery === "immediate"));
});

test("parallel capability discovery is shared without sharing a caller's abort", async (t) => {
  const h = await loadHarness(t);
  const entered = deferred();
  const release = deferred();
  let reads = 0;
  h.pi.desktop.listOperations = async () => {
    reads++;
    entered.resolve();
    return release.promise;
  };
  const controller = new AbortController();
  const args = { action: "status", sessionId: "peer" };
  const cancelled = h.execute(args, { sessionId: "parent", signal: controller.signal });
  const other = h.execute(args);
  await entered.promise;
  controller.abort();
  await assert.rejects(cancelled, rejectsCode("ABORTED"));
  release.resolve(h.operations);
  assert.equal((await other).workers[0].sessionId, "peer");
  assert.equal(reads, 1);
});

test("a timed out discovery does not poison later calls", async (t) => {
  const h = await loadHarness(t);
  const hung = deferred();
  h.pi.desktop.listOperations = () => hung.promise;
  assert.equal((await h.execute({ action: "wait", sessionId: "peer", timeoutMs: 25 })).timedOut, true);
  h.pi.desktop.listOperations = async () => h.operations;
  assert.equal((await h.execute({ action: "status", sessionId: "peer" })).workers.length, 1);
  hung.resolve([]);
});

test("multi-session waits pin terminal IDs and stop reading settled workers", async (t) => {
  const h = await loadHarness(t);
  const first = await h.execute({ action: "send", sessionId: "existing", message: "First" });
  const peer = await h.execute({ action: "send", sessionId: "peer", message: "Peer" });
  h.complete(first.messageId, "First report");
  h.complete(peer.messageId, "Peer report");
  let pending = true;
  h.beforeInvoke = async ({ operation, args: [input] }) => {
    if (operation === prefix + "result" && input.sessionId === "peer" && pending) {
      pending = false;
      await h.execute({ action: "send", sessionId: "peer", message: "Follow-up" });
      return { ready: false };
    }
  };
  const result = await h.execute({ action: "wait", sessionIds: ["existing", "peer"], timeoutMs: 3000 });
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.workers.map((worker) => worker.report), ["First report", "Peer report"]);
  assert.equal(h.calls.filter((call) => call.operation === prefix + "status").length, 2);
  assert.equal(h.calls.filter((call) => call.operation === prefix + "result").length, 3);
});

test("missing recent references cannot hide the directory but explicit reads stay strict", async (t) => {
  const h = await loadHarness(t);
  for (const sessionId of ["peer", "existing"]) await h.execute({ action: "result", sessionId });
  h.sessions.delete("peer");
  for (const action of ["list", "status"]) {
    assert.deepEqual((await h.execute({ action })).workers.map((row) => row.sessionId), ["existing"]);
  }
  await assert.rejects(h.execute({ action: "status", sessionId: "peer" }), rejectsCode("NOT_FOUND"));
});

test("empty host receipt identifiers are not persisted", async (t) => {
  const h = await loadHarness(t);
  h.beforeInvoke = () => ({ sessionId: "existing", messageId: "  ", status: "queued" });
  await assert.rejects(h.execute({ action: "send", sessionId: "existing", message: "Task" }), rejectsCode("INTERNAL"));
  assert.equal(h.writes.length, 0);
});
