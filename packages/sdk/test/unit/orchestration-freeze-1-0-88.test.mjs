/**
 * Freezing upstream's 1.0.88 in this fork, which opens its own 1.0.1002 on it.
 *
 * The merge of upstream's main at f4e27c69 (0.8.26 and one later change) makes the live tree this fork's 1.0.1002:
 * upstream's 1.0.88 plus this fork's owner routing (1.0.1000) and conditional question answers (1.0.1001). Every
 * published status of 1.0.1002 advertises the answer protocol, and an owner-tagged session's activities carry its
 * tag, so upstream's 1.0.88 is frozen in orchestration_1_0_88/, the way upstream froze 1.0.86 and 1.0.87, and stays
 * registered, as upstream has it, before this fork's versions. FORK_ORCHESTRATION_BASES names it as 1.0.1002's base.
 *
 * The frozen copy is the live tree of upstream's main at f4e27c69 with one literal changed: its version ("1.0.88"),
 * without the import of the shared latest version that only that line read, as upstream froze 1.0.87. Its proxy
 * routing contract is its own copy, ./proxy-contract.ts, never the live orchestration/proxy-contract.ts.
 *
 * Replay: the lives of test/helpers/orchestration-replay-lives.mjs, recorded from upstream's own build of f4e27c69
 * (its live 1.0.88), must come out of the frozen copy effect for effect, with this build's shared modules. That covers
 * what the lives cover, not every 1.0.88 history.
 *
 * Run: node --test test/unit/orchestration-freeze-1-0-88.test.mjs (after npm run build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import ts from "typescript";
import { DURABLE_SESSION_LATEST_VERSION, DURABLE_SESSION_ORCHESTRATION_REGISTRY } from "../../dist/orchestration-registry.js";
import { FORK_ORCHESTRATION_BASES } from "../../dist/orchestration-version.js";
import * as frozenTree from "../../dist/orchestration_1_0_88/index.js";
import * as liveTree from "../../dist/orchestration/index.js";
import { REPLAY_LIVES, drive, replayDigest } from "../helpers/orchestration-replay-lives.mjs";

const SRC = new URL("../../src/", import.meta.url);
const FROZEN = "orchestration_1_0_88";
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

test("the registry keeps upstream's 1.0.88 frozen after 1.0.87 and before this fork's versions; this fork's latest is built on it", () => {
    const versions = DURABLE_SESSION_ORCHESTRATION_REGISTRY.map(entry => entry.version);
    const frozen = DURABLE_SESSION_ORCHESTRATION_REGISTRY.filter(entry => entry.version === "1.0.88");
    assert.equal(frozen.length, 1);
    assert.equal(frozen[0].handler, frozenTree.durableSessionOrchestration_1_0_88);
    assert.equal(frozen[0].handler.name, "durableSessionOrchestration_1_0_88");
    assert.deepEqual(versions.slice(versions.indexOf("1.0.87"), versions.indexOf("1.0.87") + 3), ["1.0.87", "1.0.88", "1.0.1000"]);
    assert.notEqual(DURABLE_SESSION_ORCHESTRATION_REGISTRY.at(-1).handler, frozen[0].handler);
    assert.equal("durableSessionOrchestration_1_0_88" in liveTree, false);
    assert.equal(FORK_ORCHESTRATION_BASES[DURABLE_SESSION_LATEST_VERSION], "1.0.88");
    const registry = read("orchestration-registry.ts");
    assert.match(registry, /import \{ durableSessionOrchestration_1_0_88 \} from "\.\/orchestration_1_0_88\/index\.js";/);
    assert.match(registry, /\{ version: "1\.0\.88", handler: durableSessionOrchestration_1_0_88 \}/);
});

test("frozen 1.0.88 names its version as a literal and continues as new to the live latest", () => {
    assert.match(read(`${FROZEN}/runtime.ts`), /^export const CURRENT_ORCHESTRATION_VERSION = "1\.0\.88";$/m);
    const index = read(`${FROZEN}/index.ts`);
    assert.match(index, /latestVersion: DURABLE_SESSION_LATEST_VERSION/);
    assert.match(index, /export function\* durableSessionOrchestration_1_0_88\(/);
});

test("freeze obligation: frozen 1.0.88 routes every proxy with its own literal contract, never the live one", () => {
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
                    if (node.expression.text === "createSessionProxy") assert.equal(node.arguments.length, 5, `${where}: no owner routing`);
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    assert.equal(proxies, 8, "seven session proxies and one manager proxy");
});

const frozenHashes = {
    "agents.ts": "9688f9669b1854e0e96d68bbb19f7e9789d8c8efb89169b5ed2525a0c7c9801b",
    "index.ts": "4be569354b8b66e0172f23f7ec3e13792308b9e0b37a16c5d4fb8b6a0636dd68",
    "intake-machine.ts": "9a9cd67f531620445bcb26e24d8af1818772acfcb714a677f782e35f99e4e4bf",
    "intake-state.ts": "ba4e7de0ca9b17a6c43aaf094b107c7ff82dcc1dab7604444254c50811c351bf",
    "intake-wiring.ts": "e0fb80e51261152803667c99c72f8797ada8693946b237c740315d4cd65ce23d",
    "lifecycle.ts": "cb79f6123f3955ff4deda03304b30b8cb4ab38db25c08583b5be807569963b42",
    "proxy-contract.ts": "ba30ecb4405e568da4de5ee171ae8e84d0f4ff9384386547934025ff0d82f851",
    "queue.ts": "17c5d7a79cb316514b4392905eb69995646f74a796c803bbaf466dcd92df8253",
    "runtime.ts": "5fdf0f0561e94c559c5d3082ed0bbd1a8d251cdb9717eeb25570e4da67ab11d7",
    "state.ts": "a756749b169d3de303e217306c9c56eddfd7c04d3a6f8c8c83051099ec8b3c19",
    "turn.ts": "8f4efb227dcae084a2fc97927235492094af15199210a9f12166b6645fc0a32a",
    "utils.ts": "c248854c11b5ef2a74a6b9371d1b8325cdb2ee87c6a9f2e92daaba714d21c0d2",
    "workflow-turn-failure.ts": "8f1f412f4caba5c7f3b5a4f688160d8425cd1548bcbb5b046066705824b7474a",
};

/** The files of the live tree of upstream's main at f4e27c69 (git show f4e27c69:packages/sdk/src/orchestration/<file>). */
const sourceHashes = {
    ...frozenHashes,
    "runtime.ts": "304226335b12641e57be5ee1fbc6860d4d468cd7c7fd125db59724dbab9f4aef",
};

