/**
 * Owner routing and orchestration 1.0.1000 (upstream's 1.0.86 plus owner routing).
 *
 * The orchestration tests drive the real 1.0.82, the frozen 1.0.83, 1.0.85, 1.0.86,
 * 1.0.1000 and 1.0.1001 (1.0.1000 plus conditional question answers)
 * generators with a scripted context and the real session proxy, so every
 * activity is the descriptor duroxide would schedule: its name, input, tag
 * and session key. The latest, 1.0.1002 (1.0.1001 on upstream's 1.0.88), is driven
 * through the same kinds of lives by orchestration-freeze-1-0-1001.test.mjs.
 * The owner-only tests run duroxide runtimes on an in-memory SQLite store.
 *
 * Run: node --test test/unit/owner-routing.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createSessionManagerProxy, createSessionProxy, personalCredentialTurnResult, sessionAdmissionTurnResult } from "../../dist/session-proxy.js";
import { PersonalCredentialError } from "../../dist/personal-secret-store.js";
import {
    AGENT_HANDOFF_CAPABILITY,
    MAX_OWNER_ROUTING_WORKER_TAGS,
    MAX_WORKER_TAGS as ROUTING_MAX_WORKER_TAGS,
    OWNER_CAPACITY_CAPABILITY,
    TOOL_COMPOSITION_CAPABILITY,
    TURN_CONTROL_CAPABILITY,
    WORKFLOW_REQUEST_CAPABILITY,
    WORKSPACE_CAPABILITY,
    workerTagFilter,
} from "../../dist/activity-routing.js";
import { WORKFLOW_MILESTONE_WORKER_TAGS } from "../../dist/workflow/milestone-worker.js";
import {
    CAPACITY_UNAVAILABLE,
    askOwnerCapacityRequester,
    normalizeOwnerCapacityAnswer,
    ownerRoutingTagForRow,
} from "../../dist/owner-routing.js";
import { durableSessionOrchestration_1_0_82 } from "../../dist/orchestration_1_0_82/index.js";
import { durableSessionOrchestration_1_0_83 } from "../../dist/orchestration_1_0_83/index.js";
import { durableSessionOrchestration_1_0_85 } from "../../dist/orchestration_1_0_85/index.js";
import { durableSessionOrchestration_1_0_86 } from "../../dist/orchestration_1_0_86/index.js";
import { durableSessionOrchestration_1_0_1000 } from "../../dist/orchestration_1_0_1000/index.js";
import { durableSessionOrchestration_1_0_1001 } from "../../dist/orchestration_1_0_1001/index.js";
import { durableSessionOrchestration_1_0_1002 } from "../../dist/orchestration/index.js";
import { WORKSPACE_CHECK_CAP_MS, WORKSPACE_RELEASE_CAP_MS, workspaceRetryDelayMs, WORKSPACE_BUSY_RETRY_SCHEDULE_SECONDS } from "../../dist/orchestration_1_0_1000/state.js";
import { PilotSwarmClient, PilotSwarmWorker } from "../../dist/index.js";

const { MAX_WORKER_TAGS, Runtime, Client, SqliteProvider } = createRequire(import.meta.url)("duroxide");

const OWNER = "owner.0b7c6f53-4d3e-4c0f-9f4e-2f6c1f0a9d11";
const WORKSPACE = { schema: 1, root: "repos", folder: "sessions/s-1/app" };

// ─── The session proxy, the manager proxy and the worker filter ─────────────

function descriptorContext() {
    const activity = (name, input, sessionId) => {
        const task = { type: "activity", name, input, ...(sessionId ? { sessionId } : {}) };
        task.withTag = (tag) => { task.tag = tag; return task; };
        return task;
    };
    return {
        instanceId: "session-s-1",
        scheduleActivity: (name, input) => activity(name, input),
        scheduleActivityOnSession: (name, input, sessionId) => activity(name, input, sessionId),
    };
}

function sessionScopedTasks(proxy) {
    return [
        proxy.runTurn("work", false, 1),
        proxy.runTurn("work", true, 0, { epochStart: true }),
        proxy.hydrate(),
        proxy.abortTurn("stop", 1),
        proxy.checkWorkspace({ workspace: WORKSPACE, revision: 2, turnIndex: 1 }),
        proxy.releaseWorkspace({ reason: "idle", revision: 1, turnIndex: 1 }),
        proxy.destroy(),
    ];
}

test("with an owner tag every session-scoped activity carries it, and without one routing is unchanged", () => {
    const ctx = descriptorContext();
    // 1.0.1000 schedules tool-composition-v1 turns (as 1.0.84 to 1.0.86 do), whose tag the owner tag replaces too; 1.0.83's
    // workflow-intake-v1 and 1.0.82's turn-control-v1 never pass an owner tag, and the proxy would treat one the same way.
    for (const [contract, turnNames, turnTag] of [
        ["tool-composition-v1", ["runTurnV6", "runTurnEpochV6"], TOOL_COMPOSITION_CAPABILITY],
        ["workflow-intake-v1", ["runTurnV5", "runTurnEpochV5"], WORKFLOW_REQUEST_CAPABILITY],
        ["turn-control-v1", ["runTurnV4", "runTurnEpochV4"], TURN_CONTROL_CAPABILITY],
    ]) {
        const tagged = sessionScopedTasks(createSessionProxy(ctx, "s-1", "affinity-1", { workspace: WORKSPACE }, contract, { ownerTag: OWNER }));
        assert.deepEqual(tagged.map((t) => t.name), [
            ...turnNames, "hydrateSession", "abortTurn", "checkWorkspace", "releaseWorkspace", "destroySession",
        ], contract);
        for (const task of tagged) {
            assert.equal(task.tag, OWNER, `${contract} ${task.name}`);
            assert.equal(task.sessionId, "affinity-1", task.name);
        }
        const plain = sessionScopedTasks(createSessionProxy(ctx, "s-1", "affinity-1", { workspace: WORKSPACE }, contract));
        assert.deepEqual(plain.map((t) => t.tag), [
            turnTag, turnTag, undefined, undefined, WORKSPACE_CAPABILITY, WORKSPACE_CAPABILITY, undefined,
        ], contract);
        // Same names and inputs: only the tag differs.
        assert.deepEqual(plain.map((t) => [t.name, t.input, t.sessionId]), tagged.map((t) => [t.name, t.input, t.sessionId]));
    }
    // A spawn's tool capture reads the parent's session state where the session is held: with an owner tag it goes to
    // the owner's workers, without one to any worker of tool composition.
    const capture = (routing) => createSessionProxy(ctx, "s-1", "affinity-1", {}, "tool-composition-v1", routing)
        .captureSpawnTools({ model: "test:model" }, undefined, undefined, null);
    const taggedCapture = capture({ ownerTag: OWNER });
    const plainCapture = capture(undefined);
    assert.deepEqual([taggedCapture.name, taggedCapture.tag, taggedCapture.sessionId], ["captureSpawnToolsV1", OWNER, "affinity-1"]);
    assert.deepEqual([plainCapture.name, plainCapture.tag, plainCapture.sessionId], ["captureSpawnToolsV1", TOOL_COMPOSITION_CAPABILITY, "affinity-1"]);
    assert.deepEqual(plainCapture.input, taggedCapture.input);
});

test("the turn input carries the owner tag and the fast busy policy only when the orchestration sends them", () => {
    const proxy = createSessionProxy(descriptorContext(), "s-1", "affinity-1", {}, "workflow-intake-v1", { ownerTag: OWNER });
    const withRouting = proxy.runTurn("work", false, 1, { ownerTag: OWNER, workspaceBusyFastRelease: true }).input;
    assert.equal(withRouting.ownerTag, OWNER);
    assert.equal(withRouting.workspaceBusyFastRelease, true);
    const without = proxy.runTurn("work", false, 1, {}).input;
    assert.ok(!("ownerTag" in without) && !("workspaceBusyFastRelease" in without));
});

test("manager activities carry no owner tag; the capacity request carries its own capability tag", () => {
    const manager = createSessionManagerProxy(descriptorContext(), "workflow-intake-v1", { childResultProvenance: true });
    const capacity = manager.requestOwnerCapacity("s-1", OWNER);
    assert.equal(capacity.name, "requestOwnerCapacity");
    assert.equal(capacity.tag, OWNER_CAPACITY_CAPABILITY);
    assert.deepEqual(capacity.input, { sessionId: "s-1", ownerTag: OWNER });
    assert.equal(capacity.sessionId, undefined);

    const legacy = manager.spawnChildSession("s-1", {}, "task", 1, false, undefined, undefined, undefined, false);
    // The routing follows the required tool, the workspace choice and 1.0.85's title lock.
    const routed = manager.spawnChildSession("s-1", {}, "task", 1, false, undefined, undefined, undefined, false, undefined, undefined,
        undefined, { ownerTag: OWNER, workspaceBusyFastRelease: true });
    const locked = manager.spawnChildSession("s-1", {}, "task", 1, false, undefined, undefined, undefined, false, undefined, undefined,
        true, { ownerTag: OWNER });
    assert.deepEqual(locked.input, { ...legacy.input, lockTitle: true, ownerTag: OWNER });
    assert.equal(legacy.tag, AGENT_HANDOFF_CAPABILITY);
    assert.equal(routed.tag, AGENT_HANDOFF_CAPABILITY);
    assert.deepEqual(routed.input, { ...legacy.input, ownerTag: OWNER, workspaceBusyFastRelease: true });
    assert.ok(!("ownerTag" in legacy.input));
    for (const task of [manager.resolveAgentConfig("a"), manager.listModels(), manager.summarizeSession("s-1"), manager.updateCmsState("s-1", "idle")]) {
        assert.notEqual(task.tag, OWNER);
    }
    // 1.0.1002: the capacity gate's read of the session row goes to any worker, also while the owner's are gone.
    const turnHigh = manager.getSessionTurnHigh("s-1");
    assert.deepEqual([turnHigh.name, turnHigh.input, turnHigh.tag, turnHigh.sessionId], ["getSessionTurnHigh", { sessionId: "s-1" }, undefined, undefined]);
});

test("a worker's filter: five capability tags, plus the owner tag or the capacity tag, never both", () => {
    assert.equal(MAX_WORKER_TAGS, 5);
    assert.equal(ROUTING_MAX_WORKER_TAGS, MAX_WORKER_TAGS);
    // One past duroxide's limit, which duroxide-node 0.2.4 does not check (the owner-only runtime test below starts
    // a runtime with six tags and sees it claim the capacity tag and every capability tag).
    assert.equal(MAX_OWNER_ROUTING_WORKER_TAGS, MAX_WORKER_TAGS + 1);
    const base = [AGENT_HANDOFF_CAPABILITY, WORKSPACE_CAPABILITY, TURN_CONTROL_CAPABILITY, WORKFLOW_REQUEST_CAPABILITY, TOOL_COMPOSITION_CAPABILITY];
    assert.equal(base.length, MAX_WORKER_TAGS, "the default filter stays within duroxide's limit");
    assert.deepEqual(WORKFLOW_MILESTONE_WORKER_TAGS, [WORKFLOW_REQUEST_CAPABILITY, TOOL_COMPOSITION_CAPABILITY]);
    const cases = [
        [{}, base],
        [{ ownerTag: OWNER }, [...base, OWNER]],
        [{ ownerCapacity: true }, [...base, OWNER_CAPACITY_CAPABILITY]],
    ];
    for (const [opts, tags] of cases) {
        assert.deepEqual(workerTagFilter({ workflowTags: WORKFLOW_MILESTONE_WORKER_TAGS, ...opts }), { defaultAnd: tags });
        assert.deepEqual(workerTagFilter(opts), { defaultAnd: tags }, "the default capability tags are the worker's");
    }
    // Seven tags: refused, so such a worker never starts.
    assert.throws(() => workerTagFilter({ workflowTags: WORKFLOW_MILESTONE_WORKER_TAGS, ownerTag: OWNER, ownerCapacity: true }), /takes no capacity requests/);
});

// The duroxide release on which a worker filter past duroxide's MAX_WORKER_TAGS was verified: it starts such a runtime
// and claims every tag (the owner-only runtime test below).
const OWNER_ROUTING_TAGS_VERIFIED_ON = "0.2.4";

test("a filter past duroxide's tag limit is allowed only on the duroxide release it was verified on", {
    skip: MAX_OWNER_ROUTING_WORKER_TAGS <= MAX_WORKER_TAGS && "owner and capacity filters are within duroxide's limit",
}, () => {
    const installed = createRequire(import.meta.url)("duroxide/package.json").version;
    assert.equal(
        installed,
        OWNER_ROUTING_TAGS_VERIFIED_ON,
        `owner and capacity workers give duroxide ${MAX_OWNER_ROUTING_WORKER_TAGS} tags, past its MAX_WORKER_TAGS of ${MAX_WORKER_TAGS}, `
            + `which duroxide ${OWNER_ROUTING_TAGS_VERIFIED_ON} does not enforce. Before moving to duroxide ${installed}, check that it still `
            + `starts such a worker, then update OWNER_ROUTING_TAGS_VERIFIED_ON; otherwise keep those filters within ${MAX_WORKER_TAGS} tags.`,
    );
});

test("every filter a worker can build holds at most six tags, and the default filter duroxide's five; any other is refused", () => {
    const built = [];
    for (const ownerTag of [undefined, OWNER]) {
        for (const ownerCapacity of [false, true]) {
            for (const ownerOnly of [false, true]) {
                let filter;
                try {
                    filter = workerTagFilter({ workflowTags: WORKFLOW_MILESTONE_WORKER_TAGS, ownerTag, ownerCapacity, ownerOnly });
                } catch (error) {
                    assert.ok(error instanceof TypeError, String(error));
                    continue;
                }
                const tags = "tags" in filter ? filter.tags : filter.defaultAnd;
                assert.ok(tags.length > 0 && tags.length <= MAX_OWNER_ROUTING_WORKER_TAGS, JSON.stringify(filter));
                if (!ownerTag && !ownerCapacity) assert.ok(tags.length <= MAX_WORKER_TAGS, JSON.stringify(filter));
                built.push({ ownerTag, ownerCapacity, ownerOnly });
            }
        }
    }
    // The default, owner, capacity and owner-only filters (the last with or without a requester, which it ignores).
    assert.equal(built.length, 5);
    // More capability tags with an owner or capacity tag are refused, not cut.
    assert.throws(() => workerTagFilter({ workflowTags: ["a.v1", "b.v1", "c.v1"], ownerTag: OWNER }), /at most 6 tags, not 7/);
    assert.throws(() => workerTagFilter({ workflowTags: ["a.v1", "b.v1", "c.v1"], ownerCapacity: true }), /at most 6 tags, not 7/);
});

test("a worker with an owner tag and a capacity requester refuses to start unless it is owner-only", async () => {
    const worker = new PilotSwarmWorker({ store: "postgresql://unused", ownerTag: OWNER });
    worker.setOwnerCapacityRequester(async () => ({ decision: "ok" }));
    await assert.rejects(worker.start(), /takes no capacity requests/);
    assert.notEqual(worker._started, true);
});

test("a worker refuses an owner tag that is not owner.<subject>, and a requester that is not a function", () => {
    for (const ownerTag of ["", "alice", "owner.", "owner.a b", `owner.${"x".repeat(300)}`]) {
        assert.throws(() => new PilotSwarmWorker({ store: "postgresql://unused", ownerTag }), /ownerTag must be "owner\.<subject>"/);
    }
    assert.throws(() => PilotSwarmWorker.prototype.setOwnerCapacityRequester.call({}, "nope"), /must be a function or null/);
});

// ─── Owner-only workers ─────────────────────────────────────────────────────

test("an owner-only worker's filter names its owner tag alone, also with a capacity requester; without the option it is unchanged", () => {
    for (const ownerCapacity of [false, true]) {
        const filter = workerTagFilter({ ownerTag: OWNER, ownerOnly: true, ownerCapacity });
        assert.deepEqual(filter, { tags: [OWNER] });
        assert.ok(filter.tags.length <= MAX_WORKER_TAGS);
    }
    const base = [AGENT_HANDOFF_CAPABILITY, WORKSPACE_CAPABILITY, TURN_CONTROL_CAPABILITY, WORKFLOW_REQUEST_CAPABILITY, TOOL_COMPOSITION_CAPABILITY];
    assert.deepEqual(workerTagFilter({ ownerOnly: false }), { defaultAnd: base });
    assert.throws(() => workerTagFilter({ ownerTag: OWNER, ownerCapacity: true, ownerOnly: false }), /takes no capacity requests/);
    assert.throws(() => workerTagFilter({ ownerOnly: true, ownerCapacity: true }), /owner-only worker needs an owner tag/);
});

test("an owner-only worker refuses to start without a valid owner tag", () => {
    const store = "postgresql://unused";
    assert.throws(() => new PilotSwarmWorker({ store, ownerOnly: true }), /ownerOnly needs an ownerTag/);
    assert.throws(() => new PilotSwarmWorker({ store, ownerOnly: true, ownerTag: "" }), /ownerTag must be "owner\.<subject>"/);
    for (const ownerOnly of ["1", 1, "true", null]) {
        assert.throws(() => new PilotSwarmWorker({ store, ownerOnly, ownerTag: OWNER }), /ownerOnly must be true or false/);
    }
});

test("an owner-only runtime runs orchestration turns but claims only its owner's activities, with or without a session; the clock and GUID activities wait for another worker", { timeout: 60_000 }, async () => {
    const OTHER = "owner.9d2e4c71-3b6a-4f0d-8e25-5c8a1f6b7e02";
    const tags = {
        untagged: null,
        handoff: AGENT_HANDOFF_CAPABILITY,
        workspace: WORKSPACE_CAPABILITY,
        turnControl: TURN_CONTROL_CAPABILITY,
        workflowRequest: WORKFLOW_REQUEST_CAPABILITY,
        toolComposition: TOOL_COMPOSITION_CAPABILITY,
        capacity: OWNER_CAPACITY_CAPABILITY,
        otherOwner: OTHER,
        owner: OWNER,
    };
    const cases = Object.entries(tags).flatMap(([id, tag]) => [{ id, tag }, { id: `${id}-session`, tag, session: true }]);
    // ctx.utcNow() and ctx.newGuid() schedule untagged duroxide activities.
    cases.push(
        { id: "owner-after-clock", tag: OWNER, first: (ctx) => ctx.utcNow() },
        { id: "owner-after-guid", tag: OWNER, first: (ctx) => ctx.newGuid() },
    );
    const byId = new Map(cases.map((c) => [c.id, c]));
    const ids = [...byId.keys()];
    const provider = await SqliteProvider.inMemory();
    const client = new Client(provider);
    const ran = [];
    const runtimes = [];
    async function start(worker, filter) {
        const runtime = new Runtime(provider, { dispatcherPollIntervalMs: 50, orchestrationConcurrency: 1, workerConcurrency: 1, logLevel: "error", workerTagFilter: filter });
        runtime.registerActivity("Probe", async (ctx, id) => {
            ran.push({ id, worker, tag: ctx.tag() });
            return worker;
        });
        runtime.registerOrchestration("Route", function* (ctx, id) {
            const { tag, session, first } = byId.get(id);
            if (first) yield first(ctx);
            const task = session ? ctx.scheduleActivityOnSession("Probe", id, `key-${id}`) : ctx.scheduleActivity("Probe", id);
            return yield (tag ? task.withTag(tag) : task);
        });
        await runtime.start();
        runtimes.push(runtime);
    }
    const scheduled = async (id) => (await client.readExecutionHistory(id, 1))
        .filter((e) => e.kind === "ActivityScheduled")
        .map((e) => /^\{"name":"([^"]+)"/.exec(e.data)?.[1]);
    // Activities run at least once: on SQLite a contended ack can run one again.
    const ranIds = () => [...new Set(ran.map((r) => r.id))].sort();
    const expected = (id) => (id.startsWith("owner") ? "owner-only" : id.startsWith("otherOwner") ? "other-owner" : "default");
    try {
        await start("owner-only", workerTagFilter({ ownerTag: OWNER, ownerOnly: true, ownerCapacity: true }));
        for (const id of ids) await client.startOrchestration(id, "Route", id);
        for (const id of ["owner", "owner-session"]) {
            assert.equal((await client.waitForOrchestration(id, 10_000)).output, "owner-only", id);
        }
        // The only runtime runs every orchestration up to its first activity...
        for (const id of ids) {
            const deadline = Date.now() + 10_000;
            while ((await scheduled(id)).length === 0) {
                assert.ok(Date.now() < deadline, `${id} was never scheduled`);
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
        }
        // ...and claims none of the activities but its owner's.
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        assert.deepEqual(ranIds(), ["owner", "owner-session"]);
        assert.deepEqual(await scheduled("owner-after-clock"), ["__duroxide_syscall:utc_now_ms"]);
        assert.deepEqual(await scheduled("owner-after-guid"), ["__duroxide_syscall:new_guid"]);

        // Six tags: the five capability tags and the capacity tag.
        const coordination = workerTagFilter({ ownerCapacity: true });
        assert.equal(coordination.defaultAnd.length, MAX_OWNER_ROUTING_WORKER_TAGS);
        await start("default", coordination);
        await start("other-owner", workerTagFilter({ ownerTag: OTHER, ownerOnly: true }));
        for (const id of ids) {
            const result = await client.waitForOrchestration(id, 10_000);
            assert.equal(result.status, "Completed", id);
            assert.equal(result.output, expected(id), id);
        }
        assert.deepEqual(ranIds(), [...ids].sort());
        for (const r of ran) {
            assert.equal(r.worker, expected(r.id), r.id);
            assert.equal(r.tag, byId.get(r.id).tag, r.id);
        }
    } finally {
        for (const runtime of runtimes.reverse()) await runtime.shutdown(1_000);
    }
});

test("a row's owner tag: owner.<subject> of a user; none for no owner, the system user or a system session", () => {
    assert.equal(ownerRoutingTagForRow({ owner: { provider: "entra", subject: "0b7c6f53-4d3e-4c0f-9f4e-2f6c1f0a9d11" } }), OWNER);
    assert.equal(ownerRoutingTagForRow({ owner: null }), undefined);
    assert.equal(ownerRoutingTagForRow({ owner: { provider: "system", subject: "system" } }), undefined);
    assert.equal(ownerRoutingTagForRow({ owner: { provider: "entra", subject: "x" }, isSystem: true }), undefined);
    assert.equal(ownerRoutingTagForRow({ owner: { provider: "entra", subject: "a b" } }), undefined);
    assert.equal(ownerRoutingTagForRow({ owner: { provider: "entra", subject: "x".repeat(300) } }), undefined);
    assert.equal(ownerRoutingTagForRow(null), undefined);
});

test("capacity answers: deny and busy keep their message, code and wait; anything else runs the turn", () => {
    assert.deepEqual(normalizeOwnerCapacityAnswer({ decision: "deny", message: " no capacity " }), { decision: "deny", code: "CAPACITY_DENIED", message: "no capacity" });
    assert.deepEqual(normalizeOwnerCapacityAnswer({ decision: "busy", retryAfterMs: 45_000.7, code: "OWNER_STARTING" }),
        { decision: "busy", code: "OWNER_STARTING", message: "The workers of this session's owner are busy.", retryAfterMs: 45_000 });
    assert.equal(normalizeOwnerCapacityAnswer({ decision: "busy" }).code, "WORKSPACE_BUSY");
    assert.equal(normalizeOwnerCapacityAnswer({ decision: "busy", code: "lower case" }).code, "WORKSPACE_BUSY");
    for (const answer of [undefined, null, {}, { decision: "ok" }, { decision: "admit" }, "deny"]) {
        assert.deepEqual(normalizeOwnerCapacityAnswer(answer), { decision: "ok" });
    }
});

test("the requester gets 15 seconds: then its signal fires and the answer is busy CAPACITY_UNAVAILABLE for a minute", async () => {
    let seen;
    const silent = await askOwnerCapacityRequester((request, signal) => {
        seen = { request, signal };
        return new Promise(() => {});
    }, { sessionId: "child", rootSessionId: "root", ownerTag: OWNER }, 50);
    assert.deepEqual(seen.request, { sessionId: "child", rootSessionId: "root", ownerTag: OWNER });
    assert.equal(seen.signal.aborted, true);
    assert.equal(silent.decision, "busy");
    assert.equal(silent.code, CAPACITY_UNAVAILABLE);
    assert.equal(silent.retryAfterMs, 60_000);

    const failing = await askOwnerCapacityRequester(() => { throw new Error("controller down"); }, { sessionId: "s", rootSessionId: "s", ownerTag: OWNER });
    assert.equal(failing.code, CAPACITY_UNAVAILABLE);
    assert.match(failing.message, /controller down/);
    assert.equal((await askOwnerCapacityRequester(null, { sessionId: "s", rootSessionId: "s", ownerTag: OWNER })).code, CAPACITY_UNAVAILABLE);
    assert.deepEqual(await askOwnerCapacityRequester(async () => ({ decision: "deny", message: "no capacity" }),
        async () => ({ sessionId: "s", rootSessionId: "r", ownerTag: OWNER })), { decision: "deny", code: "CAPACITY_DENIED", message: "no capacity" });
});

test("the fast busy schedule is 10 s, 20 s, 1 min, then every 3 min", () => {
    assert.deepEqual([0, 1, 2, 3, 4, 9].map((step) => workspaceRetryDelayMs(step, undefined, undefined, WORKSPACE_BUSY_RETRY_SCHEDULE_SECONDS)),
        [10_000, 20_000, 60_000, 180_000, 180_000, 180_000]);
    assert.deepEqual([0, 1, 2, 3, 4].map((step) => workspaceRetryDelayMs(step, undefined)), [30_000, 120_000, 300_000, 900_000, 900_000]);
});

// ─── The client: what an orchestration starts with ──────────────────────────

function fakeStore() {
    const rows = new Map();
    const creation = new Map();
    const starts = [];
    const catalog = {
        async createSession(sessionId, opts = {}) {
            const parent = opts.parentSessionId ? rows.get(opts.parentSessionId) : null;
            rows.set(sessionId, {
                sessionId,
                parentSessionId: opts.parentSessionId ?? null,
                rootSessionId: parent ? parent.rootSessionId : sessionId,
                owner: opts.owner ?? null,
                isSystem: Boolean(opts.isSystem),
                state: "pending",
                orchestrationId: null,
            });
            creation.set(sessionId, opts.creationConfig ? JSON.parse(JSON.stringify(opts.creationConfig)) : null);
        },
        async getSession(sessionId) { return rows.get(sessionId) ?? null; },
        async getSessionCreationConfig(sessionId) { return creation.get(sessionId) ?? null; },
        async updateSession(sessionId, updates) { Object.assign(rows.get(sessionId) ?? {}, updates); },
        async recordEvents() {},
        async listSessions() { return [...rows.values()]; },
    };
    const duroxide = {
        async startOrchestrationVersioned(id, name, input, version) { starts.push({ id, input, version }); },
        async enqueueEvent() {},
        // What duroxide answers for an orchestration not started yet (client-sync-turn-cursors.test.mjs).
        async getStatus() { return { status: "NotFound", customStatusVersion: 0 }; },
    };
    const client = (options = {}) => {
        const c = new PilotSwarmClient({ store: "postgresql://unused", ...options });
        c._catalog = catalog;
        c.duroxideClient = duroxide;
        return c;
    };
    const startOf = (sessionId) => starts.find((s) => s.id === `session-${sessionId}`)?.input;
    return { rows, creation, starts, client, startOf };
}

const USER = { provider: "entra", subject: "0b7c6f53-4d3e-4c0f-9f4e-2f6c1f0a9d11" };

test("a top-level session starts with the tag saved with its creation config, on any client whatever its settings; other sessions get none", async () => {
    const store = fakeStore();
    const creator = store.client();
    // As the Portal records a session a dispatcher creates for a user.
    const routed = await creator.createSession({ owner: USER, ownerTag: OWNER });
    const user = await creator.createSession({ owner: USER });
    const unowned = await creator.createSession({});
    const systemOwned = await creator.createSession({ owner: { provider: "system", subject: "system" } });
    // A row marked is_system, as createSystemSession writes it; a saved tag does not route it.
    await creator._catalog.createSession("system-row", { isSystem: true, owner: USER, creationConfig: { ownerTag: OWNER } });

    // As after a Portal restart: another process, with no owner routing setting, sends the first message.
    const other = store.client();
    for (const id of [routed.sessionId, user.sessionId, unowned.sessionId, systemOwned.sessionId, "system-row"]) await other._startTurn(id, "hello");
    assert.equal(store.startOf(routed.sessionId).ownerTag, OWNER);
    for (const id of [user.sessionId, unowned.sessionId, systemOwned.sessionId, "system-row"]) {
        assert.ok(!("ownerTag" in store.startOf(id)), id);
        assert.ok(!("workspaceBusyFastRelease" in store.startOf(id)), id);
    }
    assert.equal(store.startOf("system-row").isSystem, true);
});

test("a session created during a turn keeps the turn's tag and fast policy when another client starts it, and is never derived", async () => {
    const store = fakeStore();
    const turnClient = store.client({ workspaceBusyFastRelease: false });
    const root = await turnClient.createSession({ owner: USER });
    const child = await turnClient.createSession({
        parentSessionId: root.sessionId, nestingLevel: 1, owner: USER, ownerTag: OWNER, workspaceBusyFastRelease: true,
    });
    const createdRoot = await turnClient.createSession({ owner: USER, ownerTag: OWNER, workspaceBusyFastRelease: true });
    // Saved with the creation config, outside the session config.
    assert.equal(store.creation.get(child.sessionId).ownerTag, OWNER);
    assert.equal(store.creation.get(child.sessionId).workspaceBusyFastRelease, true);

    const other = store.client({ workspaceBusyFastRelease: false });
    await other._startTurn(child.sessionId, "task", { bootstrap: true });
    await other._startTurn(createdRoot.sessionId, "task", { bootstrap: true });
    for (const id of [child.sessionId, createdRoot.sessionId]) {
        const input = store.startOf(id);
        assert.equal(input.ownerTag, OWNER, id);
        assert.equal(input.workspaceBusyFastRelease, true, id);
        assert.ok(!("ownerTag" in input.config) && !("workspaceBusyFastRelease" in input.config));
    }

    // A child without saved routing is never given a derived tag or the
    // fast policy, even by a client with the fast policy on.
    const untaggedChild = await turnClient.createSession({ parentSessionId: root.sessionId, nestingLevel: 1, owner: USER });
    await store.client({ workspaceBusyFastRelease: true })._startTurn(untaggedChild.sessionId, "task");
    assert.ok(!("ownerTag" in store.startOf(untaggedChild.sessionId)));
    assert.ok(!("workspaceBusyFastRelease" in store.startOf(untaggedChild.sessionId)));
});

test("PILOTSWARM_OWNER_ROUTING tags nothing at start; PILOTSWARM_WORKSPACE_BUSY_FAST_RELEASE gives owner-routed top-level sessions the fast policy", async () => {
    const saved = { routing: process.env.PILOTSWARM_OWNER_ROUTING, fast: process.env.PILOTSWARM_WORKSPACE_BUSY_FAST_RELEASE };
    try {
        process.env.PILOTSWARM_OWNER_ROUTING = "1";
        process.env.PILOTSWARM_WORKSPACE_BUSY_FAST_RELEASE = "1";
        const store = fakeStore();
        const routed = await store.client().createSession({ owner: USER, ownerTag: OWNER });
        const portalSession = await store.client().createSession({ owner: USER });
        await store.client()._startTurn(routed.sessionId, "hello");
        await store.client()._startTurn(portalSession.sessionId, "hello");
        assert.equal(store.startOf(routed.sessionId).ownerTag, OWNER);
        assert.equal(store.startOf(routed.sessionId).workspaceBusyFastRelease, true);
        assert.ok(!("ownerTag" in store.startOf(portalSession.sessionId)), "a session without a saved tag gets none");
        assert.ok(!("workspaceBusyFastRelease" in store.startOf(portalSession.sessionId)), "and keeps today's busy policy");
    } finally {
        if (saved.routing === undefined) delete process.env.PILOTSWARM_OWNER_ROUTING; else process.env.PILOTSWARM_OWNER_ROUTING = saved.routing;
        if (saved.fast === undefined) delete process.env.PILOTSWARM_WORKSPACE_BUSY_FAST_RELEASE; else process.env.PILOTSWARM_WORKSPACE_BUSY_FAST_RELEASE = saved.fast;
    }
});

test("a session the dispatcher creates for an owner (onBehalfOfOwner) carries the owner's tag, not the dispatcher's", async () => {
    const store = fakeStore();
    const dispatcher = { kind: "user", provider: "entra", subject: "5d0c9b61-2f4e-4a8d-b1c7-3e9f0a6d2b44", relation: "collaborator", origin: "api" };
    // As the Portal creates it: owned by the named user, private, with the
    // owner's tag and the record of the delegated creation saved.
    const delegated = await store.client().createSession({
        owner: USER, visibility: "private", ownerTag: OWNER,
        delegatedCreation: { dispatcher: { provider: dispatcher.provider, subject: dispatcher.subject } },
    });
    // Its first prompt, sent by the dispatcher as itself, through a client without owner routing settings.
    await store.client()._startTurn(delegated.sessionId, "do the work", { sender: dispatcher });
    const input = store.startOf(delegated.sessionId);
    assert.equal(input.ownerTag, OWNER);
    assert.ok(!("delegatedCreation" in input.config), "the record stays in the catalog, out of the session's config");
});

// ─── The orchestration ──────────────────────────────────────────────────────

const PARKED = Symbol("parked");

/**
 * Drive an orchestration handler until it finishes or waits for something
 * the script does not give it. A continue-as-new starts the next execution
 * with the same handler and key-value store, as duroxide does. Every effect
 * is logged.
 *
 * script.turns       runTurn results, in order
 * script.capacity    requestOwnerCapacity answers, in order (default ok)
 * script.queue       messages: { msg, when?(h) } — deliverable once when() holds
 * script.fireTimers  how many long timers may fire when nothing is queued
 * script.hang        activity names that never finish: a race against a cap loses
 * script.check       checkWorkspace answer
 * script.turnHigh    getSessionTurnHigh answers, in order: the session row's highest started turn index (default null)
 *
 * A runTurn or getSessionTurnHigh answer { throws: message } fails its activity: the orchestration gets the error.
 */
