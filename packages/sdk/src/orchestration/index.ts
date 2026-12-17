/**
 * Durable session orchestration v1.0.1002: the latest version, this fork's own (orchestration-version.ts,
 * FORK_ORCHESTRATION_BASES). New sessions start here and every continue-as-new targets it; 1.0.1001, 1.0.1000, 1.0.88,
 * 1.0.87, 1.0.86 and 1.0.85 are frozen in orchestration_1_0_1001/, orchestration_1_0_1000/, orchestration_1_0_88/,
 * orchestration_1_0_87/, orchestration_1_0_86/ and orchestration_1_0_85/, and their sessions move here at their next
 * continue-as-new. It is upstream's 1.0.88 plus this fork's changes: 1.0.1000's owner routing and 1.0.1001's
 * conditional question answers. Turns keep the tool-composition activity contract (LIVE_SESSION_PROXY_CONTRACT), with
 * the workflow intake, turn controls and workspace protocol.
 *
 * 1.0.1001 is 1.0.1000 plus conditional question answers: each new input question gets an immutable occurrence token
 * (one recorded ctx.newGuid()), and an opt-in answer_question command settles through the same serial FIFO as a legacy
 * answer, with a request-stable durable receipt (../question-answer.ts). Legacy answers keep their behavior.
 * Upstream's 1.0.88: preserve error state, record one durable session.error event, and notify the parent on retry
 * exhaustion; report session delete failures instead of returning "Session deleted". The prior activity order and
 * status projection replay in orchestration_1_0_87/. Upstream's 1.0.87: arm the continuation before reporting the
 * child's lifecycle and answer to its parent; the prior activity order and message payloads replay in
 * orchestration_1_0_86/.
 * 1.0.1000 is upstream's 1.0.86 plus owner routing (docs/proposals/windows-worker-pool.md, U18): owner tags, capacity
 * requests, the fast busy policy and the capped waits, each inert unless a session's input asks for it.
 * 1.0.86 is 1.0.85 plus a spawned child's workspace selection (inherit, a record, null or "none", applied by
 * applySessionWorkspaceSelection) and the shared-workspace note in a Workflow agent step's sub-agent system message.
 * 1.0.85 is 1.0.84 plus durable session titles (a spawn-time title that can be locked, summary titles that never
 * overwrite a locked one); 1.0.84 is 1.0.83 plus pinned spawn grants and subtree tool ceilings. 1.0.83 (owner decision
 * 2026-11-08T15:30Z, pse/decision/always-on-scope-20261108T1530) is 1.0.82 plus the durable workflow intake (design
 * docs/proposals/workflow-durable-intake.md, revision 3 with amendment 2): its turns are workflow request turns (the
 * Workflow controller's request, agent and parallel states). Its continue-as-new never targets an older version
 * (lifecycle.ts versionedContinueAsNew), and 1.0.1002 keeps that floor.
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

export function* durableSessionOrchestration_1_0_1002(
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