const FROZEN_VERSION_LINE = 'export const CURRENT_ORCHESTRATION_VERSION = "1.0.88";';
const LIVE_VERSION_LINE = "export const CURRENT_ORCHESTRATION_VERSION = DURABLE_SESSION_LATEST_VERSION;";
const PROXY_IMPORT = 'import { createSessionManagerProxy, createSessionProxy } from "../session-proxy.js";\n';
const LATEST_IMPORT = 'import { DURABLE_SESSION_LATEST_VERSION } from "../orchestration-version.js";\n';

test("frozen 1.0.88 has exactly its files", () => {
    assert.deepEqual(tsFiles(FROZEN), Object.keys(frozenHashes).sort());
});

for (const [name, hash] of Object.entries(frozenHashes)) {
    test(`frozen 1.0.88 ${name} remains unchanged`, () => {
        assert.equal(sha256(read(`${FROZEN}/${name}`)), hash);
    });
}

test("frozen 1.0.88 is the live tree of upstream's main at f4e27c69 but for its version line and the import only it read", () => {
    assert.deepEqual(Object.keys(sourceHashes).sort(), tsFiles(FROZEN));
    for (const name of tsFiles(FROZEN)) {
        const text = read(`${FROZEN}/${name}`);
        if (name !== "runtime.ts") {
            assert.equal(sha256(text), sourceHashes[name], name);
            continue;
        }
        assert.equal(text.split(FROZEN_VERSION_LINE).length, 2, "one version line");
        assert.equal(text.split(PROXY_IMPORT).length, 2, "one session proxy import");
        assert.ok(!text.includes(LATEST_IMPORT));
        const unfrozen = text.replace(PROXY_IMPORT, PROXY_IMPORT + LATEST_IMPORT).replace(FROZEN_VERSION_LINE, LIVE_VERSION_LINE);
        assert.equal(sha256(unfrozen), sourceHashes[name], "runtime.ts but for its version line and that import");
    }
});