function drive(handler, input, script = {}) {
    const kv = new Map(script.kv ?? []);
    const log = [];
    const activities = [];
    const statuses = [];
    const turns = [...(script.turns ?? [])];
    const capacity = [...(script.capacity ?? [])];
    const turnHighs = [...(script.turnHigh ?? [])];
    const queue = (script.queue ?? []).map((e) => (typeof e === "string" || !("msg" in e) ? { msg: e } : e));
    let timersLeft = script.fireTimers ?? 0;
    let now = 1_800_000_000_000;
    let guid = 0;
    const THROWN = Symbol("thrown");
    const thrownOr = (value) => (value && typeof value === "object" && typeof value.throws === "string"
        ? { [THROWN]: new Error(value.throws) } : value);
    const h = {
        count: (name) => activities.filter((a) => a.name === name).length,
        activities,
        log,
        statuses,
        kv,
        timersFired: [],
        cans: [],
    };
    const deliverable = () => queue.findIndex((e) => !e.when || e.when(h));
    const take = () => {
        const ix = deliverable();
        if (ix < 0) return undefined;
        const { msg } = queue.splice(ix, 1)[0];
        return typeof msg === "string" ? msg : JSON.stringify(msg);
    };
    const task = (kind, name, input, sessionId) => {
        const t = { effect: "activity", kind, name, input, ...(sessionId ? { sessionId } : {}) };
        t.withTag = (tag) => { t.tag = tag; return t; };
        return t;
    };
    const ctx = {
        instanceId: `session-${input.sessionId}`,
        traceInfo: () => {},
        traceError: () => {},
        setCustomStatus: (s) => { statuses.push(JSON.parse(s)); log.push(`status ${s}`); },
        getValue: (k) => (kv.has(k) ? kv.get(k) : null),
        setValue: (k, v) => { kv.set(k, v); log.push(`kv ${k}=${v}`); },
        clearValue: (k) => { kv.delete(k); log.push(`kv-clear ${k}`); },
        utcNow: () => ({ effect: "utcNow" }),
        newGuid: () => ({ effect: "newGuid" }),
        scheduleTimer: (ms) => ({ effect: "timer", ms }),
        dequeueEvent: (q) => ({ effect: "dequeue", q }),
        race: (...tasks) => ({ effect: "race", tasks }),
        continueAsNewVersioned: (canInput, version) => ({ effect: "can", input: canInput, version }),
        scheduleActivity: (name, actInput) => task("manager", name, actInput),
        scheduleActivityOnSession: (name, actInput, key) => task("session", name, actInput, key),
    };
    const describe = (e) => {
        if (!e || typeof e !== "object") return String(e);
        if (e.effect === "activity") return `${e.name}@${e.sessionId ?? "-"}#${e.tag ?? "-"} ${JSON.stringify(e.input)}`;
        if (e.effect === "timer") return `timer(${e.ms})`;
        if (e.effect === "race") return `race[${e.tasks.map(describe).join(" | ")}]`;
        if (e.effect === "can") {
            const { sourceOrchestrationVersion, ...rest } = e.input;
            return `can(${e.version}) ${JSON.stringify(rest)}`;
        }
        return e.effect;
    };
    const answer = (a) => {
        activities.push({ name: a.name, tag: a.tag, sessionId: a.sessionId, input: a.input });
        switch (a.name) {
            case "runTurnV4":
            case "runTurnEpochV4":
            case "runTurnV5":
            case "runTurnEpochV5":
            case "runTurnV6":
            case "runTurnEpochV6":
                if (turns.length === 0) throw new Error(`runTurn past the script (${JSON.stringify(a.input.prompt).slice(0, 80)})`);
                return thrownOr(turns.shift());
            case "requestOwnerCapacity":
                return capacity.length > 0 ? capacity.shift() : { decision: "ok" };
            case "getSessionTurnHigh": {
                const next = turnHighs.length > 0 ? turnHighs.shift() : null;
                return thrownOr(next !== null && typeof next === "object" ? next : { turnHigh: next });
            }
            case "checkWorkspace":
                return script.check ?? { ok: true, path: "/work/app" };
            case "getWorkerSessionPolicy":
                return { policy: null, allowedAgentNames: [] };
            case "listChildSessionsV2":
                return "[]";
            case "getOrchestrationStats":
                return { historySizeBytes: 0 };
            case "spawnChildSessionV2":
                return "child-1";
            case "getDescendantSessionIds":
                return [];
            case "releaseWorkspace":
                return { released: true, cancelled: 0 };
            default:
                return undefined;
        }
    };
    let gen = handler(ctx, input);
    let value;
    let failure;
    for (let step = 0; step < 5_000; step += 1) {
        const next = failure ? gen.throw(failure) : gen.next(value);
        failure = undefined;
        if (next.done) return { ...h, done: true, result: next.value };
        const effect = next.value;
        log.push(describe(effect));
        switch (effect?.effect) {
            case "utcNow": value = now; break;
            case "newGuid": value = `guid-${++guid}`; break;
            case "timer": now += effect.ms; value = undefined; break;
            case "can":
                h.cans.push({ input: effect.input, version: effect.version });
                if (h.cans.length > 8) throw new Error("too many continue-as-new");
                gen = handler(ctx, effect.input);
                value = undefined;
                break;
            case "activity":
                value = answer(effect);
                if (value?.[THROWN]) {
                    failure = value[THROWN];
                    value = undefined;
                }
                break;
            case "dequeue": {
                const msg = take();
                if (msg === undefined) return { ...h, parked: "dequeue" };
                value = msg;
                break;
            }
            case "race": {
                const [left, right] = effect.tasks;
                if (left?.effect === "activity" && right?.effect === "timer") {
                    if ((script.hang ?? []).includes(left.name)) {
                        activities.push({ name: left.name, tag: left.tag, sessionId: left.sessionId, input: left.input, lost: true });
                        h.timersFired.push(right.ms);
                        now += right.ms;
                        value = { index: 1 };
                    } else {
                        value = { index: 0, value: answer(left) };
                    }
                    break;
                }
                if (left?.effect === "dequeue" && right?.effect === "timer") {
                    const msg = deliverable() >= 0 ? take() : undefined;
                    if (msg !== undefined) { value = { index: 0, value: msg }; break; }
                    if (right.ms <= 1_000) { now += right.ms; value = { index: 1 }; break; }
                    if (timersLeft > 0) {
                        timersLeft -= 1;
                        h.timersFired.push(right.ms);
                        now += right.ms;
                        value = { index: 1 };
                        break;
                    }
                    return { ...h, parked: `timer(${right.ms})` };
                }
                throw new Error(`unexpected race: ${describe(effect)}`);
            }
            default:
                throw new Error(`unexpected effect: ${describe(effect)}`);
        }
    }
    throw new Error("the orchestration did not stop");
}

