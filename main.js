"use strict";

const manifest = require("./manifest.json");
const { createReferenceStore } = require("./state.js");
const { createRuntime } = require("./runtime.js");
const { createActions } = require("./actions.js");

const TOOL_NAME = "SessionTask";
let current;

async function onLoad() {
  const store = await createReferenceStore(pi.plugin);
  const runtime = createRuntime(store, pi);
  const actions = createActions(runtime, async (sessionId) => {
    try {
      await pi.ui?.refreshContextCard?.("collaborators", sessionId);
    } catch (error) {
      // The worker is already durable; a UI refresh must not turn spawn into an error.
      console.warn("Could not refresh collaboration context card", error?.code ?? "UNKNOWN");
    }
  });
  const active = { store, runtime, actions, contextCard: require("./context-card.js").createContextCard(runtime) };
  try {
    await pi.agent.registerTool({ ...manifest.contributes.agentTools[0], execute: actions.execute });
    current = active;
  } catch (error) {
    runtime.dispose();
    await Promise.allSettled([pi.agent.unregisterTool(TOOL_NAME)]);
    throw error;
  }
}

async function onUnload() {
  const active = current;
  current = undefined;
  active?.runtime.dispose();
  await Promise.allSettled([pi.agent.unregisterTool(TOOL_NAME)]);
  if (active) await active.store.flush();
}

module.exports = {
  onLoad,
  onUnload,
  onContextCardItems: (input) => current ? current.contextCard.items(input) : [],
  onContextCardAction: (input) => {
    if (!current) throw new Error("Session Orchestrator is not loaded");
    return current.contextCard.action(input);
  },
};