const frozenImports = [
    "../activity-routing.js", "../child-notifications.js", "../cron-at.js", "../message-sender.js", "../orchestration-version.js",
    "../prompt-system-context.js", "../provider-budgets.js", "../session-list-timestamps.js", "../session-proxy.js",
    "../turn-control-contract.js", "../types.js", "../wait-affinity.js", "../workflow/agent-ids.js", "../workflow/intake.js",
    "../workspace-check.js", "../workspace.js",
    "./agents.js", "./intake-machine.js", "./intake-state.js", "./intake-wiring.js", "./lifecycle.js", "./proxy-contract.js",
    "./queue.js", "./runtime.js", "./state.js", "./turn.js", "./utils.js", "./workflow-turn-failure.js",
    "node:crypto",
];

test("frozen 1.0.88 imports only shared modules and its own files", () => {
    const seen = new Set();
    for (const name of tsFiles(FROZEN)) {
        for (const specifier of importsOf(read(`${FROZEN}/${name}`))) {
            assert.ok(frozenImports.includes(specifier), `${name} imports ${specifier}`);
            seen.add(specifier);
        }
    }
    assert.deepEqual([...seen].sort(), [...frozenImports].sort());
});

test("only the registry imports the frozen 1.0.88 copy", () => {
    for (const path of allSourceFiles()) {
        if (path.startsWith(`${FROZEN}/`)) continue;
        for (const specifier of importsOf(read(path))) {
            if (specifier.includes(FROZEN)) assert.equal(path, "orchestration-registry.ts", `${path} imports ${specifier}`);
        }
    }
});

// ─── Replay ──────────────────────────────────────────────────────────────────

/** replayDigest of each life, recorded with upstream's build of f4e27c69, whose live tree was 1.0.88. */
const recorded88 = {
    "a workspace session": "c6f21997b2ca1f49fad797d7d5d248ee76cd2b672b2bd7af7704cf04f36ad817",
    "an owner-tagged workspace session with the fast policy": "c6f21997b2ca1f49fad797d7d5d248ee76cd2b672b2bd7af7704cf04f36ad817",
    "a session without a workspace held twice": "35faf77b24498d6f76d813d6ef51f9dbb1905378c3a79095730e42017e4881c5",
    "a child whose retries run out": "26a5eb332167a3e8b506824d31c1697db996f517d5f91de2c12137bf6fb834a0",
};

test("replay: frozen 1.0.88 yields, effect for effect, what upstream's build of f4e27c69 yielded on its live 1.0.88", () => {
    assert.deepEqual(Object.keys(recorded88).sort(), Object.keys(REPLAY_LIVES).sort());
    for (const [name, life] of Object.entries(REPLAY_LIVES)) {
        assert.equal(replayDigest(frozenTree.durableSessionOrchestration_1_0_88, life), recorded88[name], name);
    }
});

test("replay: without an owner tag or a question, the live 1.0.1002 yields what frozen 1.0.88 yields, but for the answer protocol each status advertises", () => {
    const advertised = ',"questionAnswerProtocol":"question-answer-v1"';
    const withoutProtocol = log => log.map(line => (line.startsWith("status ") ? line.replace(advertised, "") : line));
    for (const name of ["a workspace session", "a session without a workspace held twice", "a child whose retries run out"]) {
        const [frozenInput, frozenScript] = REPLAY_LIVES[name]();
        const [liveInput, liveScript] = REPLAY_LIVES[name]();
        const frozen = drive(frozenTree.durableSessionOrchestration_1_0_88, frozenInput, frozenScript);
        const live = drive(liveTree.durableSessionOrchestration_1_0_1002, liveInput, liveScript);
        assert.deepEqual(withoutProtocol(live.log), frozen.log, name);
        assert.ok(live.statuses.length > 0 && live.statuses.every(s => s.questionAnswerProtocol === "question-answer-v1"), name);
        assert.ok(frozen.statuses.every(s => !("questionAnswerProtocol" in s)), name);
    }
});