/** Turns run so far: runTurnV4 on 1.0.82, runTurnV5 on 1.0.83, runTurnV6 on 1.0.84 and later. */
const turnsOf = (h) => h.count("runTurnV4") + h.count("runTurnV5") + h.count("runTurnV6");
const prompt = (text, extra = {}) => ({ prompt: text, ...extra });
const command = (cmd, args) => ({ type: "cmd", cmd, id: `${cmd}-1`, ...(args ? { args } : {}) });
const ran = (result) => ({ ...result, workspaceAttached: true });
const busy = (worker = "worker-a") => ({
    type: "wait", seconds: 30, reason: "workspace unavailable: WORKSPACE_BUSY", gate: "workspace", code: "WORKSPACE_BUSY", workerNodeId: worker,
});
const baseInput = (extra = {}) => ({
    sessionId: "s-1",
    config: { model: "test:model", workspace: WORKSPACE },
    iteration: 0,
    blobEnabled: true,
    idleTimeout: 1_800,
    inputGracePeriod: 30,
    ...extra,
});

/**
 * A session's life: a WORKSPACE_BUSY refusal twice on one worker (held, then
 * released), a turn that spawns a child and its follow-up, the idle release,
 * a model switch, each followed by continue-as-new, the turn on the new
 * model, a set-workspace command and done.
 */
