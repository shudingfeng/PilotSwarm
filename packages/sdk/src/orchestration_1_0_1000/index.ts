/**
 * Durable session orchestration v1.0.1000: this fork's own version (orchestration-version.ts,
 * FORK_ORCHESTRATION_BASES), upstream's 1.0.86 plus owner routing (docs/proposals/windows-worker-pool.md, U18):
 * owner tags, capacity requests, the fast busy policy and the capped waits, each inert unless a session's input asks
 * for it. Turns keep the tool-composition activity contract, with the workflow intake, turn controls and workspace
 * protocol. 1.0.1001 (conditional question answers) changes what a session yields when it asks a question and how
 * it settles an answer, so this tree is frozen and in-flight 1.0.1000 sessions keep replaying on it.
 * Frozen: this is the 1.0.1000 tree of this fork's main at its upstream 0.8.21 merge (00a3822a).
 *
 * 1.0.86 is 1.0.85 plus a spawned child's workspace selection (inherit, a record, null or "none", applied by
 * applySessionWorkspaceSelection) and the shared-workspace note in a Workflow agent step's sub-agent system message.
 * 1.0.85 is 1.0.84 plus durable session titles (a spawn-time title that can be locked, summary titles that never
 * overwrite a locked one); 1.0.84 is 1.0.83 plus pinned spawn grants and subtree tool ceilings. 1.0.83 (owner decision
 * 2026-11-08T15:30Z, pse/decision/always-on-scope-20261108T1530) is 1.0.82 plus the durable workflow intake (design
 * docs/proposals/workflow-durable-intake.md, revision 3 with amendment 2): its turns are workflow request turns (the
 * Workflow controller's request, agent and parallel states). Its continue-as-new never targets an older version
 * (lifecycle.ts versionedContinueAsNew), and 1.0.1000 keeps that floor.
 *
 * Flat event loop backed by a KV FIFO work buffer:
 *   1. `createRuntime` builds the mutable runtime and runs startup gates.
 *   2. `runLoop` repeatedly drains the durable message queue + timer fires into
 *      the KV FIFO, dispatches one unit of work, and continues-as-new when idle.
 *
 * Module layout:
 *   - state.ts        types, constants, createInitialState
 *   - utils.ts        pure helpers (prompt parsing, context usage, error checks)
 *   - lifecycle.ts    status, releaseAffinity, commands, child digest, CAN
 *   - queue.ts        KV FIFO, drain, decide
 *   - turn.ts         processPrompt, handleTurnResult, processTimer
 *   - agents.ts       sub-agent tracking, tool actions, shutdown cascade
 *   - runtime.ts      createRuntime, runLoop
 *   - intake-state.ts the intake state that continue-as-new carries (never KV)
 *   - intake-machine.ts the intake's pure transitions
 *   - intake-wiring.ts the intake's store writes from drain, the sweep and the wake
 *
 * @internal
 */
import type { OrchestrationInput } from "../types.js";
import { CURRENT_ORCHESTRATION_VERSION, createRuntime, runLoop } from "./runtime.js";
import { DURABLE_SESSION_LATEST_VERSION } from "../orchestration-version.js";

export { CURRENT_ORCHESTRATION_VERSION };

export function* durableSessionOrchestration_1_0_1000(
    ctx: any,
    input: OrchestrationInput,
): Generator<any, string, any> {
    const runtime = yield* createRuntime(ctx, input, {
        currentVersion: CURRENT_ORCHESTRATION_VERSION,
        latestVersion: DURABLE_SESSION_LATEST_VERSION,
    });
    if (runtime.state.orchestrationResult !== null) return runtime.state.orchestrationResult;
    return yield* runLoop(runtime);
}
