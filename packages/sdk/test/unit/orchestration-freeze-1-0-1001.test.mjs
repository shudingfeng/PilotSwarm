/**
 * Freezing this fork's 1.0.1001 and opening its 1.0.1002 (upstream's 1.0.88 plus this fork's changes).
 *
 * The merge of upstream's main at f4e27c69 (0.8.26 and one later change) brings upstream's 1.0.87 and 1.0.88 into the
 * live tree: at a child's turn end the continuation is armed before the parent hears of it (1.0.87), and on retry
 * exhaustion a session keeps its error state, records a durable session.error event and tells its parent (1.0.88).
 * Duroxide replays a recorded history against what the handler yields, so 1.0.1001, the version this fork's
 * deployments run, is frozen in orchestration_1_0_1001/ and in-flight 1.0.1001 sessions keep replaying on it until
 * their next continue-as-new moves them to 1.0.1002. FORK_ORCHESTRATION_BASES names upstream's 1.0.88 as 1.0.1002's
 * base, 1.0.1000 as 1.0.1001's and upstream's 1.0.86 as 1.0.1000's.
 *
 * The frozen copy is the live tree of this fork's main at 78cc687a (unchanged since d45d741f opened 1.0.1001) with one
 * line changed: its version is the literal "1.0.1001". Nothing else changes: its header, its own proxy contract
 * (./proxy-contract.ts, never the live orchestration/proxy-contract.ts) and its imports stay as they were, and as a
 * sibling of orchestration/ every relative import resolves to the same module.
 *
 * Replay: the lives of test/helpers/orchestration-replay-lives.mjs, recorded from this fork's own build of 78cc687a
 * (its live 1.0.1001), must come out of the frozen copy effect for effect, with this build's shared modules. That
 * covers what the lives cover, not every 1.0.1001 history.
 *
 * Run: node --test test/unit/orchestration-freeze-1-0-1001.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import ts from "typescript";
import { DURABLE_SESSION_LATEST_VERSION, DURABLE_SESSION_ORCHESTRATION_REGISTRY } from "../../dist/orchestration-registry.js";
import { FORK_ORCHESTRATION_BASES } from "../../dist/orchestration-version.js";
import * as frozenTree from "../../dist/orchestration_1_0_1001/index.js";
import * as liveTree from "../../dist/orchestration/index.js";
import { ANSWER_LIVES, drive, replayDigest } from "../helpers/orchestration-replay-lives.mjs";

const SRC = new URL("../../src/", import.meta.url);
const FROZEN = "orchestration_1_0_1001";
const read = name => readFileSync(new URL(name, SRC), "utf8").replace(/\r\n/g, "\n");
const tsFiles = dir => readdirSync(new URL(`${dir}/`, SRC)).filter(name => name.endsWith(".ts")).sort();
const sha256 = text => createHash("sha256").update(text).digest("hex");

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
    return ts.preProcessFile(text, true, true).importedFiles.map(file => file.fileName);
}

test("the registry keeps this fork's 1.0.1001 frozen and registers its 1.0.1002, on upstream's 1.0.88, from the live tree", () => {
    assert.equal(DURABLE_SESSION_LATEST_VERSION, "1.0.1002");
    assert.deepEqual({ ...FORK_ORCHESTRATION_BASES }, { "1.0.1000": "1.0.86", "1.0.1001": "1.0.1000", "1.0.1002": "1.0.88" });
    const frozen = DURABLE_SESSION_ORCHESTRATION_REGISTRY.filter(entry => entry.version === "1.0.1001");
    assert.equal(frozen.length, 1);
    assert.equal(frozen[0].handler, frozenTree.durableSessionOrchestration_1_0_1001);
    const latest = DURABLE_SESSION_ORCHESTRATION_REGISTRY.at(-1);
    assert.deepEqual([latest.version, latest.handler.name], ["1.0.1002", "durableSessionOrchestration_1_0_1002"]);
    assert.equal(latest.handler, liveTree.durableSessionOrchestration_1_0_1002);
    assert.notEqual(latest.handler, frozen[0].handler);
    assert.equal(DURABLE_SESSION_ORCHESTRATION_REGISTRY.at(-2), frozen[0], "1.0.1001 is the version before the latest");
    assert.equal("durableSessionOrchestration_1_0_1001" in liveTree, false);
    const registry = read("orchestration-registry.ts");
    assert.match(registry, /import \{ durableSessionOrchestration_1_0_1001 \} from "\.\/orchestration_1_0_1001\/index\.js";/);
    assert.match(registry, /import \{ durableSessionOrchestration_1_0_1002 \} from "\.\/orchestration\/index\.js";/);
    assert.match(registry, /\{ version: "1\.0\.1001", handler: durableSessionOrchestration_1_0_1001 \}/);
    assert.match(registry, /\{ version: DURABLE_SESSION_LATEST_VERSION, handler: durableSessionOrchestration_1_0_1002 \}/);
    assert.ok(read("orchestration-version.ts").includes('export const DURABLE_SESSION_LATEST_VERSION = "1.0.1002";'));
});

test("frozen 1.0.1001 names its version as a literal and continues as new to the live latest", () => {
    assert.match(read(`${FROZEN}/runtime.ts`), /^export const CURRENT_ORCHESTRATION_VERSION = "1\.0\.1001";$/m);
    const index = read(`${FROZEN}/index.ts`);
    assert.match(index, /latestVersion: DURABLE_SESSION_LATEST_VERSION/);
    assert.match(index, /export function\* durableSessionOrchestration_1_0_1001\(/);
});

test("freeze obligation: frozen 1.0.1001 routes every proxy with its own literal contract, never the live one, and every session proxy takes the session's routing", () => {
    assert.equal(read(`${FROZEN}/proxy-contract.ts`), "export const LIVE_SESSION_PROXY_CONTRACT = \"tool-composition-v1\";\n");
    let proxies = 0;
    for (const name of tsFiles(FROZEN)) {
        const text = read(`${FROZEN}/${name}`);
        for (const specifier of importsOf(text).filter(s => s.includes("proxy-contract"))) {
            assert.equal(specifier, "./proxy-contract.js", `${name} imports ${specifier}`);
        }
        const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
        const visit = node => {
            if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
                const argumentIndex = node.expression.text === "createSessionProxy" ? 4
                    : node.expression.text === "createSessionManagerProxy" ? 1 : null;
                if (argumentIndex !== null) {
                    proxies++;
                    const where = `${name}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
                    assert.equal(node.arguments[argumentIndex]?.getText(source), "LIVE_SESSION_PROXY_CONTRACT", where);
                    if (node.expression.text === "createSessionProxy") {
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
    "index.ts": "e1a14d19b1620b34fcd5c59d902c9a99a6db948595a7f7316bba9a414e4229b3",
    "intake-machine.ts": "9a9cd67f531620445bcb26e24d8af1818772acfcb714a677f782e35f99e4e4bf",
    "intake-state.ts": "ba4e7de0ca9b17a6c43aaf094b107c7ff82dcc1dab7604444254c50811c351bf",
    "intake-wiring.ts": "e0fb80e51261152803667c99c72f8797ada8693946b237c740315d4cd65ce23d",
    "lifecycle.ts": "700496ed19f0199acba945dd18ad99034d84f413e4459f264503c4a9be5fcea8",
    "proxy-contract.ts": "ba30ecb4405e568da4de5ee171ae8e84d0f4ff9384386547934025ff0d82f851",
    "queue.ts": "97dd704a854d7f45a3584438a30ce7c52c05d469b17a88978d08803e0d6059df",
    "runtime.ts": "a5156845d62e66d246831010d81087e309c4a77ecbd9d1078fb8439016b63e5f",
    "state.ts": "acfbfa3c7b33cd55a2a7b1c88c53851cbf5d10daae5e9a1135d3439fca172419",
    "turn.ts": "264837e0f71431838c9f98d9b235217ba451b7be5cbce4bef730cfc73dac6b6c",
    "utils.ts": "c248854c11b5ef2a74a6b9371d1b8325cdb2ee87c6a9f2e92daaba714d21c0d2",
    "workflow-turn-failure.ts": "8f1f412f4caba5c7f3b5a4f688160d8425cd1548bcbb5b046066705824b7474a",
};

/** The files of the live tree of this fork's main at 78cc687a (git show 78cc687a:packages/sdk/src/orchestration/<file>). */
const sourceHashes = {
    ...frozenHashes,
    "runtime.ts": "6ba7f889b281c894183f04b88eecdd65f80dd0e97650079e283f4faf0bcd4b45",
};