function lifeOf(handler, extra = {}) {
    return drive(handler, baseInput(extra), {
        queue: [
            prompt("hello", { clientMessageIds: ["m-1"] }),
            { msg: command("set_model", { model: "test:other" }), when: (h) => h.timersFired.includes(1_800_000) },
            {
                msg: command("set_workspace", { expectedRevision: 1, workspace: { root: "repos", folder: "sessions/s-1/other" } }),
                when: (h) => turnsOf(h) >= 5,
            },
            { msg: command("done"), when: (h) => h.count("checkWorkspace") >= 1 },
        ],
        turns: [
            busy(), busy(),
            ran({ type: "spawn_agent", task: "look around" }),
            ran({ type: "completed", content: "spawned" }),
            ran({ type: "completed", content: "on the new model" }),
        ],
        fireTimers: 3,
    });
}

const noWorkspace = (extra = {}) => baseInput({ config: { model: "test:model" }, ...extra });

/**
 * A session without a workspace that a workspace-gate wait holds twice, as an
 * admission hook, a credential resolver or a failed default folder answers,
 * with a turn that runs in between; then a model switch continues it as new.
 */
const twoHolds = (refusal = busy("w1")) => ({
    queue: [
        prompt("first"),
        { msg: prompt("second"), when: (h) => turnsOf(h) >= 2 },
        { msg: command("set_model", { model: "test:other" }), when: (h) => turnsOf(h) >= 3 },
    ],
    turns: [refusal, { type: "completed", content: "ok" }, refusal, { type: "completed", content: "on the new model" }],
    fireTimers: 1,
});

