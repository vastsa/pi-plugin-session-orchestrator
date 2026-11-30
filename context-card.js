"use strict";

const { taskError } = require("./runtime.js");
const GROUP = "collaborators";
const OPEN = "openSession";
const validId = (id) => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id);

// Titles are displayed as plain text. Limit UTF-8 bytes, not JS code units.
function displayTitle(raw, fallback) {
  const title = (typeof raw === "string" ? raw : "").replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  let text = "";
  let bytes = 0;
  for (const char of title) {
    const size = Buffer.byteLength(char);
    if (bytes + size > 253) return text + "…";
    text += char;
    bytes += size;
  }
  return text || fallback;
}

function contextItems(sessions, sessionId, locale) {
  const current = sessions.find((row) => row.sessionId === sessionId);
  const known = new Map(sessions.map((row) => [row.sessionId, row]));
  const zh = /^zh(?:-|$)/i.test(locale || "");
  const rows = new Map();
  const add = (ref, creator) => {
    const id = ref?.sessionId;
    if (!validId(id) || id === sessionId || ref.available === false || rows.has(id)) return;
    const item = known.get(id);
    const status = item?.status;
    rows.set(id, {
      id, title: displayTitle(item?.title || ref.title, id),
      detail: creator ? (zh ? "创建者" : "Creator") : (zh ? "协作会话" : "Worker session"),
      ...(["idle", "completed", "running", "failed"].includes(status) ? { status } : {}),
      onSelect: OPEN,
    });
  };
  add(current?.createdBySession, true);
  for (const child of current?.createdSessions || []) add(child, false);
  for (const candidate of sessions) {
    if (candidate.createdBySession?.sessionId === sessionId && candidate.createdBySession.available !== false) {
      add(candidate, false);
    }
  }
  return [...rows.values()].slice(0, 100);
}

function createContextCard(runtime) {
  const items = async ({ id, sessionId, locale }) => {
    if (id !== GROUP || !validId(sessionId)) return [];
    const result = await runtime.call("list", {});
    if (!Array.isArray(result?.sessions)) throw taskError("INTERNAL", "Invalid collaboration discovery result");
    return contextItems(result.sessions, sessionId, locale);
  };
  return {
    items,
    async action(input) {
      if (input.action !== OPEN || !validId(input.itemId) || !(await items(input)).some((row) => row.id === input.itemId)) {
        throw taskError("NOT_FOUND", "This collaboration session is no longer available");
      }
      await runtime.invoke("session/open", input.itemId);
    },
  };
}

module.exports = { createContextCard };