const FROZEN_VERSION_LINE = 'export const CURRENT_ORCHESTRATION_VERSION = "1.0.1001";';
const LIVE_VERSION_LINE = "export const CURRENT_ORCHESTRATION_VERSION = DURABLE_SESSION_LATEST_VERSION;";

test("frozen 1.0.1001 has exactly its files", () => {
    assert.deepEqual(tsFiles(FROZEN), Object.keys(frozenHashes).sort());
});

for (const [name, hash] of Object.entries(frozenHashes)) {
    test(`frozen 1.0.1001 ${name} remains unchanged`, () => {
        assert.equal(sha256(read(`${FROZEN}/${name}`)), hash);
    });
}

test("frozen 1.0.1001 is the live tree of this fork's main at 78cc687a but for its version line", () => {
    assert.deepEqual(Object.keys(sourceHashes).sort(), tsFiles(FROZEN));
    for (const name of tsFiles(FROZEN)) {
        const text = read(`${FROZEN}/${name}`);
        if (name !== "runtime.ts") {
            assert.equal(sha256(text), sourceHashes[name], name);
            continue;
        }
        assert.equal(text.split(FROZEN_VERSION_LINE).length, 2, "one version line");
        assert.equal(sha256(text.replace(FROZEN_VERSION_LINE, LIVE_VERSION_LINE)), sourceHashes[name], "runtime.ts but for its version line");
    }
});