test("without an owner tag or the fast policy, 1.0.1000 yields exactly what frozen 1.0.86 yields", () => {
    const frozen = lifeOf(durableSessionOrchestration_1_0_86);
    const now = lifeOf(durableSessionOrchestration_1_0_1000);
    assert.equal(now.result, "done");
    assert.equal(now.cans.length, 1, "the model switch continued as new");
    assert.deepEqual(now.log, frozen.log);
    assert.equal(now.count("requestOwnerCapacity"), 0);
    assert.ok(now.activities.every((a) => !String(a.tag ?? "").startsWith("owner.")));
    // The scenario covered what it claims.
    const names = now.activities.map((a) => a.name);
    for (const name of ["runTurnV6", "releaseWorkspace", "captureSpawnToolsV1", "spawnChildSessionV2", "checkWorkspace", "destroySession"]) {
        assert.ok(names.includes(name), name);
    }
    assert.deepEqual(now.timersFired, [30_000, 120_000, 1_800_000]);
    // A 1.0.82, 1.0.83, 1.0.85 or 1.0.86 input (none has the new fields) continues into 1.0.1000 as into frozen 1.0.86.
    for (const source of [durableSessionOrchestration_1_0_82, durableSessionOrchestration_1_0_83, durableSessionOrchestration_1_0_85,
        durableSessionOrchestration_1_0_86]) {
        const carried = lifeOf(source).cans[0].input;
        const upgraded = drive(durableSessionOrchestration_1_0_1000, carried, { queue: [command("done")] });
        const control = drive(durableSessionOrchestration_1_0_86, carried, { queue: [command("done")] });
        assert.deepEqual(upgraded.log, control.log);
        assert.equal(upgraded.result, "done");
    }
    // A session without a workspace that a gate wait holds, with a busy
    // refusal or a failed attach (a default folder's): the same yields too.
    for (const refusal of [busy("w1"), { ...busy("w1"), code: "WORKSPACE_ATTACH_FAILED", reason: "workspace unavailable: attach failed" }]) {
        const held = drive(durableSessionOrchestration_1_0_1000, noWorkspace(), twoHolds(refusal));
        assert.deepEqual(held.log, drive(durableSessionOrchestration_1_0_86, noWorkspace(), twoHolds(refusal)).log, refusal.code);
        assert.equal(held.count("runTurnV6"), 4, refusal.code);
    }
});

test("1.0.1001 yields what frozen 1.0.1000 yields for a life without a question, but for the answer protocol each status advertises", () => {
    const advertised = ',"questionAnswerProtocol":"question-answer-v1"';
    const withoutProtocol = (log) => log.map((line) => (line.startsWith("status ") ? line.replace(advertised, "") : line));
    const scenarios = [
        ["untagged", (handler) => lifeOf(handler)],
        ["owner-tagged with the fast policy", (handler) => lifeOf(handler, { ownerTag: OWNER, workspaceBusyFastRelease: true })],
        ["held twice without a workspace", (handler) => drive(handler, noWorkspace(), twoHolds())],
    ];
    for (const [name, run] of scenarios) {
        const frozen = run(durableSessionOrchestration_1_0_1000);
        const latest = run(durableSessionOrchestration_1_0_1001);
        assert.deepEqual(withoutProtocol(latest.log), frozen.log, name);
        assert.ok(latest.statuses.length > 0 && latest.statuses.every((s) => s.questionAnswerProtocol === "question-answer-v1"), name);
        assert.ok(frozen.statuses.every((s) => !("questionAnswerProtocol" in s)), name);
    }
});

