/**
 * The reference repo service's background passes
 * (examples/repo-workspaces/repo-service.mjs): the idle pass and the
 * settling of gateway intents run on a timer, and a pass slower than its
 * interval is not run twice at once; the mirror refresh runs each mirror on a
 * schedule of its own. Mock timers, no git.
 *
 *   P1  a tick while the last pass still runs is skipped; the first tick after
 *       it ends runs the next pass
 *   P2  a failed pass goes to the error callback once and the timer keeps going
 *   P3  a slow mirror holds one slot: another mirror is refreshed every interval meanwhile
 *   P4  a mirror is never refreshed twice at once, and is due again one interval
 *       after its last refresh ended
 *   P5  at most refreshConcurrency mirrors at once; a free slot goes to the mirror
 *       that has waited longest
 *   P6  a mirror's failed refresh is logged; it and the others are refreshed again
 *   P7  the gateway intents a restart left are settled on their own timer, also
 *       while a mirror's refresh is slow
 */
import { describe, it, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRepoService, startPassTimer } from "../../examples/repo-workspaces/repo-service.mjs";

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("repo service background passes", () => {
    beforeEach(() => mock.timers.enable({ apis: ["setInterval"] }));
    afterEach(() => mock.timers.reset());

    it("P1 skips a tick while the last pass still runs", async () => {
        let passes = 0;
        let finish = null;
        const timer = startPassTimer(100, () => {
            passes += 1;
            return new Promise((resolve) => { finish = resolve; });
        }, (error) => assert.fail(error));
        try {
            mock.timers.tick(100);
            await settle();
            assert.equal(passes, 1);

            for (let tick = 0; tick < 3; tick += 1) {
                mock.timers.tick(100);
                await settle();
            }
            assert.equal(passes, 1, "no second pass while the first runs");

            finish();
            await settle();
            mock.timers.tick(100);
            await settle();
            assert.equal(passes, 2, "the first tick after the pass ended runs the next one");
        } finally {
            clearInterval(timer);
        }
    });

    it("P2 reports a failed pass once and keeps the timer going", async () => {
        const errors = [];
        let passes = 0;
        const timer = startPassTimer(100, async () => {
            passes += 1;
            if (passes === 1) throw new Error("fetch failed");
        }, (error) => errors.push(error.message));
        try {
            mock.timers.tick(100);
            await settle();
            assert.deepEqual(errors, ["fetch failed"]);

            mock.timers.tick(100);
            await settle();
            assert.equal(passes, 2);
            assert.deepEqual(errors, ["fetch failed"]);
        } finally {
            clearInterval(timer);
        }
    });
});

const INTERVAL = 5000;
const TICK = 1000;

/** A promise and the functions that settle it. */
function deferred() {
    let settlers;
    const promise = new Promise((resolve, reject) => { settlers = { resolve, reject }; });
    return { promise, ...settlers };
}

/**
 * A repo service over empty mirror folders whose git runs nothing. A full
 * fetch of a mirror (its last word is "origin") waits while the mirror's
 * entry in `holds` is unsettled, and fails once for a mirror in `fails`.
 * `extra(root)` adds service options.
 */
function mirrorsService(t, names, extra = () => ({})) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-refresh-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const name of names) fs.mkdirSync(path.join(root, "repos", `${name}.git`), { recursive: true });
    const env = { clock: 0, fetched: [], running: new Set(), most: 0, twice: [], holds: new Map(), fails: new Set(), errors: [], events: [] };
    env.runGit = async (args) => {
        const name = args[0] === "-C" ? path.basename(args[1], ".git") : null;
        if (!name || !args.includes("fetch") || args.at(-1) !== "origin") return "";
        if (env.running.has(name)) env.twice.push(name);
        env.running.add(name);
        env.most = Math.max(env.most, env.running.size);
        env.fetched.push(name);
        try {
            await env.holds.get(name)?.promise;
            if (env.fails.delete(name)) throw new Error(`the fetch of ${name} failed`);
        } finally {
            env.running.delete(name);
        }
        return "";
    };
    env.service = createRepoService({
        root,
        repos: Object.fromEntries(names.map((name) => [name, { remote: `https://example.test/team/${name}.git` }])),
        runGit: (args) => env.runGit(args),
        now: () => env.clock,
        maintenance: false,
        log: (entry) => env.events.push(entry),
        ...extra(root),
    });
    t.after(() => env.service.close());
    env.start = () => env.service.startRefresh(INTERVAL, (line) => env.errors.push(line));
    /** Moves the clock and the timers on by `ms`, one scheduler tick at a time. */
    env.advance = async (ms) => {
        for (let step = 0; step < ms; step += TICK) {
            env.clock += TICK;
            mock.timers.tick(TICK);
            await settle();
        }
    };
    /** Lets a held fetch end now. */
    env.release = async (name) => {
        env.holds.get(name).resolve();
        await settle();
    };
    return env;
}

