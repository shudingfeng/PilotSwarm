/**
 * Scripted lives of a durable session orchestration handler, for replay checks of frozen versions.
 *
 * drive() runs a handler with a scripted context in which every effect is a plain descriptor, and logs each effect it
 * yields in order: activities (name, session key, tag, input), timers, races, custom statuses, key-value writes and
 * continue-as-new inputs. A frozen copy replays the histories its version recorded when it yields the same effects in
 * the same order, so a digest of the log taken from one build can be checked against another. The continue-as-new
 * target is left out of the log: duroxide records only the continue-as-new input, and a frozen copy continues as new
 * to whatever the latest version then is.
 *
 * The handler brings its own shared modules (the session proxy among them), so the log is what that build schedules.
 * This file imports nothing from the SDK, so the same lives can run against another build's handler.
 */
import { createHash } from "node:crypto";

export const OWNER = "owner.0b7c6f53-4d3e-4c0f-9f4e-2f6c1f0a9d11";
export const WORKSPACE = { schema: 1, root: "repos", folder: "sessions/s-1/app" };

/**
 * Drive a handler until it finishes or waits for something the script does not give it. A continue-as-new starts the
 * next execution with the same handler and key-value store, as duroxide does.
 *
 * script.turns       runTurn results, in order
 * script.capacity    requestOwnerCapacity answers, in order (default ok)
 * script.queue       messages: { msg, when?(h) }, each deliverable once when() holds
 * script.fireTimers  how many long timers may fire when nothing is queued
 * script.check       checkWorkspace answer
 */