test("an owner-tagged session: every session-scoped activity carries the tag, across continue-as-new, and the tag rides the turn input", () => {
    const run = lifeOf(durableSessionOrchestration_1_0_1000, { ownerTag: OWNER, workspaceBusyFastRelease: true });
    assert.equal(run.result, "done");
    assert.equal(run.cans.length, 1);
    for (const can of run.cans) {
        assert.equal(can.input.ownerTag, OWNER);
        assert.equal(can.input.workspaceBusyFastRelease, true);
    }
    const sessionScoped = run.activities.filter((a) => a.sessionId);
    for (const name of ["runTurnV6", "releaseWorkspace", "checkWorkspace", "destroySession"]) {
        assert.ok(sessionScoped.some((a) => a.name === name), name);
    }
    for (const a of sessionScoped) assert.equal(a.tag, OWNER, a.name);
    const turns = run.activities.filter((a) => a.name === "runTurnV6");
    assert.equal(turns.length, 5);
    for (const turn of turns) {
        assert.equal(turn.input.ownerTag, OWNER);
        assert.equal(turn.input.workspaceBusyFastRelease, true);
    }
    // Manager activities keep their own routing.
    for (const a of run.activities.filter((x) => !x.sessionId)) assert.notEqual(a.tag, OWNER, a.name);
    const spawn = run.activities.find((a) => a.name === "spawnChildSessionV2");
    assert.equal(spawn.tag, AGENT_HANDOFF_CAPABILITY);
    assert.equal(spawn.input.ownerTag, OWNER);
    assert.equal(spawn.input.workspaceBusyFastRelease, true);
});

test("one capacity request before each turn, tagged for workers with a requester, and before a set-workspace check", () => {
    const run = lifeOf(durableSessionOrchestration_1_0_1000, { ownerTag: OWNER });
    const order = run.activities.map((a) => a.name)
        .filter((n) => ["requestOwnerCapacity", "runTurnV6", "checkWorkspace"].includes(n));
    assert.deepEqual(order, [
        ...Array.from({ length: 5 }, () => ["requestOwnerCapacity", "runTurnV6"]).flat(),
        "requestOwnerCapacity", "checkWorkspace",
    ]);
    for (const a of run.activities.filter((x) => x.name === "requestOwnerCapacity")) {
        assert.equal(a.tag, OWNER_CAPACITY_CAPABILITY);
        assert.deepEqual(a.input, { sessionId: "s-1", ownerTag: OWNER });
    }
});

test("a deny ends the turn without a retry and takes no turn index; the next prompt asks again", () => {
    const run = drive(durableSessionOrchestration_1_0_1000, baseInput({ ownerTag: OWNER }), {
        queue: [prompt("first"), { msg: prompt("second"), when: (h) => h.count("requestOwnerCapacity") >= 1 }],
        capacity: [{ decision: "deny", message: "This owner has no capacity." }],
        turns: [ran({ type: "completed", content: "ok" })],
    });
    assert.equal(run.count("requestOwnerCapacity"), 2);
    const turns = run.activities.filter((a) => a.name === "runTurnV6");
    assert.equal(turns.length, 1);
    assert.match(turns[0].input.prompt, /second/);
    assert.equal(turns[0].input.turnIndex, 0, "the refused turn took no index");
    const cms = run.activities.find((a) => a.name === "updateCmsState");
    assert.deepEqual([cms.input.state, cms.input.lastError, cms.input.closeControls], ["error", "This owner has no capacity.", true]);
    assert.ok(run.statuses.some((s) => s.status === "error" && s.nonRetryable === true && s.error === "This owner has no capacity."));
});

test("a deny: the status names the refusal's response before the catalog shows the error; other non-retryable failures keep 1.0.86's order", () => {
    // The last status and the latest response when the catalog's error write
    // is scheduled: a client that sees the error and then syncs its response
    // cursor from the status reads at least this status.
    const atCatalogError = (run) => {
        const at = run.log.findIndex((line) => line.startsWith("updateCmsState@") && line.includes('"state":"error"'));
        assert.ok(at > 0, "the catalog's error write");
        const before = run.log.slice(0, at);
        return {
            status: JSON.parse(before.filter((line) => line.startsWith("status ")).at(-1).slice("status ".length)),
            latest: JSON.parse(before.filter((line) => line.startsWith("kv response.latest=")).at(-1).slice("kv response.latest=".length)),
        };
    };
    const denied = drive(durableSessionOrchestration_1_0_1000, baseInput({ ownerTag: OWNER }), {
        queue: [prompt("first")],
        capacity: [{ decision: "deny", message: "This owner has no capacity." }],
    });
    const { status, latest } = atCatalogError(denied);
    assert.deepEqual([latest.type, latest.content], ["error", "This owner has no capacity."]);
    assert.equal(status.responseVersion, latest.version, "the status names the refusal's response");
    assert.deepEqual([status.status, status.error, status.retriesExhausted, status.nonRetryable], ["error", "This owner has no capacity.", true, true]);

    // An untagged session's non-retryable failure, such as an admission
    // hook's deny, yields exactly what frozen 1.0.86 yields.
    const refusal = sessionAdmissionTurnResult({ decision: "deny", message: "no drive is leased here" }, { workerNodeId: "w1", orchestrationVersion: "1.0.1000" });
    assert.equal(refusal.retryable, false);
    const script = () => ({ queue: [prompt("first")], turns: [refusal] });
    const untagged = drive(durableSessionOrchestration_1_0_1000, noWorkspace(), script());
    assert.deepEqual(untagged.log, drive(durableSessionOrchestration_1_0_86, noWorkspace(), script()).log);
    assert.equal(atCatalogError(untagged).latest.content, "Session admission denied this turn: no drive is leased here");
});

test("a busy answer holds the prompt on the busy timer without a turn, and a done command completes within the release cap", () => {
    const run = drive(durableSessionOrchestration_1_0_1000, baseInput({ ownerTag: OWNER }), {
        queue: [prompt("hello", { clientMessageIds: ["m-1"] }), { msg: command("done"), when: (h) => h.count("requestOwnerCapacity") >= 1 }],
        capacity: [{ decision: "busy", retryAfterMs: 45_000, message: "The owner's workers are starting." }],
        hang: ["destroySession"],
    });
    assert.equal(run.done, true);
    assert.equal(run.result, "done");
    assert.equal(run.count("runTurnV6"), 0);
    const held = run.activities.find((a) => a.name === "recordSessionEvent" && a.input.events[0].eventType === "user.message");
    assert.equal(held.input.events[0].data.content, "hello");
    assert.equal(held.input.events[0].data.workspaceQueued, true);
    assert.ok(run.statuses.some((s) => s.status === "waiting" && s.gate === "workspace" && s.waitSeconds === 45));
    assert.ok(run.activities.some((a) => a.name === "updateCmsState" && a.input.state === "waiting" && a.input.waitReason === "The owner's workers are starting."));
    // The destroy found no worker of the owner: the cap ended the wait.
    assert.deepEqual(run.timersFired, [WORKSPACE_RELEASE_CAP_MS]);
    assert.ok(run.activities.some((a) => a.name === "destroySession" && a.lost && a.tag === OWNER));
});

test("a busy answer under the fast policy releases the worker at once, under the release cap, and asks again when the timer fires", () => {
    const run = drive(durableSessionOrchestration_1_0_1000, baseInput({ ownerTag: OWNER, workspaceBusyFastRelease: true }), {
        queue: [prompt("hello")],
        capacity: [{ decision: "busy" }],
        turns: [ran({ type: "completed", content: "ok" })],
        fireTimers: 1,
        hang: ["releaseWorkspace"],
    });
    assert.deepEqual(run.activities.map((a) => a.name).filter((n) => ["requestOwnerCapacity", "releaseWorkspace", "runTurnV6"].includes(n)),
        ["requestOwnerCapacity", "releaseWorkspace", "requestOwnerCapacity", "runTurnV6"]);
    assert.deepEqual(run.timersFired.slice(0, 2), [WORKSPACE_RELEASE_CAP_MS, 10_000]);
    const turn = run.activities.find((a) => a.name === "runTurnV6");
    assert.equal(turn.sessionId, "guid-1", "the turn runs under the affinity key the release made");
    assert.deepEqual(turn.input.stashedPrompts, ["hello"]);
});

test("a requester that does not answer: busy CAPACITY_UNAVAILABLE keeps the worker, even under the fast policy", () => {
    const run = drive(durableSessionOrchestration_1_0_1000, baseInput({ ownerTag: OWNER, workspaceBusyFastRelease: true }), {
        queue: [prompt("hello"), { msg: command("done"), when: (h) => h.count("requestOwnerCapacity") >= 1 }],
        capacity: [{ decision: "busy", code: CAPACITY_UNAVAILABLE, retryAfterMs: 60_000, message: "no answer" }],
    });
    assert.equal(run.result, "done");
    assert.equal(run.count("releaseWorkspace"), 0);
    assert.ok(!run.log.includes("newGuid"), "the affinity key did not rotate");
    assert.ok(run.statuses.some((s) => s.status === "waiting" && s.waitSeconds === 60 && s.workspaceCode === CAPACITY_UNAVAILABLE));
    const destroy = run.activities.find((a) => a.name === "destroySession");
    assert.equal(destroy.sessionId, "s-1");
});

