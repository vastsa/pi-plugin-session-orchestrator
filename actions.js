"use strict";

const {
  ACTIVE_STATUSES,
  MAX_SELECTED_SESSIONS,
  POLL_INTERVAL_MS,
  PREFIX,
  TERMINAL_STATUSES,
  concurrencyLimit,
  contextSessionId,
  deliveryOptions,
  optionalText,
  selectedSessionIds,
  targetSessionId,
  taskError,
  text,
  waitTimeout,
} = require("./runtime.js");

const { MAX_ACCEPTANCE_NOTE_CHARS } = require("./state.js");
const { catalog, selectModel } = require("./models.js");

/**
 * How the host should order this follow-up: `queue` appends behind whatever the
 * target already queued (the historical behaviour), `immediate` promotes it so a
 * busy target runs it at the next turn boundary instead of behind user input.
 * Some models materialize every schema key with an empty value (#978), so an
 * empty string means "not provided".
 */
function sendDelivery(args) {
  const value = args.delivery;
  if (value === undefined || value === "") return undefined;
  if (value !== "queue" && value !== "immediate") {
    throw taskError("INVALID_ARGUMENT", "delivery must be queue or immediate");
  }
  return value;
}
function resultSelector(args, sessionId) {
  const messageId = optionalText(args.messageId, "messageId");
  const turnId = optionalText(args.turnId, "turnId");
  return { sessionId, ...(messageId ? { messageId } : {}), ...(turnId ? { turnId } : {}) };
}

function resultWorker(sessionId, result) {
  const message = result.message;
  return {
    sessionId,
    status: message?.status || "idle",
    ...(message ? { messageId: message.id, task: String(message.content || "").slice(0, 240), title: message.targetTitle } : {}),
    ...(message?.turnId ? { turnId: message.turnId } : {}),
    ...(message?.status === "completed" && message.result ? { report: message.result } : {}),
    ...(message?.error ? { error: message.error } : {}),
  };
}