describe("repo service: each mirror refreshed on a schedule of its own", () => {
    beforeEach(() => mock.timers.enable({ apis: ["setInterval"] }));
    afterEach(() => mock.timers.reset());

    it("P3 a slow mirror holds one slot: another mirror is refreshed every interval meanwhile", async (t) => {
        const env = mirrorsService(t, ["slow", "fast"]);
        env.holds.set("slow", deferred());
        env.start();
        await env.advance(INTERVAL);
        assert.deepEqual(env.fetched, ["slow", "fast"], "both are due one interval after the start");
        await env.advance(3 * INTERVAL);
        assert.deepEqual(env.fetched, ["slow", "fast", "fast", "fast", "fast"], "the fast mirror goes on while the slow one fetches");
        await env.release("slow");
        await env.advance(INTERVAL);
        assert.deepEqual(env.fetched.slice(5).sort(), ["fast", "slow"]);
        assert.deepEqual([env.twice, env.errors], [[], []]);
    });

    it("P4 a mirror is never refreshed twice at once, and is due again one interval after its last refresh ended", async (t) => {
        const env = mirrorsService(t, ["app"]);
        env.holds.set("app", deferred());
        env.start();
        await env.advance(INTERVAL);
        assert.deepEqual(env.fetched, ["app"]);
        await env.advance(3 * INTERVAL + 2 * TICK);
        assert.deepEqual(env.fetched, ["app"], "not again while its refresh runs, however long");
        await env.release("app");
        await env.advance(INTERVAL - TICK);
        assert.deepEqual(env.fetched, ["app"], "not due before one interval after the refresh ended");
        await env.advance(TICK);
        assert.deepEqual(env.fetched, ["app", "app"]);
        assert.deepEqual([env.twice, env.errors], [[], []]);
    });

    it("P5 refreshes at most refreshConcurrency mirrors at once, and a free slot goes to the mirror that has waited longest", async (t) => {
        const env = mirrorsService(t, ["a", "b", "c", "d"], () => ({ refreshConcurrency: 2 }));
        for (const name of ["a", "b", "c", "d"]) env.holds.set(name, deferred());
        env.start();
        await env.advance(INTERVAL);
        assert.deepEqual(env.fetched, ["a", "b"], "two slots, four mirrors due");
        await env.release("a");
        await env.advance(TICK);
        assert.deepEqual(env.fetched, ["a", "b", "c"]);
        // a is due again before the next slot frees, but d has waited since the start.
        await env.advance(INTERVAL);
        await env.release("b");
        await env.advance(TICK);
        assert.deepEqual(env.fetched, ["a", "b", "c", "d"]);
        await env.release("c");
        await env.advance(TICK);
        assert.deepEqual(env.fetched, ["a", "b", "c", "d", "a"]);
        assert.equal(env.most, 2);
        assert.deepEqual([env.twice, env.errors], [[], []]);
    });

    it("P6 a mirror's failed refresh is logged, and it and the other mirrors are refreshed again one interval later", async (t) => {
        const env = mirrorsService(t, ["bad", "good"]);
        env.fails.add("bad");
        env.start();
        await env.advance(INTERVAL);
        assert.deepEqual(env.fetched, ["bad", "good"]);
        assert.deepEqual(env.errors, ["[repo-service] refresh failed: the fetch of bad failed"]);
        await env.advance(INTERVAL);
        assert.deepEqual(env.fetched, ["bad", "good", "bad", "good"]);
        assert.equal(env.errors.length, 1);
    });

    it("P7 settles the gateway intents a restart left on a timer of its own, while a mirror's refresh is slow", async (t) => {
        const intent = {
            opId: "op-1", cloneId: "sessions/tree-a/app", rootSessionId: "tree-a", repo: "app",
            ref: "refs/heads/agent/topic", old: "1".repeat(40), new: "2".repeat(40), startedAt: 0,
        };
        const env = mirrorsService(t, ["app"], (root) => {
            const stateFile = path.join(root, "state.json");
            fs.writeFileSync(stateFile, JSON.stringify({ gatewayIntents: { [intent.opId]: intent } }));
            return { stateFile, publicUrl: "http://127.0.0.1:9", repos: { app: { remote: "https://example.test/team/app.git", gateway: true } } };
        });
        const fetchMirror = env.runGit;
        // The upstream's branch holds the pushed commit: the forward landed.
        env.runGit = async (args) => (args.includes("ls-remote") && args.includes(intent.ref) ? `${intent.new}\t${intent.ref}` : fetchMirror(args));
        env.holds.set("app", deferred());
        env.start();
        await env.advance(INTERVAL);
        assert.deepEqual([...env.running], ["app"], "the mirror's refresh still runs");
        assert.deepEqual(env.service.state().gatewayIntents, []);
        assert.deepEqual(env.service.state().gatewayForwards.map((record) => [record.ref, record.sha]), [[intent.ref, intent.new]]);
        assert.ok(env.events.some((entry) => entry.event === "gateway.intent_reconciled" && entry.outcome === "landed"));
        await env.release("app");
        assert.deepEqual(env.errors, []);
    });
});