test("an unanswered capacity request always waits its retryAfterMs, a minute, before or after busy answers, and leaves the step and the failure count", () => {
    const silent = { decision: "busy", code: CAPACITY_UNAVAILABLE, retryAfterMs: 60_000, message: "no answer" };
    const counted = { decision: "busy", retryAfterMs: 1_000, message: "The owner's VM is starting." };
    const released = (run) => run.log.filter((line) => line.includes('"eventType":"session.affinity_released"')).length;
    const held = (extra, capacity) => drive(durableSessionOrchestration_1_0_1000, baseInput({ ownerTag: OWNER, ...extra }), {
        queue: [prompt("hello")],
        capacity,
        turns: [ran({ type: "completed", content: "ok" })],
        fireTimers: capacity.length,
    });
    // Each policy's first three WORKSPACE_BUSY steps, and whether each busy answer releases the worker.
    for (const [extra, steps, releasesEach] of [[{}, [30_000, 120_000, 300_000], false], [{ workspaceBusyFastRelease: true }, [10_000, 20_000, 60_000], true]]) {
        const what = JSON.stringify(extra);
        // Before any busy answer.
        const before = held(extra, [silent, silent, silent]);
        assert.deepEqual(before.timersFired, [60_000, 60_000, 60_000], what);
        assert.equal(released(before), 0, what);
        const turn = before.activities.find((a) => a.name === "runTurnV6");
        assert.equal(turn.sessionId, "s-1", `${what}: the turn runs under the session's first affinity key`);
        assert.deepEqual(turn.input.stashedPrompts, ["hello"]);
        // After two busy answers: a minute each, and the next busy answer
        // takes the step the second one left.
        const after = held(extra, [counted, counted, silent, silent, counted]);
        assert.deepEqual(after.timersFired, [steps[0], steps[1], 60_000, 60_000, steps[2]], what);
        assert.equal(released(after), releasesEach ? 3 : 0, `${what}: only the busy answers release`);
        assert.equal(after.count("requestOwnerCapacity"), 6);
        assert.equal(after.count("runTurnV6"), 1);
    }
    // The failure count rides through too: a refusal of the turn on w1, an
    // unanswered request, then another refusal there, two in a row, release w1.
    const refusedTwice = drive(durableSessionOrchestration_1_0_1000, baseInput({ ownerTag: OWNER }), {
        queue: [prompt("hello")],
        capacity: [{ decision: "ok" }, silent, { decision: "ok" }],
        turns: [busy("w1"), busy("w1"), ran({ type: "completed", content: "ok" })],
        fireTimers: 3,
    });
    assert.deepEqual(refusedTwice.timersFired, [30_000, 60_000, 120_000]);
    assert.equal(released(refusedTwice), 1);
});

// ─── Issue 513 at the capacity gate (1.0.1002) ───────────────────────────────
//
// A session's opening prompt (a bootstrap prompt with a sender, such as a spawn's task) is recorded once: by the
// worker's turn start, or by the hold path when a gate holds it (docs/formal/session-orchestration/OpeningPrompt.tla).
// The hold path writes the record only when the refused attempt says that none exists. A worker's gate says it in its
// result (session-proxy.ts withOpeningRecord). The capacity gate refuses in the orchestration, before any turn, so it
// says the same itself: the bit an earlier attempt's result gave (promptRecorded), or the session row's highest
// started turn reaching this turn index, which an earlier attempt that threw after its turn start leaves.

const KICKOFF = "Review the schema for races.";
const SPAWN_SENDER = { kind: "agent", sessionId: "mgr-1", display: "agent-manager · task" };
const kickoff = () => prompt(KICKOFF, { bootstrap: true, sender: SPAWN_SENDER });
const ownerChild = () => noWorkspace({ ownerTag: OWNER, parentSessionId: "mgr-1", nestingLevel: 1 });
const ownerBusy = { decision: "busy", retryAfterMs: 45_000, message: "The owner's workers are starting." };
const workerLost = { throws: "The worker that ran the turn was lost." };
/** The records of the kickoff that the orchestration wrote itself (the hold path's). */
const kickoffRecords = (run) => run.activities.filter((a) => a.name === "recordSessionEvent")
    .flatMap((a) => a.input.events).filter((e) => e.eventType === "user.message" && e.data?.content === KICKOFF).map((e) => e.data);
const turnInputs = (run) => run.activities.filter((a) => a.name === "runTurnV6").map((a) => a.input);

test("issue 513: a busy answer holds a kickoff whose earlier attempt started its turn and threw, without a second record", () => {
    // Attempt 1 ran on the owner's worker: its turn start recorded the kickoff, then that worker was lost. The retry
    // finds no capacity, and the turn the timer then runs gives the held kickoff to the model.
    const run = drive(durableSessionOrchestration_1_0_1002, ownerChild(), {
        queue: [kickoff()],
        capacity: [{ decision: "ok" }, ownerBusy],
        turns: [workerLost, { type: "completed", content: "reviewed" }],
        turnHigh: [0],
        fireTimers: 1,
    });
    assert.deepEqual(kickoffRecords(run), [], "the record that turn start wrote stays the only one");
    assert.deepEqual(run.activities.filter((a) => a.name === "getSessionTurnHigh").map((a) => [a.input, a.tag]),
        [[{ sessionId: "s-1" }, undefined]], "one read of the session row, on any worker");
    const [first, held] = turnInputs(run);
    assert.deepEqual([first.prompt, first.bootstrap, first.turnIndex], [KICKOFF, true, 0]);
    assert.deepEqual(held.stashedPrompts, [KICKOFF], "the held kickoff reaches the model");
});

test("issue 513: a busy answer holds a kickoff that no turn start recorded, and records it once", () => {
    // Attempt 1 threw before its turn start (null: the row has no started turn; -1: none at this index).
    for (const turnHigh of [null, -1]) {
        const run = drive(durableSessionOrchestration_1_0_1002, ownerChild(), {
            queue: [kickoff()],
            capacity: [{ decision: "ok" }, ownerBusy],
            turns: [workerLost, { type: "completed", content: "reviewed" }],
            turnHigh: [turnHigh],
            fireTimers: 1,
        });
        assert.deepEqual(kickoffRecords(run), [{ content: KICKOFF, workspaceQueued: true, sender: SPAWN_SENDER, bootstrap: true }], String(turnHigh));
        assert.deepEqual(turnInputs(run)[1].stashedPrompts, [KICKOFF], String(turnHigh));
    }
});

test("issue 513: a busy answer holds a kickoff whose earlier attempt returned that the record exists, without a read or a record", () => {
    const run = drive(durableSessionOrchestration_1_0_1002, ownerChild(), {
        queue: [kickoff()],
        capacity: [{ decision: "ok" }, ownerBusy],
        turns: [{ type: "error", message: "The model run failed.", promptRecorded: true }],
    });
    assert.equal(run.count("runTurnV6"), 1);
    assert.deepEqual(kickoffRecords(run), []);
    assert.equal(run.count("getSessionTurnHigh"), 0, "the bit says it");
    assert.ok(run.statuses.some((s) => s.status === "waiting" && s.gate === "workspace" && s.waitSeconds === 45));
});

test("issue 513: a session row that can't be read fails the held attempt as a thrown one: it is retried at its turn index, and nothing is recorded", () => {
    const run = drive(durableSessionOrchestration_1_0_1002, ownerChild(), {
        queue: [kickoff()],
        capacity: [{ decision: "ok" }, ownerBusy, { decision: "ok" }],
        turns: [workerLost, { type: "completed", content: "reviewed" }],
        turnHigh: [{ throws: "connection refused" }],
    });
    assert.deepEqual(kickoffRecords(run), [], "no guess");
    assert.equal(run.count("getSessionTurnHigh"), 1);
    const [first, retry] = turnInputs(run);
    assert.deepEqual([retry.prompt, retry.bootstrap, retry.turnIndex, retry.retryCount], [KICKOFF, true, first.turnIndex, 2]);
    assert.ok(first.snapshot.turnKey);
    assert.equal(retry.snapshot.turnKey, first.snapshot.turnKey, "a thrown attempt's retry: it sends that attempt's key");
    assert.ok(!("promptRecorded" in retry), "the retry's turn start decides");
    assert.ok(!("stashedPrompts" in retry), "nothing was held");
});

test("issue 513: a busy answer reads no session row for a prompt that opens nothing", () => {
    const run = drive(durableSessionOrchestration_1_0_1002, ownerChild(), {
        queue: [prompt("hello", { clientMessageIds: ["m-1"] })],
        capacity: [ownerBusy],
    });
    assert.equal(run.count("getSessionTurnHigh"), 0);
    const held = run.activities.find((a) => a.name === "recordSessionEvent" && a.input.events[0].eventType === "user.message");
    assert.deepEqual([held.input.events[0].data.content, held.input.events[0].data.workspaceQueued], ["hello", true]);
});

test("issue 513: a busy answer reads no session row for a turn of machinery alone, with a sender too, as a worker reads none", () => {
    const run = drive(durableSessionOrchestration_1_0_1002, ownerChild(), {
        queue: [prompt("[SYSTEM: The manager asks for a status.]", { bootstrap: true, sender: SPAWN_SENDER })],
        capacity: [ownerBusy],
    });
    assert.equal(run.count("requestOwnerCapacity"), 1);
    assert.equal(run.count("getSessionTurnHigh"), 0);
    assert.ok(run.statuses.some((s) => s.status === "waiting" && s.gate === "workspace"));
});

test("the fast busy policy: the first WORKSPACE_BUSY refusal releases the worker and retries follow 10 s, 20 s, 1 min, 3 min", () => {
    const refusals = [busy("w1"), busy("w2"), busy("w2"), busy("w3")];
    const fast = drive(durableSessionOrchestration_1_0_1000, baseInput({ workspaceBusyFastRelease: true }), {
        queue: [prompt("hello")], turns: [...refusals, ran({ type: "completed", content: "ok" })], fireTimers: 4,
    });
    assert.deepEqual(fast.timersFired, [10_000, 20_000, 60_000, 180_000]);
    assert.equal(fast.count("releaseWorkspace"), 4, "every refusal released the worker");
    // Today's policy for the same refusals: release after two in a row on one worker.
    const today = drive(durableSessionOrchestration_1_0_1000, baseInput(), {
        queue: [prompt("hello")], turns: [...refusals, ran({ type: "completed", content: "ok" })], fireTimers: 4,
    });
    assert.deepEqual(today.timersFired, [30_000, 120_000, 300_000, 900_000]);
    assert.equal(today.count("releaseWorkspace"), 1);
    // A refusal with another code keeps today's schedule under the fast policy.
    const missing = drive(durableSessionOrchestration_1_0_1000, baseInput({ workspaceBusyFastRelease: true }), {
        queue: [prompt("hello")], turns: [{ ...busy("w1"), code: "WORKSPACE_FOLDER_MISSING" }, ran({ type: "completed", content: "ok" })], fireTimers: 1,
    });
    assert.deepEqual(missing.timersFired, [30_000]);
    assert.equal(missing.count("releaseWorkspace"), 0);
});

