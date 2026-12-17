/**
 * Freezing this fork's 1.0.1000 and opening its 1.0.1001 (conditional question answers).
 *
 * 1.0.1001 changes what a session yields: a turn that asks a question records one more
 * ctx.newGuid() (the question's occurrence token) and writes it into the latest response and the
 * published status, every status advertises the answer protocol, and an answer_question command
 * or a conditional answer in the FIFO reads and writes a durable receipt. Duroxide replays a
 * recorded history against what the handler yields, so 1.0.1000 is frozen in
 * orchestration_1_0_1000/ and in-flight 1.0.1000 sessions keep replaying on it until their next
 * continue-as-new moves them to 1.0.1001. FORK_ORCHESTRATION_BASES names 1.0.1000 as 1.0.1001's
 * base, and upstream's 1.0.86 as 1.0.1000's.
 *
 * The frozen copy is the live tree of this fork's main at its upstream 0.8.21 merge (00a3822a),
 * frozen the way upstream froze 1.0.85 and 1.0.86: only its version ("1.0.1000") and its proxy
 * routing contract ("tool-composition-v1") are literals, its header says it is frozen, and it has
 * no proxy-contract.ts.
 *
 * Freeze obligation (formal binding): the frozen copy never imports the live contract constant
 * (orchestration/proxy-contract.ts). If the constant changes for a later version, the frozen
 * 1.0.1000 histories must keep routing exactly as they were recorded.
 *
 * owner-routing.test.mjs drives frozen 1.0.1000 and frozen 1.0.1001 through the same lives:
 * without a question they yield the same, but for the protocol each status advertises.
 *
 * 1.0.1001 is frozen in orchestration_1_0_1001/ in its turn (orchestration-freeze-1-0-1001.test.mjs),
 * as this fork's main had it live at 78cc687a, but for its version line; the tests below that
 * compare it with 1.0.1000 read it in that live form. The latest is this fork's 1.0.1002.
 *
 * The last tests compare 1.0.1000 with upstream's frozen 1.0.86, its base: what 1.0.1000 added, and
 * the recorded inputs of a spawn. They were in orchestration-freeze-1-0-86.test.mjs until the merge
 * of upstream's 0.8.26, which brought upstream's own file of that name.
 *
 * Run: node --test test/unit/orchestration-freeze-1-0-1000.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import ts from "typescript";
import { DURABLE_SESSION_LATEST_VERSION, DURABLE_SESSION_ORCHESTRATION_REGISTRY } from "../../dist/orchestration-registry.js";
import { FORK_ORCHESTRATION_BASES } from "../../dist/orchestration-version.js";
import { handleSubAgentAction as spawn86 } from "../../dist/orchestration_1_0_86/agents.js";
import { handleSubAgentAction as spawn1000 } from "../../dist/orchestration_1_0_1000/agents.js";
import * as frozenTree from "../../dist/orchestration_1_0_1000/index.js";
import * as liveTree from "../../dist/orchestration/index.js";

const SRC = new URL("../../src/", import.meta.url);
const FROZEN = "orchestration_1_0_1000";
const V86 = "orchestration_1_0_86";
const V1001 = "orchestration_1_0_1001";
const read = name => readFileSync(new URL(name, SRC), "utf8").replace(/\r\n/g, "\n");
const tsFiles = dir => readdirSync(new URL(`${dir}/`, SRC)).filter(name => name.endsWith(".ts")).sort();

/** A file of 1.0.1001 as this fork's main had it live (78cc687a): its freeze changed only its version line. */
function live1001(name) {
    const text = read(`${V1001}/${name}`);
    return name === "runtime.ts"
        ? text.replace('export const CURRENT_ORCHESTRATION_VERSION = "1.0.1001";', "export const CURRENT_ORCHESTRATION_VERSION = DURABLE_SESSION_LATEST_VERSION;")
        : text;
}

function allSourceFiles(dir = "") {
    const out = [];
    for (const name of readdirSync(new URL(dir || ".", SRC))) {
        const path = dir ? `${dir}/${name}` : name;
        if (statSync(new URL(path, SRC)).isDirectory()) out.push(...allSourceFiles(path));
        else if (name.endsWith(".ts")) out.push(path);
    }
    return out;
}