const frozenImports = [
    "../activity-routing.js", "../child-notifications.js", "../cron-at.js", "../message-sender.js", "../orchestration-version.js",
    "../owner-routing.js", "../prompt-system-context.js", "../provider-budgets.js", "../question-answer.js",
    "../session-list-timestamps.js", "../session-proxy.js", "../turn-control-contract.js", "../types.js", "../wait-affinity.js",
    "../workflow/agent-ids.js", "../workflow/intake.js", "../workspace-check.js", "../workspace.js",
    "./agents.js", "./intake-machine.js", "./intake-state.js", "./intake-wiring.js", "./lifecycle.js", "./proxy-contract.js",
    "./queue.js", "./runtime.js", "./state.js", "./turn.js", "./utils.js", "./workflow-turn-failure.js",
    "node:crypto",
];

test("frozen 1.0.1001 imports only shared modules and its own files", () => {
    const seen = new Set();
    for (const name of tsFiles(FROZEN)) {
        for (const specifier of importsOf(read(`${FROZEN}/${name}`))) {
            assert.ok(frozenImports.includes(specifier), `${name} imports ${specifier}`);
            seen.add(specifier);
        }
    }
    assert.deepEqual([...seen].sort(), [...frozenImports].sort());
});

test("only the registry imports the frozen 1.0.1001 copy", () => {
    for (const path of allSourceFiles()) {
        if (path.startsWith(`${FROZEN}/`)) continue;
        for (const specifier of importsOf(read(path))) {
            if (specifier.includes(FROZEN)) assert.equal(path, "orchestration-registry.ts", `${path} imports ${specifier}`);
        }
    }
});