export function drive(handler, input, script = {}) {
    const kv = new Map(script.kv ?? []);
    const log = [];
    const activities = [];
    const statuses = [];
    const turns = [...(script.turns ?? [])];
    const capacity = [...(script.capacity ?? [])];
    const queue = (script.queue ?? []).map((e) => (typeof e === "string" || !("msg" in e) ? { msg: e } : e));
    let timersLeft = script.fireTimers ?? 0;
    let now = 1_800_000_000_000;
    let guid = 0;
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
        return typeof msg === "string" ? msg : JSON.stringify(typeof msg === "function" ? msg(h) : msg);
    };
    const task = (kind, name, actInput, sessionId) => {
        const t = { effect: "activity", kind, name, input: actInput, ...(sessionId ? { sessionId } : {}) };
        t.withTag = (tag) => { t.tag = tag; return t; };
        return t;
    };
    const ctx = {
        instanceId: `session-${input.sessionId}`,
        traceInfo: () => {},
        traceWarn: () => {},
        traceError: () => {},
        setCustomStatus: (s) => { statuses.push(JSON.parse(s)); log.push(`status ${s}`); },
        getValue: (k) => (kv.has(k) ? kv.get(k) : null),
        getKvLength: () => kv.size,
        setValue: (k, v) => { kv.set(k, v); log.push(`kv ${k}=${v}`); },
        clearValue: (k) => { kv.delete(k); log.push(`kv-clear ${k}`); },
        getValueFromInstance: (instanceId, key) => ({ effect: "readInstance", instanceId, key }),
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
        if (e.effect === "readInstance") return `read ${e.instanceId} ${e.key}`;
        if (e.effect === "can") {
            const { sourceOrchestrationVersion: _source, ...rest } = e.input;
            return `can ${JSON.stringify(rest)}`;
        }
        if (e.effect === "dequeue") return `dequeue ${e.q}`;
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
                return turns.shift();
            case "requestOwnerCapacity":
                return capacity.length > 0 ? capacity.shift() : { decision: "ok" };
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
    for (let step = 0; step < 5_000; step += 1) {
        const next = gen.next(value);
        if (next.done) return { ...h, done: true, result: next.value };
        const effect = next.value;
        log.push(describe(effect));
        switch (effect?.effect) {
            case "utcNow": value = now; break;
            case "newGuid": value = `guid-${++guid}`; break;
            case "timer": now += effect.ms; value = undefined; break;
            case "readInstance": value = kv.has(effect.key) ? kv.get(effect.key) : null; break;
            case "can":
                h.cans.push({ input: effect.input, version: effect.version });
                if (h.cans.length > 8) throw new Error("too many continue-as-new");
                gen = handler(ctx, effect.input);
                value = undefined;
                break;
            case "activity": value = answer(effect); break;
            case "dequeue": {
                const msg = take();
                if (msg === undefined) return { ...h, parked: "dequeue" };
                value = msg;
                break;
            }
            case "race": {
                const [left, right] = effect.tasks;
                if (left?.effect === "activity" && right?.effect === "timer") {
                    value = { index: 0, value: answer(left) };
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
const noWorkspace = (extra = {}) => baseInput({ config: { model: "test:model" }, ...extra });
/** Turns run so far: runTurnV4 on 1.0.82, runTurnV5 on 1.0.83, runTurnV6 on 1.0.84 and later. */
export const turnsOf = (h) => h.count("runTurnV4") + h.count("runTurnV5") + h.count("runTurnV6");

/**
 * A workspace session's life: a WORKSPACE_BUSY refusal twice on one worker (held, then released), a turn that spawns a
 * child and its follow-up, the idle release, a model switch, each followed by continue-as-new, the turn on the new
 * model, a set-workspace command and done.
 */
const workspaceLife = (extra = {}) => [baseInput(extra), {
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
}];

/** A session without a workspace that a workspace-gate wait holds twice, with a turn between; then a model switch. */
const heldTwice = () => [noWorkspace(), {
    queue: [
        prompt("first"),
        { msg: prompt("second"), when: (h) => turnsOf(h) >= 2 },
        { msg: command("set_model", { model: "test:other" }), when: (h) => turnsOf(h) >= 3 },
    ],
    turns: [busy("w1"), { type: "completed", content: "ok" }, busy("w1"), { type: "completed", content: "on the new model" }],
    fireTimers: 1,
}];

/**
 * A question and its conditional answer: a turn asks, an answer_question command names the question as the status
 * published it, the accepted answer runs as the next turn, then done. Only versions with the answer protocol (this
 * fork's 1.0.1001 and later) run it.
 */
const answeredQuestion = () => {
    const asked = (h) => h.statuses.findLast((s) => typeof s.questionOccurrenceId === "string");
    return [noWorkspace(), {
        queue: [
            prompt("pick a color", { clientMessageIds: ["m-1"] }),
            {
                msg: (h) => {
                    const status = asked(h);
                    const request = {
                        requestId: "answer-1",
                        expectedQuestion: { question: "which color?", occurrenceId: status.questionOccurrenceId },
                        answer: "blue",
                    };
                    return { type: "cmd", cmd: "answer_question", id: request.requestId, args: { request } };
                },
                when: (h) => asked(h) !== undefined,
            },
            { msg: command("done"), when: (h) => turnsOf(h) >= 2 },
        ],
        turns: [
            { type: "input_required", question: "which color?", choices: ["blue", "red"] },
            { type: "completed", content: "blue it is" },
        ],
    }];
};

/**
 * A child's turn that fails until its retries run out (upstream's 1.0.88 changed what the exhaustion schedules: the
 * error state, the session.error event and the parent's notice).
 */
const exhaustedRetries = () => [noWorkspace({ parentSessionId: "parent-1", nestingLevel: 1 }), {
    queue: [prompt("work", { clientMessageIds: ["m-1"] })],
    turns: [1, 2, 3, 4].map(() => ({ type: "error", message: "provider melted (HTTP 503)" })),
    fireTimers: 4,
}];

/** The lives, by name: each is [input, script]. */
export const REPLAY_LIVES = {
    "a workspace session": () => workspaceLife(),
    "an owner-tagged workspace session with the fast policy": () => workspaceLife({ ownerTag: OWNER, workspaceBusyFastRelease: true }),
    "a session without a workspace held twice": heldTwice,
    "a child whose retries run out": exhaustedRetries,
};

/** The lives of versions with the conditional answer protocol. */
export const ANSWER_LIVES = {
    ...REPLAY_LIVES,
    "a question answered through answer_question": answeredQuestion,
};

/** Run one life on a handler and digest everything it yielded, its result and where it stopped. */
export function replayDigest(handler, life) {
    const [input, script] = life();
    const h = drive(handler, input, script);
    return createHash("sha256").update(JSON.stringify([h.log, h.result ?? null, h.parked ?? null])).digest("hex");
}