function createActions(runtime, refreshCard = async () => {}) {
  const store = runtime.store;

  function withAcceptance(summary, owner) {
    const messageId = summary.currentTask?.messageId || summary.result?.messageId;
    const accepted = messageId ? store.accepted(summary.sessionId, messageId, owner) : undefined;
    return {
      ...summary,
      acceptanceStatus: accepted ? "accepted" : "pending",
      ...(accepted ? { acceptance: accepted } : {}),
    };
  }

  async function readStatus(sessionId, options) {
    const value = await runtime.call("status", { sessionId }, options);
    if (!value || value.sessionId !== sessionId || typeof value.status !== "string") {
      throw taskError("INTERNAL", "Host returned an invalid session status");
    }
    return value;
  }

  async function readResult(selector, options) {
    const value = await runtime.call("result", selector, options);
    if (!value || typeof value.ready !== "boolean" ||
        (value.ready && !value.message) ||
        (value.message && (typeof value.message.id !== "string" || !value.message.id ||
          !["queued", "running", ...TERMINAL_STATUSES].includes(value.message.status))) ||
        (value.message?.result !== undefined && typeof value.message.result !== "string") ||
        (value.ready && !TERMINAL_STATUSES.has(value.message?.status)) ||
        (value.message && value.message.targetSessionId !== selector.sessionId) ||
        (selector.messageId && value.message && value.message.id !== selector.messageId) ||
        (selector.turnId && value.message && value.message.turnId !== selector.turnId)) {
      throw taskError("INTERNAL", "Host returned a result for a different session delivery");
    }
    return value;
  }

  function validateDelivery(value) {
    if (!value || typeof value.sessionId !== "string" || typeof value.messageId !== "string" ||
        typeof value.status !== "string") throw taskError("INTERNAL", "Host did not return a delivery receipt");
    return value;
  }

  /**
   * Workers this sender already has running or queued. The host owns creator
   * provenance and live state, so this is one directory read, not one read per
   * remembered session.
   */
  async function activeWorkers(owner, options) {
    const value = await runtime.call("list", {}, options);
    const sessions = Array.isArray(value?.sessions) ? value.sessions : [];
    return sessions.filter((entry) => entry?.createdBySession?.sessionId === owner &&
      ACTIVE_STATUSES.has(entry.status));
  }

  async function workerBudget(owner, options) {
    const limit = concurrencyLimit(await runtime.settings(options));
    const active = await activeWorkers(owner, options);
    return { limit, active, available: Math.max(0, limit - active.length) };
  }
  async function spawn(args, ctx) {
    const owner = contextSessionId(ctx);
    const task = text(args.task, "task", 65_536);
    const title = optionalText(args.title, "title", 80);
    const options = deliveryOptions(args);
    await runtime.ensureOperation(PREFIX + "spawn", { signal: ctx.signal });
    // Resolve the model first: an impossible model request must fail before the
    // plugin reads live worker capacity or asks the host to create anything.
    const selected = selectModel(await runtime.models({ signal: ctx.signal }), args.model);
    // The host records creator provenance and refuses worker recursion, but the
    // concurrency ceiling is this plugin's own preference, so it is enforced here
    // before another live session is created.
    const budget = await workerBudget(owner, { signal: ctx.signal });
    if (budget.active.length >= budget.limit) {
      throw taskError("LIMIT_EXCEEDED",
        `This session already has ${budget.active.length} active worker session(s), which is the configured limit of ${budget.limit}. Wait for their completion messages, cancel one, or raise maxConcurrentSessions in the plugin settings.`,
        { limit: budget.limit, activeSessionIds: budget.active.map((entry) => entry.sessionId) });
    }
    if (args.delivery !== undefined && args.delivery !== "") {
      throw taskError("INVALID_ARGUMENT", "delivery is only valid for send; a spawned worker's first task always queues");
    }
    const receipt = validateDelivery(await runtime.call("spawn", {
      task,
      ...(title ? { title } : {}),
      modelKey: selected.model.key,
      ...options,
      notifyOnCompletion: options.notifyOnCompletion ?? true,
    }, { signal: ctx.signal, read: false }));
    await refreshCard(owner);
    const warning = await runtime.remember(receipt.sessionId, owner, title || task.slice(0, 80));
    return {
      action: "spawn", ...receipt, accepted: true,
      requestedModel: selected.model.key, modelSelection: selected.selection,
      concurrency: { limit: budget.limit, active: budget.active.length + 1 },
      ...(warning ? { warning } : {}),
    };
  }

  async function send(args, ctx) {
    const owner = contextSessionId(ctx);
    const sessionId = targetSessionId(args);
    const content = text(args.message, "message", 65_536);
    // Some models materialize every schema key with empty values (#978 in
    // vastsa/PI-Desktop). An empty string means the key was not really
    // provided; only a non-empty value conflicts with the session's model.
    if (args.model !== undefined && args.model !== "") throw taskError("INVALID_ARGUMENT", "send reuses the session's existing model; model is only valid for spawn");
    if (args.kind !== undefined && !["task", "message"].includes(args.kind)) {
      throw taskError("INVALID_ARGUMENT", "kind must be task or message");
    }
    const options = deliveryOptions(args);
    const delivery = sendDelivery(args);
    const receipt = validateDelivery(await runtime.call("send", {
      sessionId, content, ...(args.kind ? { kind: args.kind } : {}), ...options,
      ...(delivery ? { delivery } : {}),
      notifyOnCompletion: options.notifyOnCompletion ?? true,
    }, { signal: ctx.signal, read: false }));
    if (receipt.sessionId !== sessionId) throw taskError("INTERNAL", "Host returned a delivery for a different session");
    const warning = await runtime.remember(sessionId, owner);
    return {
      action: "send", ...receipt, accepted: true,
      ...(delivery ? { delivery } : {}),
      ...(warning ? { warning } : {}),
    };
  }

  async function status(args, ctx, action = "status") {
    const owner = contextSessionId(ctx);
    await runtime.ensureOperation(PREFIX + "status", { signal: ctx.signal });
    const ids = selectedSessionIds(args) || store.list(owner, MAX_SELECTED_SESSIONS).map((entry) => entry.sessionId);
    const workers = await Promise.all(ids.map((id) => readStatus(id, { signal: ctx.signal })));
    return { action, workers: workers.map((entry) => withAcceptance(entry, owner)) };
  }

  async function list(args, ctx) {
    const owner = contextSessionId(ctx);
    await runtime.ensureOperation(PREFIX + "list", { signal: ctx.signal });
    const value = await runtime.call("list", {}, { signal: ctx.signal });
    if (!value || !Array.isArray(value.sessions) || value.sessions.length > 100 || value.sessions.some((entry) => (
      !entry || typeof entry.sessionId !== "string" || !entry.sessionId ||
      typeof entry.title !== "string" || typeof entry.status !== "string"
    ))) {
      throw taskError("INTERNAL", "Host returned an invalid session directory");
    }
    // Keep the legacy workers field for callers that used list() as a recent
    // reference status read. The host-backed sessions field is the authority
    // for discovering independent top-level sessions.
    const ids = store.list(owner, MAX_SELECTED_SESSIONS).map((entry) => entry.sessionId);
    const workers = await Promise.all(ids.map((id) => readStatus(id, { signal: ctx.signal })));
    // Worker capacity is the configured preference, so the caller can plan a
    // batch without discovering the ceiling by failing a spawn.
    const limit = concurrencyLimit(await runtime.settings({ signal: ctx.signal }));
    const active = value.sessions.filter((entry) => entry.createdBySession?.sessionId === owner &&
      ACTIVE_STATUSES.has(entry.status));
    return {
      action: "list",
      sessions: value.sessions,
      workers: workers.map((entry) => withAcceptance(entry, owner)),
      concurrency: {
        limit,
        active: active.length,
        activeSessionIds: active.map((entry) => entry.sessionId),
      },
    };
  }

  async function result(args, ctx) {
    const owner = contextSessionId(ctx);
    const sessionId = targetSessionId(args);
    const value = await readResult(resultSelector(args, sessionId), { signal: ctx.signal });
    const warning = await runtime.remember(sessionId, owner, value.message?.targetTitle);
    return {
      action: "result", ...value,
      worker: resultWorker(sessionId, value),
      ...(warning ? { warning } : {}),
    };
  }

  async function wait(args, ctx) {
    const owner = contextSessionId(ctx);
    const ids = selectedSessionIds(args, true);
    if ((args.messageId || args.turnId) && ids.length !== 1) {
      throw taskError("INVALID_ARGUMENT", "A specific messageId or turnId requires one sessionId");
    }
    const deadline = Date.now() + waitTimeout(args.timeoutMs);
    const options = { signal: ctx.signal, deadline };
    async function readUntilDeadline(read) {
      while (true) {
        try {
          return await read();
        } catch (error) {
          if (error.code !== "TIMEOUT" || error.details?.localTimeout !== true) throw error;
          runtime.assertActive(ctx.signal);
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw taskError("WAIT_TIMEOUT", "Session Orchestrator wait timed out", { localTimeout: true });
          await runtime.sleep(Math.min(POLL_INTERVAL_MS, remaining), options);
        }
      }
    }
    let workers = ids.map((sessionId) => ({ sessionId, status: "unknown" }));
    try {
      while (true) {
        runtime.assertActive(ctx.signal);
        if (args.messageId || args.turnId) {
          const value = await readUntilDeadline(() => readResult(resultSelector(args, ids[0]), options));
          workers = [resultWorker(ids[0], value)];
          if (value.ready) {
            return { action: "wait", timedOut: false, workers, results: [value] };
          }
        } else {
          workers = await Promise.all(ids.map((id) => readUntilDeadline(() => readStatus(id, options))));
          runtime.assertActive(ctx.signal);
          if (workers.every((entry) => TERMINAL_STATUSES.has(entry.status) || entry.status === "idle")) {
            const results = await Promise.all(workers.map((entry) => {
              const messageId = entry.currentTask?.messageId || entry.result?.messageId;
              return readUntilDeadline(() => readResult({ sessionId: entry.sessionId, ...(messageId ? { messageId } : {}) }, options));
            }));
            runtime.assertActive(ctx.signal);
            const settled = results.every((result, index) => {
              const status = workers[index];
              const hasNoDelivery = status.status === "idle" && !status.currentTask && !status.result;
              return hasNoDelivery || (result.ready && result.message && TERMINAL_STATUSES.has(result.message.status));
            });
            if (settled) {
              return {
                action: "wait", timedOut: false,
                workers: workers.map((entry, index) => ({
                  ...withAcceptance(entry, owner), ...resultWorker(entry.sessionId, results[index]),
                })),
                results,
              };
            }
          }
        }
        await runtime.sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())), options);
      }
    } catch (error) {
      if (error.code !== "WAIT_TIMEOUT" || error.details?.localTimeout !== true) throw error;
      return { action: "wait", timedOut: true, workers };
    }
  }

  async function supervise(args, ctx) {
    contextSessionId(ctx);
    const ids = selectedSessionIds(args, true);
    // The delivered batch is bounded by the configured worker ceiling rather than
    // a fixed four, so one supervise call can address a full review round.
    const limit = concurrencyLimit(await runtime.settings({ signal: ctx.signal }));
    if (ids.length > limit) {
      throw taskError("LIMIT_EXCEEDED", `Select at most ${limit} sessions for supervise`, { limit });
    }
    text(args.message, "message", 65_536);
    deliveryOptions(args);
    if (args.idempotencyKey) throw taskError("INVALID_ARGUMENT", "Use send with a distinct idempotencyKey for each session");
    const settled = await Promise.allSettled(ids.map((sessionId) => send({ ...args, sessionId, workerId: undefined }, ctx)));
    const workers = [];
    const failures = [];
    settled.forEach((entry, index) => {
      if (entry.status === "fulfilled") {
        const { action, ...receipt } = entry.value;
        workers.push(receipt);
      } else {
        failures.push({ sessionId: ids[index], code: entry.reason?.code || "UNKNOWN", message: String(entry.reason?.message || entry.reason) });
      }
    });
    return { action: "supervise", accepted: failures.length === 0, workers, ...(failures.length ? { failures } : {}) };
  }

  async function accept(args, ctx) {
    const owner = contextSessionId(ctx);
    const ids = selectedSessionIds(args, true);
    if ((args.messageId || args.turnId) && ids.length !== 1) {
      throw taskError("INVALID_ARGUMENT", "A specific messageId or turnId requires one sessionId");
    }
    const note = optionalText(args.note, "note", MAX_ACCEPTANCE_NOTE_CHARS);
    const results = await Promise.all(ids.map((sessionId) => readResult(resultSelector(args, sessionId), { signal: ctx.signal })));
    if (results.some((entry) => !entry.ready || entry.message?.status !== "completed" || !entry.message.result?.trim())) {
      throw taskError("WORKER_NOT_READY", "Only a completed host delivery with a final report can be accepted");
    }
    runtime.assertActive(ctx.signal);
    const acceptedAt = new Date().toISOString();
    const acceptances = results.map((entry, index) => ({
      sessionId: ids[index], messageId: entry.message.id, acceptedBySessionId: owner,
      acceptedAt, ...(note ? { note } : {}),
    }));
    await store.accept(acceptances);
    return {
      action: "accept", accepted: true, acceptances,
      workers: results.map((entry, index) => ({ ...resultWorker(ids[index], entry), acceptanceStatus: "accepted", acceptance: acceptances[index] })),
    };
  }

  async function cancel(args, ctx) {
    contextSessionId(ctx);
    const sessionId = targetSessionId(args);
    const messageId = optionalText(args.messageId, "messageId");
    const cancelled = await runtime.call("cancel", {
      sessionId, ...(messageId ? { messageId } : {}),
    }, { signal: ctx.signal, read: false });
    return { action: "cancel", ...cancelled };
  }

  async function execute(args, ctx) {
    runtime.assertActive(ctx?.signal);
    if (!args || typeof args !== "object" || Array.isArray(args)) throw taskError("INVALID_ARGUMENT", "SessionTask arguments must be an object");
    const action = text(args.action, "action", 32);
    switch (action) {
      case "spawn": return spawn(args, ctx);
      case "send": return send(args, ctx);
      case "status": return status(args, ctx);
      case "list": return list(args, ctx);
      case "result": return result(args, ctx);
      case "wait": return wait(args, ctx);
      case "supervise": return supervise(args, ctx);
      case "accept": return accept(args, ctx);
      case "cancel": return cancel(args, ctx);
      case "models": {
        contextSessionId(ctx);
        const models = catalog(await runtime.models({ signal: ctx.signal }));
        return { action, models, automaticCandidates: models.filter((row) => row.availableForSubagents), defaultModel: models.find((row) => row.isDefault)?.key || null };
      }
      default: throw taskError("INVALID_ARGUMENT", `Unsupported SessionTask action: ${action}`);
    }
  }

  return { execute };
}


module.exports = { createActions };