function importsOf(text) {
    return [...text.matchAll(/^(?:import|export)\b[^\n]*?\sfrom\s+"([^"]+)"|^\}\s+from\s+"([^"]+)"|\bimport\("([^"]+)"\)/gm)]
        .map(match => match[1] ?? match[2] ?? match[3]);
}

/** The lines of `a` that `b` lacks, in order (each line of `b` used once). */
function linesOnly(a, b) {
    const left = new Map();
    for (const line of b.split("\n")) left.set(line, (left.get(line) ?? 0) + 1);
    return a.split("\n").filter(line => {
        const count = left.get(line) ?? 0;
        if (count === 0) return true;
        left.set(line, count - 1);
        return false;
    });
}

const CONTRACT_IMPORT = 'import { LIVE_SESSION_PROXY_CONTRACT } from "./proxy-contract.js";';

/** A frozen file as the live tree would have it: the live contract constant and the shared latest as its version. */
function unfrozen(name) {
    let text = read(`${FROZEN}/${name}`);
    if (name === "runtime.ts") {
        text = text.replace('export const CURRENT_ORCHESTRATION_VERSION = "1.0.1000";',
            "export const CURRENT_ORCHESTRATION_VERSION = DURABLE_SESSION_LATEST_VERSION;");
    }
    return text.replaceAll('"tool-composition-v1"', "LIVE_SESSION_PROXY_CONTRACT");
}

test("the registry keeps this fork's 1.0.1000, on upstream's 1.0.86, frozen after upstream's 1.0.88; this fork's 1.0.1001, on 1.0.1000, and its latest follow it", () => {
    assert.equal(FORK_ORCHESTRATION_BASES["1.0.1000"], "1.0.86");
    assert.equal(FORK_ORCHESTRATION_BASES["1.0.1001"], "1.0.1000");
    const frozen = DURABLE_SESSION_ORCHESTRATION_REGISTRY.filter(entry => entry.version === "1.0.1000");
    assert.equal(frozen.length, 1);
    assert.equal(frozen[0].handler, frozenTree.durableSessionOrchestration_1_0_1000);
    const versions = DURABLE_SESSION_ORCHESTRATION_REGISTRY.map(entry => entry.version);
    assert.deepEqual(versions.slice(versions.indexOf("1.0.88")), ["1.0.88", "1.0.1000", "1.0.1001", DURABLE_SESSION_LATEST_VERSION]);
    const latest = DURABLE_SESSION_ORCHESTRATION_REGISTRY.at(-1);
    assert.notEqual(latest.handler, frozen[0].handler);
    assert.equal("durableSessionOrchestration_1_0_1000" in liveTree, false);
    const registry = read("orchestration-registry.ts");
    assert.match(registry, /import \{ durableSessionOrchestration_1_0_1000 \} from "\.\/orchestration_1_0_1000\/index\.js";/);
    assert.match(registry, /\{ version: "1\.0\.1000", handler: durableSessionOrchestration_1_0_1000 \}/);
});

test("frozen 1.0.1000 names its version as a literal and continues as new to the live latest", () => {
    assert.match(read(`${FROZEN}/runtime.ts`), /^export const CURRENT_ORCHESTRATION_VERSION = "1\.0\.1000";$/m);
    const index = read(`${FROZEN}/index.ts`);
    assert.match(index, /latestVersion: DURABLE_SESSION_LATEST_VERSION/);
    assert.match(index, /export function\* durableSessionOrchestration_1_0_1000\(/);
    assert.match(index, / \* Frozen: this is the 1\.0\.1000 tree of this fork's main at its upstream 0\.8\.21 merge \(00a3822a\)\.\n/);
});

test("freeze obligation: frozen 1.0.1000 routes every proxy with the literal contract and never imports the live constant", () => {
    let proxies = 0;
    for (const name of tsFiles(FROZEN)) {
        const text = read(`${FROZEN}/${name}`);
        assert.doesNotMatch(text, /LIVE_SESSION_PROXY_CONTRACT/, `${name} names the live contract constant`);
        assert.ok(!importsOf(text).some(specifier => specifier.includes("proxy-contract")), `${name} imports proxy-contract`);
        const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
        const visit = node => {
            if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
                const argumentIndex = node.expression.text === "createSessionProxy" ? 4
                    : node.expression.text === "createSessionManagerProxy" ? 1 : null;
                if (argumentIndex !== null) {
                    proxies++;
                    const where = `${name}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
                    assert.equal(node.arguments[argumentIndex]?.getText(source), "\"tool-composition-v1\"", where);
                    if (node.expression.text === "createSessionProxy") {
                        // 1.0.1000's owner routing: every session proxy takes the session's routing.
                        assert.equal(node.arguments.length, 6, where);
                        assert.match(node.arguments[5].getText(source), /^sessionRouting\((runtime\.)?options\)$/, where);
                    }
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    assert.equal(proxies, 8, "seven session proxies and one manager proxy");
});

const frozenHashes = {
    "agents.ts": "0e86c13a7ab4b491a8dfa60e354cc3450da04914db998ebe10550bbf17b2f998",
    "index.ts": "e1e79f5aab6738dd7b7dfc30fc26f3d1851a5e2739963f5374ee2eb6c665c8e0",
    "intake-machine.ts": "9a9cd67f531620445bcb26e24d8af1818772acfcb714a677f782e35f99e4e4bf",
    "intake-state.ts": "ba4e7de0ca9b17a6c43aaf094b107c7ff82dcc1dab7604444254c50811c351bf",
    "intake-wiring.ts": "e0fb80e51261152803667c99c72f8797ada8693946b237c740315d4cd65ce23d",
    "lifecycle.ts": "6db7684d64b834615420171d2feb4ca972f4c7f649104975aa23aca2f161df16",
    "queue.ts": "24bc5edb4bc01798b2c63244c3ffc5451923da56214e29f4110d9c40e7d66803",
    "runtime.ts": "98e4f2f02ab7a9f6be7c00971b6eea5e8be4c2f83eb4df9475cfbe852ddd3310",
    "state.ts": "acfbfa3c7b33cd55a2a7b1c88c53851cbf5d10daae5e9a1135d3439fca172419",
    "turn.ts": "af03a87356d7ddfed9f6d74a99ce776f38ea1c10ba7e29e0215c4d75ec16d4ef",
    "utils.ts": "c248854c11b5ef2a74a6b9371d1b8325cdb2ee87c6a9f2e92daaba714d21c0d2",
    "workflow-turn-failure.ts": "8f1f412f4caba5c7f3b5a4f688160d8425cd1548bcbb5b046066705824b7474a",
};

test("frozen 1.0.1000 has exactly its files; 1.0.1001 adds only its contract module", () => {
    assert.deepEqual(tsFiles(FROZEN), Object.keys(frozenHashes).sort());
    assert.deepEqual(tsFiles(V1001), [...tsFiles(FROZEN), "proxy-contract.ts"].sort());
});

for (const [name, hash] of Object.entries(frozenHashes)) {
    test(`frozen 1.0.1000 ${name} remains unchanged`, () => {
        assert.equal(createHash("sha256").update(read(`${FROZEN}/${name}`)).digest("hex"), hash);
    });
}

test("1.0.1001 is frozen 1.0.1000 plus conditional question answers: no other file changes and no line is dropped", () => {
    // 1.0.1001's contract module is the constant the frozen 1.0.1000 spells out.
    assert.equal(live1001("proxy-contract.ts"), 'export const LIVE_SESSION_PROXY_CONTRACT = "tool-composition-v1";\n');
    for (const name of ["agents.ts", "intake-machine.ts", "intake-state.ts", "intake-wiring.ts", "state.ts", "utils.ts", "workflow-turn-failure.ts"]) {
        assert.equal(live1001(name), unfrozen(name), name);
    }
    for (const name of ["runtime.ts", "lifecycle.ts", "turn.ts"]) {
        // The frozen copy has no contract import; put it back where 1.0.1001 has it.
        const live = live1001(name);
        assert.ok(live.includes(`${CONTRACT_IMPORT}\n`), name);
        assert.deepEqual(linesOnly(unfrozen(name), live), [], `${name} drops none of 1.0.1000's lines`);
        assert.deepEqual(linesOnly(live.replace(`${CONTRACT_IMPORT}\n`, ""), unfrozen(name)).length > 0, name !== "runtime.ts", name);
    }
    assert.equal(live1001("runtime.ts").replace(`${CONTRACT_IMPORT}\n`, ""), unfrozen("runtime.ts"));
    assert.deepEqual(linesOnly(read(`${FROZEN}/queue.ts`), live1001("queue.ts")), [], "queue.ts drops none of 1.0.1000's lines");
    // index.ts: only its header and the handler's name.
    const dropped = linesOnly(read(`${FROZEN}/index.ts`), live1001("index.ts"));
    assert.ok(dropped.length > 0 && dropped.every(line => /^ \* |^ \*$|^export function\* durableSessionOrchestration_1_0_1000\($/.test(line)), dropped.join("\n"));
    // What 1.0.1001 adds, and that 1.0.1000 has none of it.
    for (const name of tsFiles(FROZEN)) {
        assert.doesNotMatch(read(`${FROZEN}/${name}`), /answer_question|question-answer|occurrenceId|questionAnswerProtocol|conditionalRequest/, name);
    }
    assert.match(live1001("turn.ts"), /const occurrenceId: string = yield ctx\.newGuid\(\);/);
    assert.match(live1001("lifecycle.ts"), /questionAnswerProtocol: QUESTION_ANSWER_PROTOCOL,/);
    assert.match(live1001("lifecycle.ts"), /if \(cmdMsg\.cmd === "answer_question"\) \{/);
    assert.match(live1001("queue.ts"), /export function\* enqueueQuestionAnswer\(/);
    assert.match(live1001("queue.ts"), /if \(answerItem\.conditionalRequest !== undefined\) \{/);
});

/** The modules the frozen copy imports: shared ones and its own files, never the live orchestration or another version. */
const frozenImports = [
    "../activity-routing.js", "../child-notifications.js", "../cron-at.js", "../message-sender.js", "../orchestration-version.js",
    "../owner-routing.js", "../prompt-system-context.js", "../provider-budgets.js", "../session-list-timestamps.js",
    "../session-proxy.js", "../turn-control-contract.js", "../types.js", "../wait-affinity.js", "../workflow/agent-ids.js",
    "../workflow/intake.js", "../workspace-check.js", "../workspace.js",
    "./agents.js", "./intake-machine.js", "./intake-state.js", "./intake-wiring.js", "./lifecycle.js", "./queue.js",
    "./runtime.js", "./state.js", "./turn.js", "./utils.js", "./workflow-turn-failure.js",
    "node:crypto",
];

test("frozen 1.0.1000 imports only shared modules and its own files", () => {
    const seen = new Set();
    for (const name of tsFiles(FROZEN)) {
        for (const specifier of importsOf(read(`${FROZEN}/${name}`))) {
            assert.ok(frozenImports.includes(specifier), `${name} imports ${specifier}`);
            seen.add(specifier);
        }
    }
    assert.deepEqual([...seen].sort(), [...frozenImports].sort());
});

test("only the registry imports the frozen 1.0.1000 copy", () => {
    for (const path of allSourceFiles()) {
        if (path.startsWith(`${FROZEN}/`)) continue;
        for (const specifier of importsOf(read(path))) {
            if (specifier.includes(FROZEN)) assert.equal(path, "orchestration-registry.ts", `${path} imports ${specifier}`);
        }
    }
});

// ─── 1.0.1000 on upstream's 1.0.86 ───────────────────────────────────────────

test("frozen 1.0.86 keeps upstream's routing and busy policy; this fork's owner routing came with 1.0.1000", () => {
    for (const name of tsFiles(V86)) {
        assert.doesNotMatch(read(`${V86}/${name}`), /ownerTag|requestOwnerCapacity|workspaceBusyFastRelease|sessionRouting/, name);
    }
    const agents = read(`${V86}/agents.ts`);
    assert.equal(agents.match(/yield runtime\.session\.destroy\(\);/g)?.length, 3, "complete, cancel and the failed shutdown destroy without a cap");
    assert.match(read(`${V86}/turn.ts`), /if \(failures\.count >= 2 && state\.blobEnabled\) \{/);
    // 1.0.1000 is where owner routing came in.
    assert.match(read(`${FROZEN}/turn.ts`), /requestOwnerCapacity/);
    assert.match(read(`${FROZEN}/state.ts`), /export function sessionRouting\(/);
    assert.match(read(`${FROZEN}/agents.ts`), /const childRouting = agentIsSystem \? undefined : createdSessionRouting\(runtime\.options\);/);
});

// ─── Replay: what a spawn passes to its activities ───────────────────────────
//
// A spawn handled by the orchestration schedules captureSpawnTools and then
// spawnChildSession, whose arguments Duroxide compares on replay. The digests below
// were recorded with frozen 1.0.86, whose agents.ts is byte-identical to upstream's
// live agents.ts at tag v0.8.13, in the cases of orchestration-freeze-1-0-85.test.mjs.
// Upstream's frozen 1.0.86, which replaced this fork's copy in the merge of 0.8.26,
// has the same agents.ts. For an untagged session 1.0.1000 schedules the same bytes;
// for an owner-tagged one, the child's routing is added after the title lock.
// 1.0.1001 keeps 1.0.1000's agents.ts (above).

/** Drive one spawn and return the arguments of the two activities it schedules. */
function spawnInputs(handler, config, action, options = { nestingLevel: 1 }) {
    const calls = {};
    const runtime = {
        ctx: { traceInfo() {} },
        state: { config: structuredClone(config), subAgents: [], transcriptEpoch: 3, workspaceRevision: 2, iteration: 7 },
        options,
        input: { sessionId: "parent-session" },
        session: { captureSpawnTools: (...args) => { calls.captureSpawnTools = structuredClone(args); return { activity: "captureSpawnTools" }; } },
        manager: { spawnChildSession: (...args) => { calls.spawnChildSession = structuredClone(args); return { activity: "spawnChildSession" }; } },
    };
    const generator = handler(runtime, structuredClone(action));
    assert.deepEqual(generator.next().value, { activity: "captureSpawnTools" });
    assert.deepEqual(generator.next({}).value, { activity: "spawnChildSession" });
    return calls;
}
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const recordedSpawns = {
    "a Workflow agent step's session spawns a sub-agent that inherits the workspace": {
        config: { model: "parent:model", workflowInsideWorkflow: true, workspace: { root: "repo", folder: "main" }, systemMessage: "PARENT PERSONA" },
        action: { type: "spawn_agent", task: "Inspect the failing test", lockTitle: false },
        v0813: "8c375af491fb46f47488407bf1af93ad30d70d629b80ee68224cd92653e9c626",
    },
    "a session with a working directory spawns a sub-agent with its own workspace record": {
        config: { model: "parent:model", workingDirectory: "/work/parent", workspaceDefaults: { workingFolder: null, extra: [] } },
        action: { type: "spawn_agent", task: "Review the proposal", lockTitle: false, workspace: { root: "repo", folder: "review" } },
        v0813: "db5d4f234f139b61dce68e60e2f8d157015fd63e9cc2624aac8c193e634dc64e",
    },
    "a session with a working directory clears the record for its sub-agent": {
        config: { model: "parent:model", workingDirectory: "/work/parent", workspace: { root: "repo", folder: "main" } },
        action: { type: "spawn_agent", task: "Summarize", lockTitle: false, workspace: null },
        v0813: "4342f927b7410460bd25c80386ce241a1cce51e91258a2510009d8eb3af3bd9a",
    },
};

const OWNER = "owner.0b7c6f53-4d3e-4c0f-9f4e-2f6c1f0a9d11";

for (const [name, { config, action, v0813 }] of Object.entries(recordedSpawns)) {
    test(`replay: ${name}: frozen 1.0.86 schedules the recorded inputs, and so does 1.0.1000 for an untagged session`, () => {
        assert.equal(digest(spawnInputs(spawn86, config, action)), v0813, "frozen 1.0.86 differs from its recording");
        assert.equal(digest(spawnInputs(spawn1000, config, action)), v0813, "1.0.1000 changes an untagged session's spawn");
        const tagged = spawnInputs(spawn1000, config, action, { nestingLevel: 1, ownerTag: OWNER, workspaceBusyFastRelease: true });
        const untagged = spawnInputs(spawn86, config, action);
        assert.deepEqual(tagged.captureSpawnTools, untagged.captureSpawnTools);
        assert.deepEqual(tagged.spawnChildSession.slice(0, -1), untagged.spawnChildSession, "the child's routing comes after the title lock");
        assert.deepEqual(tagged.spawnChildSession.at(-1), { ownerTag: OWNER, workspaceBusyFastRelease: true });
    });
}