// ─── Replay ──────────────────────────────────────────────────────────────────

/** replayDigest of each life, recorded with this fork's build of 78cc687a, whose live tree was 1.0.1001. */
const recorded1001 = {
    "a workspace session": "5da3d31935e07342bb6a887555852497c86ddbf1d58dcf962a518286a1b3beb0",
    "an owner-tagged workspace session with the fast policy": "a6fd1a49d38fcfafd1268c98c827c73896b8a363bf4e0452ec628452fcf7adc6",
    "a session without a workspace held twice": "4253ac0e9c107c35f669e8083296c3fa1a2dff659240d88ee52bebf78ea0f8ba",
    "a child whose retries run out": "29c91254fdc43ef9fc12ff2d3fbac45a8a32d525ff3b5648badbd9d421c2e0ac",
    "a question answered through answer_question": "a0450627c8514e2219d6bfb23476b992c420685b1d972f980f1b8eceff560fdb",
};

test("replay: frozen 1.0.1001 yields, effect for effect, what this fork's build of 78cc687a yielded on its live 1.0.1001", () => {
    assert.deepEqual(Object.keys(recorded1001).sort(), Object.keys(ANSWER_LIVES).sort());
    for (const [name, life] of Object.entries(ANSWER_LIVES)) {
        assert.equal(replayDigest(frozenTree.durableSessionOrchestration_1_0_1001, life), recorded1001[name], name);
    }
});

test("replay: on retry exhaustion 1.0.1001 only updates the catalog row; 1.0.1002, as upstream's 1.0.88, also records session.error and tells the parent", () => {
    const run = handler => {
        const [input, script] = ANSWER_LIVES["a child whose retries run out"]();
        return drive(handler, input, script);
    };
    const frozen = run(frozenTree.durableSessionOrchestration_1_0_1001);
    const live = run(liveTree.durableSessionOrchestration_1_0_1002);
    const afterLastTurn = h => h.activities.slice(h.activities.findLastIndex(a => a.name === "runTurnV6") + 1).map(a => a.name);
    assert.equal(frozen.count("runTurnV6"), 3);
    assert.equal(live.count("runTurnV6"), 3);
    assert.deepEqual(afterLastTurn(frozen), ["listChildSessionsV2", "updateCmsState"]);
    assert.deepEqual(afterLastTurn(live), ["listChildSessionsV2", "updateCmsState", "recordSessionEvent", "sendToSession"]);
    assert.notEqual(replayDigest(liveTree.durableSessionOrchestration_1_0_1002, ANSWER_LIVES["a child whose retries run out"]),
        recorded1001["a child whose retries run out"], "the live tree schedules something else for this history: the freeze is needed");
});

test("the live 1.0.1002 keeps 1.0.1001's conditional answers and owner routing: where upstream's 1.0.87 and 1.0.88 change nothing, it yields what frozen 1.0.1001 yields", () => {
    for (const name of ["a workspace session", "an owner-tagged workspace session with the fast policy",
        "a session without a workspace held twice", "a question answered through answer_question"]) {
        assert.equal(replayDigest(liveTree.durableSessionOrchestration_1_0_1002, ANSWER_LIVES[name]), recorded1001[name], name);
    }
    assert.match(read("orchestration/turn.ts"), /const occurrenceId: string = yield ctx\.newGuid\(\);/);
    assert.match(read("orchestration/lifecycle.ts"), /questionAnswerProtocol: QUESTION_ANSWER_PROTOCOL,/);
    assert.match(read("orchestration/lifecycle.ts"), /if \(cmdMsg\.cmd === "answer_question"\) \{/);
    assert.match(read("orchestration/queue.ts"), /export function\* enqueueQuestionAnswer\(/);
    assert.match(read("orchestration/queue.ts"), /if \(answerItem\.conditionalRequest !== undefined\) \{/);
});