test("a gate-held session without a workspace: untagged it escalates exactly as on 1.0.86 (and 1.0.85 and 1.0.83); tagged or flagged it starts the schedule again after a turn runs", () => {
    // What happened before the model switch continued as new.
    const beforeSwitch = (run) => run.log.slice(0, run.log.findIndex((line) => line.startsWith("can(")));
    const holds = (run) => beforeSwitch(run).filter((line) => line.startsWith("status ")).map((line) => JSON.parse(line.slice(7)))
        .filter((s) => s.status === "waiting" && s.gate === "workspace").map((s) => s.waitSeconds);
    const released = (run) => beforeSwitch(run).filter((line) => line.includes('"eventType":"session.affinity_released"')).length;

    // Untagged and without the fast policy, 1.0.1000 is 1.0.86: the second
    // hold takes the next step, and the second refusal on the worker releases it.
    const untagged = drive(durableSessionOrchestration_1_0_1000, noWorkspace(), twoHolds());
    assert.deepEqual(untagged.log, drive(durableSessionOrchestration_1_0_86, noWorkspace(), twoHolds()).log);
    for (const handler of [durableSessionOrchestration_1_0_82, durableSessionOrchestration_1_0_83, durableSessionOrchestration_1_0_85,
        durableSessionOrchestration_1_0_86, durableSessionOrchestration_1_0_1000]) {
        const run = drive(handler, noWorkspace(), twoHolds());
        assert.deepEqual(holds(run), [30, 120]);
        assert.equal(released(run), 1);
        assert.deepEqual(run.cans[0].input.workspaceRetry, { step: 2, failures: { workerNodeId: "w1", count: 2 } });
    }

    // With an owner tag or the fast policy, the turn that ran ended the hold:
    // the second starts at the schedule's first step, with one failure on the worker.
    for (const [extra, expected, releases] of [
        [{ ownerTag: OWNER }, [30, 30], 0],
        [{ workspaceBusyFastRelease: true }, [10, 10], 2],
        [{ ownerTag: OWNER, workspaceBusyFastRelease: true }, [10, 10], 2],
    ]) {
        const what = JSON.stringify(extra);
        const run = drive(durableSessionOrchestration_1_0_1000, noWorkspace(extra), twoHolds());
        assert.equal(run.count("runTurnV6"), 4, what);
        assert.deepEqual(holds(run), expected, `${what}: the second hold starts at step 0`);
        assert.equal(released(run), releases, what);
        assert.deepEqual(run.cans[0].input.workspaceRetry, { step: 1, failures: { workerNodeId: "w1", count: 1 } }, what);
        assert.ok(!run.activities.some((a) => a.name === "recordSessionEvent" && a.input.events[0].eventType === "session.workspace_available"));
    }

    // A continue-as-new after the turn that ran: untagged, it carries the hold
    // as 1.0.82, 1.0.83, 1.0.85 and 1.0.86 do; tagged or flagged, it carries none.
    const idleSwitch = {
        queue: [prompt("first"), { msg: command("set_model", { model: "test:other" }), when: (h) => turnsOf(h) >= 2 }],
        turns: [busy("w1"), { type: "completed", content: "ok" }, { type: "completed", content: "on the new model" }],
        fireTimers: 1,
    };
    for (const handler of [durableSessionOrchestration_1_0_82, durableSessionOrchestration_1_0_83, durableSessionOrchestration_1_0_85,
        durableSessionOrchestration_1_0_86, durableSessionOrchestration_1_0_1000]) {
        const carried = drive(handler, noWorkspace(), idleSwitch).cans[0].input;
        assert.deepEqual(carried.workspaceStatus, { state: "unavailable", code: "WORKSPACE_BUSY" });
        assert.deepEqual(carried.workspaceRetry, { step: 1, failures: { workerNodeId: "w1", count: 1 } });
    }
    for (const extra of [{ ownerTag: OWNER }, { workspaceBusyFastRelease: true }]) {
        const carried = drive(durableSessionOrchestration_1_0_1000, noWorkspace(extra), idleSwitch).cans[0].input;
        assert.ok(!("workspaceStatus" in carried) && !("workspaceRetry" in carried), JSON.stringify(extra));
        assert.equal(carried.retryCount, 0);
    }
});

test("the admission hook's and the credential resolver's busy answers hold like a busy workspace; a tagged or flagged session starts over after a turn runs", () => {
    const admission = sessionAdmissionTurnResult({ decision: "busy", message: "the owner's disk is in use" }, { workerNodeId: "w1", orchestrationVersion: "1.0.1000" });
    const credential = personalCredentialTurnResult(new PersonalCredentialError("busy", "github", "the secret store is busy"), "w1", "1.0.1000");
    for (const refusal of [admission, credential]) {
        assert.deepEqual([refusal.type, refusal.gate, refusal.code, refusal.workerNodeId], ["wait", "workspace", "WORKSPACE_BUSY", "w1"]);
        // Untagged and without the fast policy, the second hold escalates, as on 1.0.86.
        for (const [extra, expected] of [[{}, [30, 120]], [{ ownerTag: OWNER }, [30, 30]], [{ workspaceBusyFastRelease: true }, [10, 10]]]) {
            const run = drive(durableSessionOrchestration_1_0_1000, noWorkspace(extra), {
                queue: [prompt("first"), { msg: prompt("second"), when: (h) => turnsOf(h) >= 2 }],
                turns: [refusal, { type: "completed", content: "ok" }, refusal, { type: "completed", content: "ok" }],
                fireTimers: 2,
            });
            assert.equal(run.count("runTurnV6"), 4, refusal.reason);
            const holds = run.log.filter((line) => line.startsWith("status ")).map((line) => JSON.parse(line.slice(7)))
                .filter((s) => s.status === "waiting" && s.gate === "workspace").map((s) => s.waitSeconds);
            assert.deepEqual(holds, expected, `${refusal.reason} ${JSON.stringify(extra)}`);
        }
    }
});

test("a set-workspace command of an owner-tagged session: deny, busy and the cap answer it and keep the workspace", () => {
    const set = command("set_workspace", { expectedRevision: 1, workspace: { root: "repos", folder: "other" } });
    const answerOf = (run) => JSON.parse(run.kv.get("command.response.set_workspace-1"));
    const deny = drive(durableSessionOrchestration_1_0_1000, baseInput({ ownerTag: OWNER, workspaceRevision: 1 }), {
        queue: [set], capacity: [{ decision: "deny", message: "no capacity" }],
    });
    assert.equal(answerOf(deny).error, "CAPACITY_DENIED: no capacity");
    assert.equal(deny.count("checkWorkspace"), 0);
    const busyAnswer = drive(durableSessionOrchestration_1_0_1000, baseInput({ ownerTag: OWNER, workspaceRevision: 1 }), {
        queue: [set], capacity: [{ decision: "busy", retryAfterMs: 30_000 }],
    });
    assert.match(answerOf(busyAnswer).error, /^WORKSPACE_BUSY: /);
    assert.equal(answerOf(busyAnswer).result.retryAfterMs, 30_000);
    const capped = drive(durableSessionOrchestration_1_0_1000, baseInput({ ownerTag: OWNER, workspaceRevision: 1 }), {
        queue: [set, { msg: command("done"), when: (h) => h.count("checkWorkspace") >= 1 }], hang: ["checkWorkspace", "destroySession"],
    });
    assert.match(answerOf(capped).error, /^WORKSPACE_BUSY: the workspace check did not finish within 20 minutes/);
    assert.deepEqual(capped.timersFired, [WORKSPACE_CHECK_CAP_MS, WORKSPACE_RELEASE_CAP_MS]);
    assert.equal(capped.result, "done");
    for (const run of [deny, busyAnswer, capped]) {
        assert.equal(answerOf(run).result.revision, 1, "the workspace was kept");
        assert.ok(!run.activities.some((a) => a.name === "recordSessionEvent" && a.input.events[0].eventType === "session.workspace_changed"));
    }
});

test("complete, cancel and delete of an idle owner-tagged session finish when no worker declares the owner's tag", () => {
    for (const cmd of ["done", "cancel", "delete"]) {
        const run = drive(durableSessionOrchestration_1_0_1000, baseInput({ ownerTag: OWNER }), {
            queue: [command(cmd)], hang: ["destroySession"],
        });
        assert.equal(run.done, true, cmd);
        assert.equal(run.result, { done: "done", cancel: "cancelled", delete: "deleted" }[cmd]);
        assert.deepEqual(run.timersFired, [WORKSPACE_RELEASE_CAP_MS], cmd);
        assert.equal(JSON.parse(run.kv.get(`command.response.${cmd}-1`)).result.ok, true, cmd);
        if (cmd === "delete") assert.ok(run.activities.some((a) => a.name === "deleteSession" && a.input.sessionId === "s-1"));
    }
    // When the owner's worker holds the session, the destroy wins the race at once.
    const held = drive(durableSessionOrchestration_1_0_1000, baseInput({ ownerTag: OWNER }), { queue: [command("done")] });
    assert.deepEqual(held.timersFired, []);
    assert.ok(held.activities.some((a) => a.name === "destroySession" && !a.lost));
});

test("a system session and a system child never get the tag", () => {
    const system = drive(durableSessionOrchestration_1_0_1000, baseInput({ ownerTag: OWNER, isSystem: true, config: { model: "test:model" } }), {
        queue: [prompt("hello")], turns: [{ type: "completed", content: "ok" }],
    });
    assert.equal(system.count("requestOwnerCapacity"), 0);
    assert.ok(system.activities.every((a) => a.tag !== OWNER));
    assert.ok(!("ownerTag" in system.activities.find((a) => a.name === "runTurnV6").input));
});
