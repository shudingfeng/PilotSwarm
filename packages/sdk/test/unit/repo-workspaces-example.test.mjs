/**
 * The reference repo service, provider and tools in
 * examples/repo-workspaces/ (docs/proposals/session-workspaces.md, section 5),
 * against a real git fixture. No worker: the service and the provider are
 * called directly.
 *
 *   clones      clone --shared, relative alternates, the real origin, the per-clone helper
 *   R1, R2      leases: one tree per clone; cleanup refused while an entry is live
 *   R5          lock files stay while any entry is live, and go when all are dead
 *   G2          forbidden mirror maintenance is refused; allowed runs keep clones fsck-clean;
 *               the service's own maintenance after a refresh keeps every object too
 *   G6          the per-clone helper wins over a global one; a clone without it cannot push;
 *               git in a clone never goes through the deployment's runGit
 *   mirrors     every full fetch keeps a pack and writes no FETCH_HEAD; a mirror's full git
 *               operations run one at a time; maintenance runs when due, and only then
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { countObjects, createGitFixture, git, gitEnv, tryGit } from "../helpers/git-fixture.mjs";
import { startGitTokenServer } from "../helpers/git-token-server.mjs";
import {
    DEFAULT_CHECKOUT_WORKERS,
    MAINTENANCE_OPERATIONS,
    createRepoService,
    createRepoServiceFromEnv,
    parseCheckout,
} from "../../examples/repo-workspaces/repo-service.mjs";
import { createRepoWorkspaceProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createRepoTools } from "../../examples/repo-workspaces/tools.mjs";
import { parseRoots, register } from "../../examples/repo-workspaces/index.mjs";

const HELPER = fileURLToPath(new URL("../../examples/repo-workspaces/credential-helper.mjs", import.meta.url));
const cleanups = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

async function serviceFor(fixture, extra = {}) {
    const alive = new Set(["w1", "w2", "w3"]);
    let clock = 1_000_000;
    const service = createRepoService({
        root: fixture.root,
        rootName: "fx",
        repos: { app: { remote: fixture.remote, adopt: { agents: true, skills: false, instructions: true } } },
        isWorkerAlive: (worker) => alive.has(worker),
        now: () => clock,
        // The fixture's isolated git env: no host config leaks in.
        runGit: (args) => git(args),
        ...extra,
    });
    const url = await service.listen();
    cleanups.push(() => service.close());
    const call = async (method, pathname, body, headers = {}) => {
        const response = await fetch(new URL(pathname, url), {
            method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
    };
    return { service, url, call, alive, advance: (ms) => { clock += ms; } };
}

async function fixture(opts) {
    const fx = await createGitFixture(opts);
    cleanups.push(() => fx.cleanup());
    return fx;
}

describe("repo service: clones", () => {
    it("makes a clone --shared with relative alternates, the real origin and the per-clone helper; again returns it", async () => {
        const fx = await fixture();
        const svc = await serviceFor(fx, { credentialHelper: "!echo helper" });
        const made = await svc.call("POST", "/v1/clones", { rootSessionId: "tree-a", repo: "app" });
        assert.equal(made.status, 200, JSON.stringify(made.body));
        assert.deepEqual(made.body.workspace, { root: "fx", folder: "sessions/tree-a/app" });
        assert.equal(made.body.created, true);
        const clone = made.body.path;
        const alternates = fs.readFileSync(path.join(clone, ".git/objects/info/alternates"), "utf8").trim();
        assert.ok(!path.isAbsolute(alternates) && alternates.includes(path.join("repos", "app.git", "objects")), alternates);
        assert.equal(await git(["-C", clone, "remote", "get-url", "origin"]), fx.remote);
        // Untrimmed: the first value is the empty helper that clears inherited ones.
        assert.equal((await tryGit(["-C", clone, "config", "--local", "--get-all", "credential.helper"])).stdout, "\n!echo helper\n");
        assert.equal(await git(["-C", clone, "config", "--local", "credential.useHttpPath"]), "true");
        // Parallel checkout and the untracked cache stay in the clone for the agent's own switches and status.
        assert.equal(await git(["-C", clone, "config", "--local", "checkout.workers"]), String(DEFAULT_CHECKOUT_WORKERS));
        assert.equal(await git(["-C", clone, "config", "--local", "core.untrackedCache"]), "true");
        assert.equal((await git(["-C", clone, "fsck"])).includes("error"), false);

        const again = await svc.call("POST", "/v1/clones", { rootSessionId: "tree-a", repo: "app" });
        assert.equal(again.body.created, false);
        const list = await svc.call("GET", "/v1/clones?rootSessionId=tree-a");
        assert.deepEqual(list.body.clones.map((c) => c.workspace.folder), ["sessions/tree-a/app"]);

        fs.mkdirSync(path.join(fx.root, "sessions/tree-z/app"), { recursive: true });
        const foreign = await svc.call("POST", "/v1/clones", { rootSessionId: "tree-z", repo: "app" });
        assert.equal(foreign.status, 409);
        assert.equal(foreign.body.error.code, "CHECKOUT_EXISTS");
        assert.equal((await svc.call("POST", "/v1/clones", { rootSessionId: "tree-a", repo: "nope" })).body.error.code, "REPO_UNKNOWN");
        assert.equal(parseCheckout("sessions/tree-a/app").repo, "app");
        assert.equal(parseCheckout("repos/app.git"), null);
    });

    it("checks a clone out with the configured number of workers, and refuses a count below one", async () => {
        const fx = await fixture();
        const svc = await serviceFor(fx, { checkoutWorkers: 3 });
        const made = await svc.call("POST", "/v1/clones", { rootSessionId: "tree-w", repo: "app" });
        assert.equal(made.status, 200, JSON.stringify(made.body));
        assert.equal(await git(["-C", made.body.path, "config", "--local", "checkout.workers"]), "3");
        for (const checkoutWorkers of [0, 1.5]) {
            assert.throws(() => createRepoService({ root: fx.root, repos: {}, checkoutWorkers }), /checkoutWorkers must be a whole number from 1/);
        }
    });

    it("answers a failure it did not expect in its own words, and logs what went wrong", async () => {
        const fx = await fixture();
        const events = [];
        const svc = await serviceFor(fx, {
            repos: { broken: { remote: "https://example.com/team/broken.git", upstream: path.join(fx.root, "no-such-upstream.git") } },
            log: (entry) => events.push(entry),
        });
        const made = await svc.call("POST", "/v1/clones", { rootSessionId: "tree-x", repo: "broken" });
        assert.deepEqual([made.status, made.body.error.code], [500, "INTERNAL"]);
        assert.doesNotMatch(made.body.error.message, /fetch|no-such-upstream|git /, "no git command line reaches the caller");
        const logged = events.find((entry) => entry.event === "request.failed");
        assert.deepEqual([logged?.method, logged?.path], ["POST", "/v1/clones"]);
        assert.match(logged.message, /no-such-upstream/, "the log has what git said");
    });
});

describe("repo service: removing a clone", () => {
    it("keeps the tree's folder while anything else is in it", async () => {
        const fx = await fixture();
        const svc = await serviceFor(fx);
        await svc.call("POST", "/v1/clones", { rootSessionId: "tree-c", repo: "app" });
        fs.mkdirSync(path.join(fx.root, "sessions/tree-c/notes"));
        assert.equal((await svc.call("DELETE", "/v1/clones", { rootSessionId: "tree-c", repo: "app" })).body.deleted, true);
        assert.equal(fs.existsSync(path.join(fx.root, "sessions/tree-c/app")), false);
        assert.ok(fs.existsSync(path.join(fx.root, "sessions/tree-c/notes")), "the other folder and the tree stay");
    });
});

describe("repo service: leases", () => {
    const lease = (svc, sessionId, rootSessionId, workerNodeId, checkout = "sessions/tree-a/app") =>
        svc.call("POST", "/v1/leases", { checkout, sessionId, rootSessionId, workerNodeId, turnIndex: 1 }).then((r) => r.body);

    it("one tree per clone: another tree is refused before and after the owner releases; a child is let in; cleanup waits for live entries (R1, R2)", async () => {
        const fx = await fixture();
        const svc = await serviceFor(fx);
        await svc.call("POST", "/v1/clones", { rootSessionId: "tree-a", repo: "app" });
        const owner = await lease(svc, "a1", "tree-a", "w1");
        assert.deepEqual(owner, { ok: true, adopt: { agents: true, skills: false, instructions: true } });

        assert.equal((await lease(svc, "b1", "tree-b", "w2")).code, "WORKSPACE_IN_USE");
        await svc.call("DELETE", "/v1/leases", { checkout: "sessions/tree-a/app", sessionId: "a1" });
        assert.equal((await lease(svc, "b1", "tree-b", "w2")).code, "WORKSPACE_IN_USE", "released is not freed");

        assert.equal((await lease(svc, "a1-child", "tree-a", "w2")).ok, true, "a child of the tree attaches");
        const refused = await svc.call("DELETE", "/v1/clones", { rootSessionId: "tree-a", repo: "app" });
        assert.equal(refused.status, 409);
        assert.equal(refused.body.error.code, "CHECKOUT_IN_USE");
        assert.ok(fs.existsSync(path.join(fx.root, "sessions/tree-a/app")), "the refused cleanup deleted nothing");

        await svc.call("DELETE", "/v1/leases", { checkout: "sessions/tree-a/app", sessionId: "a1-child" });
        assert.equal((await svc.call("DELETE", "/v1/clones", { rootSessionId: "tree-a", repo: "app" })).body.deleted, true);
        assert.equal(fs.existsSync(path.join(fx.root, "sessions/tree-a/app")), false);
        assert.equal(fs.existsSync(path.join(fx.root, "sessions/tree-a")), false, "the tree's folder goes with its last clone");
        // The other tree is no longer refused as "in use": the checkout is
        // gone, and the tree makes its own clone.
        assert.equal((await lease(svc, "b1", "tree-b", "w2")).code, "WORKSPACE_FOLDER_MISSING");
        await svc.call("POST", "/v1/clones", { rootSessionId: "tree-b", repo: "app" });
        assert.equal((await lease(svc, "b1", "tree-b", "w2", "sessions/tree-b/app")).ok, true);
    });

    it("a release deletes only the holder's own entry: a late one from another worker or an older turn keeps it (review R5)", async () => {
        const fx = await fixture();
        const svc = await serviceFor(fx);
        await svc.call("POST", "/v1/clones", { rootSessionId: "tree-a", repo: "app" });
        const checkout = "sessions/tree-a/app";
        // The session moved: worker 2 attached in turn 4 after worker 1's turn 3.
        await svc.call("POST", "/v1/leases", { checkout, sessionId: "a1", rootSessionId: "tree-a", workerNodeId: "w1", turnIndex: 3 });
        await svc.call("POST", "/v1/leases", { checkout, sessionId: "a1", rootSessionId: "tree-a", workerNodeId: "w2", turnIndex: 4 });

        const late = await svc.call("DELETE", "/v1/leases", { checkout, sessionId: "a1", workerNodeId: "w1", turnIndex: 4 });
        assert.deepEqual(late.body, { deleted: false, reason: "another worker holds the entry" });
        const older = await svc.call("DELETE", "/v1/leases", { checkout, sessionId: "a1", workerNodeId: "w2", turnIndex: 3 });
        assert.deepEqual(older.body, { deleted: false, reason: "a newer turn holds the entry" });
        const refused = await svc.call("DELETE", "/v1/clones", { rootSessionId: "tree-a", repo: "app" });
        assert.equal(refused.body.error.code, "CHECKOUT_IN_USE", "the kept entry still guards the clone");

        const own = await svc.call("DELETE", "/v1/leases", { checkout, sessionId: "a1", workerNodeId: "w2", turnIndex: 5 });
        assert.deepEqual(own.body, { deleted: true });
        assert.equal((await svc.call("DELETE", "/v1/clones", { rootSessionId: "tree-a", repo: "app" })).body.deleted, true);
    });

    it("lock files stay while any entry is live and go when every entry is dead (R5)", async () => {
        const fx = await fixture();
        const svc = await serviceFor(fx, { entryTtlMs: 60_000 });
        const { body } = await svc.call("POST", "/v1/clones", { rootSessionId: "tree-a", repo: "app" });
        const lock = path.join(body.path, ".git", "index.lock");
        const refLock = path.join(body.path, ".git", "refs", "heads", "main.lock");
        await lease(svc, "parent", "tree-a", "w1");
        await lease(svc, "child", "tree-a", "w2");
        fs.writeFileSync(lock, "");
        fs.writeFileSync(refLock, "");

        assert.equal((await lease(svc, "child", "tree-a", "w2")).removedLocks, undefined, "the child's attach keeps the parent's lock");
        svc.alive.delete("w1");
        assert.equal((await lease(svc, "child", "tree-a", "w2")).removedLocks, undefined, "a live child entry keeps the locks");
        assert.ok(fs.existsSync(lock));

        svc.alive.delete("w2");
        svc.advance(61_000); // and too old, as well as on a missing worker
        const cleared = await lease(svc, "child", "tree-a", "w3");
        assert.deepEqual(cleared.removedLocks.sort(), [path.join(".git", "index.lock"), path.join(".git", "refs", "heads", "main.lock")]);
        assert.equal(fs.existsSync(lock) || fs.existsSync(refLock), false);
        assert.deepEqual(svc.service.state().leases["sessions/tree-a/app"].map((e) => [e.sessionId, e.workerNodeId]), [["child", "w3"]],
            "dead entries are dropped");
    });
});

describe("repo service: mirror maintenance (G2)", () => {
    it("runs named operations only, with the admin token; every operation keeps a borrowing clone fsck-clean", async () => {
        const fx = await fixture({ layout: "packed" });
        const admin = { authorization: "Bearer admin-secret" };
        const svc = await serviceFor(fx, { adminToken: "admin-secret" });
        let clone;
        await fx.createUnreachableObjects({
            // The clone borrows the commit through its alternates: exactly the object a bad prune would drop.
            prepare: async (commit) => {
                clone = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-g2", repo: "app" })).body.path;
                await git(["-C", clone, "checkout", "-q", "--detach", commit]);
            },
        });
        // Workers, and so agent shells, can reach the service: no token, no maintenance.
        assert.equal((await svc.call("POST", "/v1/maintenance", { repo: "app", operation: "gc" })).body.error.code, "ADMIN_REQUIRED");
        assert.equal((await svc.call("POST", "/v1/maintenance", { repo: "app", operation: "gc" }, { authorization: "Bearer wrong" })).body.error.code, "ADMIN_REQUIRED");
        assert.equal((await svc.call("POST", "/v1/mirrors/fetch", { repo: "app" })).body.error.code, "ADMIN_REQUIRED");
        // Git arguments are never accepted: the forms that got past an argument filter cannot be sent at all.
        for (const body of [{ repo: "app", args: ["gc", "--prun=now"] }, { repo: "app", operation: "prune" }, { repo: "app", operation: "gc --prune=now" }]) {
            const refused = await svc.call("POST", "/v1/maintenance", body, admin);
            assert.equal(refused.status, 400, JSON.stringify(body));
            assert.equal(refused.body.error.code, "MAINTENANCE_UNKNOWN");
        }
        for (const operation of Object.keys(MAINTENANCE_OPERATIONS)) {
            const ran = await svc.call("POST", "/v1/maintenance", { repo: "app", operation }, admin);
            assert.equal(ran.status, 200, `${operation}: ${JSON.stringify(ran.body)}`);
        }
        const fsck = await tryGit(["-C", clone, "fsck", "--full"]);
        assert.equal(fsck.ok, true, fsck.stderr);
        assert.equal((await svc.call("POST", "/v1/mirrors/fetch", { repo: "app" }, admin)).body.fetched, true);

        const off = await serviceFor(fx);
        assert.equal((await off.call("POST", "/v1/maintenance", { repo: "app", operation: "gc" }, admin)).body.error.code, "ADMIN_DISABLED");
    });

    it("a fetch whose ref packing fails still succeeds, and logs the failure", async () => {
        const fx = await fixture();
        const events = [];
        const svc = await serviceFor(fx, {
            adminToken: "admin-secret",
            log: (entry) => events.push(entry),
            runGit: (args) => (args.includes("pack-refs") ? Promise.reject(new Error("packed-refs.lock exists")) : git(args)),
        });
        const fetched = await svc.call("POST", "/v1/mirrors/fetch", { repo: "app" }, { authorization: "Bearer admin-secret" });
        assert.equal(fetched.status, 200, JSON.stringify(fetched.body));
        assert.equal(fetched.body.fetched, true);
        assert.deepEqual(events.filter((e) => e.event === "mirror.pack_refs_failed").map((e) => [e.repo, e.message]),
            [["app", "packed-refs.lock exists"]]);
    });

    it("every named operation pins gc.pruneExpire=never or keeps unreachable objects", () => {
        for (const [name, args] of Object.entries(MAINTENANCE_OPERATIONS)) {
            assert.ok(args.includes("gc.pruneExpire=never") || args.includes("-k"), name);
            assert.ok(!args.some((arg) => /^--(prune|expire)=(?!never)/.test(arg) || /expiration=(?!never)/.test(arg)), name);
        }
    });

    it("the maintenance after a refresh rolls many packs into few, writes a multi-pack index and a commit graph, and keeps an object no ref reaches", async () => {
        const fx = await fixture();
        const events = [];
        const admin = { authorization: "Bearer admin-secret" };
        const svc = await serviceFor(fx, { repos: { kept: { remote: fx.remote } }, adminToken: "admin-secret", log: (entry) => events.push(entry) });
        await svc.service.prepare();
        const mirror = path.join(fx.root, "repos", "kept.git");
        const packs = () => fs.readdirSync(path.join(mirror, "objects", "pack")).filter((name) => name.endsWith(".pack")).length;
        const fetchMirror = async () => assert.equal((await svc.call("POST", "/v1/mirrors/fetch", { repo: "kept" }, admin)).body.fetched, true);
        // Each fetch keeps what it brings as a pack of its own, however few objects: none is left loose.
        for (let round = 1; round <= 3; round += 1) {
            await fx.pushUpstream({ branch: "main" });
            await fetchMirror();
            assert.equal(packs(), 1 + round);
        }
        assert.equal((await countObjects(mirror)).loose, 0);
        // A branch the upstream deletes leaves its commit in the mirror, reached by no ref; a clone borrows it.
        const gone = await fx.pushUpstream({ branch: "feature/gone" });
        await fetchMirror();
        const clone = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-kept", repo: "kept" })).body.path;
        await git(["-C", clone, "checkout", "-q", "--detach", gone]);
        await git(["-C", fx.remote, "update-ref", "-d", "refs/heads/feature/gone"]);
        await fetchMirror();
        assert.equal((await tryGit(["-C", mirror, "rev-parse", "--verify", "-q", "refs/heads/feature/gone"])).ok, false, "the fetch pruned the branch");
        const before = packs();
        assert.equal(before, 5);

        await svc.service.refresh();
        const after = packs();
        assert.ok(after < before, `${after} packs after maintenance, ${before} before`);
        assert.ok(fs.existsSync(path.join(mirror, "objects", "pack", "multi-pack-index")), "a multi-pack index");
        assert.ok(fs.existsSync(path.join(mirror, "objects", "info", "commit-graphs", "commit-graph-chain")), "a commit graph");
        const fsck = await tryGit(["-C", mirror, "fsck", "--connectivity-only"]);
        assert.equal(fsck.ok, true, fsck.stderr);
        for (const object of [gone, `${gone}^{tree}`]) {
            assert.equal((await tryGit(["-C", mirror, "cat-file", "-e", object])).ok, true, `${object} is still in the mirror`);
        }
        const borrowing = await tryGit(["-C", clone, "fsck", "--full"]);
        assert.equal(borrowing.ok, true, borrowing.stderr);
        assert.deepEqual(events.filter((entry) => entry.event.startsWith("mirror.maintenance")), []);
        assert.deepEqual(events.filter((entry) => entry.event === "mirror.maintained").map(({ repo, reason, packsBefore, packsAfter }) => ({ repo, reason, packsBefore, packsAfter })),
            [{ repo: "kept", reason: "no_multi_pack_index", packsBefore: before, packsAfter: after }]);
    });
});

/**
 * A repo service with a git that runs nothing, serving `made` (mirror folders
 * there) and `missing` (none yet): `init` makes the folder, a repack leaves
 * one pack and a multi-pack index, a commit graph write leaves its chain
 * file. Each call is recorded with the mirror it names; a call of a mirror
 * while another call of that mirror runs is an overlap. `hold("<mirror>
 * <git command>")` keeps the next such call waiting until its `resolve()`;
 * `failures` makes such calls fail with the given stderr. With `env`, the
 * service comes from createRepoServiceFromEnv.
 */
async function fakeMirrors({ made = [], missing = [], env, ...extra } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-mirrors-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const name of made) fs.mkdirSync(path.join(root, "repos", `${name}.git`, "objects", "pack"), { recursive: true });
    const fake = { root, clock: 1_000_000, calls: [], overlaps: [], events: [], holds: new Map(), failures: new Map(), running: new Map() };
    const command = (args) => {
        for (let i = 0; i < args.length; i += 1) {
            if (args[i] === "-C" || args[i] === "-c") i += 1;
            else return args[i];
        }
        return null;
    };
    const runGit = async (args) => {
        const verb = command(args);
        const dir = args[0] === "-C" ? args[1] : verb === "init" ? args.at(-1) : null;
        const mirror = dir ? path.basename(dir, ".git") : null;
        fake.calls.push({ mirror, verb, args });
        if (!mirror) return "";
        if (fake.running.get(mirror)) fake.overlaps.push(`${mirror} ${verb}`);
        fake.running.set(mirror, (fake.running.get(mirror) ?? 0) + 1);
        try {
            const key = `${mirror} ${verb}`;
            const hold = fake.holds.get(key);
            fake.holds.delete(key);
            await hold?.promise;
            const failure = fake.failures.get(key);
            if (failure) throw Object.assign(new Error(`git ${args.join(" ")} failed: ${failure}`), { stderr: failure });
            const objects = path.join(dir, "objects");
            if (verb === "init") fs.mkdirSync(path.join(objects, "pack"), { recursive: true });
            if (verb === "repack") {
                for (const name of fs.readdirSync(path.join(objects, "pack"))) fs.rmSync(path.join(objects, "pack", name));
                for (const name of [`pack-${"f".repeat(40)}.pack`, "multi-pack-index"]) fs.writeFileSync(path.join(objects, "pack", name), "");
            }
            if (verb === "commit-graph") {
                fs.mkdirSync(path.join(objects, "info", "commit-graphs"), { recursive: true });
                fs.writeFileSync(path.join(objects, "info", "commit-graphs", "commit-graph-chain"), "");
            }
            return "";
        } finally {
            fake.running.set(mirror, fake.running.get(mirror) - 1);
        }
    };
    const options = {
        runGit,
        now: () => fake.clock,
        log: (entry) => fake.events.push(entry),
        ...extra,
    };
    const repos = Object.fromEntries([...made, ...missing].map((name) => [name, { remote: `https://example.test/team/${name}.git` }]));
    fake.service = env
        ? createRepoServiceFromEnv({ REPO_SERVICE_ROOT: root, REPO_SERVICE_REPOS: JSON.stringify(repos), REPO_SERVICE_STATE_FILE: path.join(root, "state.json"), ...env }, options)
        : createRepoService({ root, repos, ...options });
    const url = await fake.service.listen();
    cleanups.push(() => fake.service.close());
    fake.call = async (method, pathname, body, headers = {}) => {
        const response = await fetch(new URL(pathname, url), { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
        return { status: response.status, body: await response.json() };
    };
    fake.hold = (key) => {
        let resolve;
        fake.holds.set(key, { promise: new Promise((done) => { resolve = done; }) });
        return { resolve: () => resolve() };
    };
    let packNumber = 0;
    fake.addPacks = (name, count) => {
        for (let i = 0; i < count; i += 1) {
            packNumber += 1;
            fs.writeFileSync(path.join(root, "repos", `${name}.git`, "objects", "pack", `pack-${packNumber.toString(16).padStart(40, "0")}.pack`), "");
        }
    };
    fake.verbs = (name) => fake.calls.filter((call) => call.mirror === name).map((call) => call.verb);
    fake.maintained = () => fake.events.filter((entry) => entry.event.startsWith("mirror.maint")).map(({ event, repo, reason }) => [event, repo, reason]);
    return fake;
}

/** Resolves once `check()` holds; polls for up to five seconds. */
async function waitFor(check) {
    for (const until = Date.now() + 5000; !check();) {
        if (Date.now() > until) throw new Error(`timed out waiting for ${check}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

describe("repo service: keeping mirrors fresh", () => {
    const fullFetch = (mirror) => ["-C", mirror, "-c", "fetch.showForcedUpdates=false", "-c", "fetch.unpackLimit=1",
        "fetch", "-q", "--prune", "--no-write-fetch-head", "origin"];

    it("every full fetch of a mirror keeps what it gets as a pack, checks no forced update and writes no FETCH_HEAD", async () => {
        const fx = await fixture();
        const seen = [];
        const upstream = pathToFileURL(fx.remote).href;
        const svc = await serviceFor(fx, {
            repos: { fresh: { remote: fx.remote } },
            adminToken: "admin-secret",
            publicUrl: "http://127.0.0.1:9",
            registerPrefixes: [`${pathToFileURL(path.dirname(fx.remote)).href}/`],
            maintenance: false,
            runGit: (args) => { seen.push(args); return git(args); },
        });
        const fresh = path.join(fx.root, "repos", "fresh.git");
        const packs = (mirror) => fs.readdirSync(path.join(mirror, "objects", "pack")).filter((name) => name.endsWith(".pack")).length;
        // The first mirror, a refresh and the admin fetch: each keeps a pack, even of a handful of objects.
        await svc.service.prepare();
        assert.deepEqual([packs(fresh), (await countObjects(fresh)).loose], [1, 0]);
        await fx.pushUpstream({ branch: "main" });
        await svc.service.refresh();
        assert.deepEqual([packs(fresh), (await countObjects(fresh)).loose], [2, 0]);
        await fx.pushUpstream({ branch: "main" });
        const fetched = await svc.call("POST", "/v1/mirrors/fetch", { repo: "fresh" }, { authorization: "Bearer admin-secret" });
        assert.equal(fetched.status, 200, JSON.stringify(fetched.body));
        assert.deepEqual([packs(fresh), (await countObjects(fresh)).loose], [3, 0]);
        // A repo added at run time whose mirror an earlier run left behind is fetched the same way.
        const leftover = path.join(fx.root, "repos", "leftover.git");
        await git(["init", "-q", "--bare", leftover]);
        await git(["-C", leftover, "config", "remote.origin.url", upstream]);
        await git(["-C", leftover, "config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*"]);
        await git(["-C", leftover, "config", "--add", "remote.origin.fetch", "+refs/tags/*:refs/tags/*"]);
        const added = await svc.call("POST", "/v1/repos", { upstream, name: "leftover" });
        assert.equal(added.body.status, "added", JSON.stringify(added.body));

        const fetches = seen.filter((args) => args[0] === "-C" && args.includes("fetch") && args.at(-1) === "origin");
        assert.deepEqual(fetches, [fullFetch(fresh), fullFetch(fresh), fullFetch(fresh), fullFetch(leftover)]);
        assert.equal(await git(["-C", leftover, "rev-parse", "refs/heads/main"]), await git(["-C", fx.remote, "rev-parse", "refs/heads/main"]));
        for (const mirror of [fresh, leftover]) assert.equal(fs.existsSync(path.join(mirror, "FETCH_HEAD")), false, `no FETCH_HEAD in ${mirror}`);
    });

    it("runs a mirror's full git operations one at a time: a refresh, an admin fetch and a maintenance call wait for one another; other mirrors go on", async () => {
        const fake = await fakeMirrors({ made: ["a", "b"], adminToken: "admin-secret", maintenance: false });
        const admin = { authorization: "Bearer admin-secret" };
        const refreshing = fake.hold("a fetch");
        const refreshed = fake.service.refresh();
        await waitFor(() => fake.verbs("a").includes("fetch"));
        const adminFetch = fake.call("POST", "/v1/mirrors/fetch", { repo: "a" }, admin);
        const maintenance = fake.call("POST", "/v1/maintenance", { repo: "a", operation: "gc" }, admin);
        assert.equal((await fake.call("POST", "/v1/mirrors/fetch", { repo: "b" }, admin)).status, 200, "another mirror is fetched meanwhile");
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual(fake.verbs("a"), ["fetch"], "nothing else runs on a while its refresh fetches");
        refreshing.resolve();
        await refreshed;
        assert.deepEqual([(await adminFetch).status, (await maintenance).status], [200, 200]);
        assert.deepEqual(fake.verbs("a").slice(0, 3), ["fetch", "ls-remote", "pack-refs"], "the refresh ends before the next one starts");
        assert.deepEqual(fake.verbs("a").slice(3).sort(), ["fetch", "gc", "pack-refs"]);
        assert.deepEqual(fake.overlaps, []);
    });

    it("makes a missing mirror once when two calls ask for it at once, and runs their fetches after it, one at a time", async () => {
        const fake = await fakeMirrors({ missing: ["c"], adminToken: "admin-secret", maintenance: false });
        const admin = { authorization: "Bearer admin-secret" };
        const making = fake.hold("c fetch");
        const first = fake.call("POST", "/v1/mirrors/fetch", { repo: "c" }, admin);
        await waitFor(() => fake.verbs("c").includes("fetch"));
        const second = fake.call("POST", "/v1/mirrors/fetch", { repo: "c" }, admin);
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual(fake.verbs("c").filter((verb) => verb !== "config"), ["init", "fetch"], "nothing else runs while the first mirror fetches");
        making.resolve();
        assert.deepEqual([(await first).status, (await second).status], [200, 200]);
        assert.deepEqual(fake.verbs("c").filter((verb) => verb === "init" || verb === "fetch"), ["init", "fetch", "fetch", "fetch"]);
        assert.deepEqual(fake.overlaps, []);
    });

    it("maintains a mirror after its refresh when it is due, and only then, with arguments that drop no object", async () => {
        const fake = await fakeMirrors({ made: ["app"], env: { REPO_SERVICE_MAINTENANCE_PACKS: "4", REPO_SERVICE_MAINTENANCE_HOURS: "2" } });
        const mirror = path.join(fake.root, "repos", "app.git");
        fake.addPacks("app", 2);
        await fake.service.refresh();
        assert.deepEqual(fake.verbs("app"), ["fetch", "ls-remote", "pack-refs", "repack", "commit-graph"], "maintenance follows the refresh");
        assert.deepEqual(fake.calls.filter((call) => call.verb === "repack" || call.verb === "commit-graph").map((call) => call.args), [
            ["-C", mirror, "-c", "gc.pruneExpire=never", "-c", "pack.threads=2", "-c", "pack.windowMemory=256m",
            "repack", "-d", "-q", "--geometric=2", "--write-midx"],
            ["-C", mirror, "commit-graph", "write", "--reachable", "--split", "--no-progress"],
        ], "a geometric repack that prunes nothing, then the commit graph");
        const { reason, packsBefore, packsAfter, durationMs } = fake.events.find((entry) => entry.event === "mirror.maintained");
        assert.deepEqual({ reason, packsBefore, packsAfter, durationMs }, { reason: "no_multi_pack_index", packsBefore: 2, packsAfter: 1, durationMs: 0 });

        await fake.service.refresh();
        assert.equal(fake.maintained().length, 1, "not due: a multi-pack index, a commit graph, one pack, no time passed");
        fs.rmSync(path.join(mirror, "objects", "info", "commit-graphs"), { recursive: true });
        await fake.service.refresh();
        // What a repack cut short leaves behind is no pack.
        for (let i = 0; i < 3; i += 1) fs.writeFileSync(path.join(mirror, "objects", "pack", `.tmp-9-pack-${String(i).repeat(40)}.pack`), "");
        await fake.service.refresh();
        assert.equal(fake.maintained().length, 2);
        fake.addPacks("app", 3);
        await fake.service.refresh();
        fake.clock += 2 * 60 * 60 * 1000 - 1;
        await fake.service.refresh();
        assert.equal(fake.maintained().length, 3, "not due a moment before REPO_SERVICE_MAINTENANCE_HOURS");
        fake.clock += 1;
        await fake.service.refresh();
        assert.deepEqual(fake.maintained(), [
            ["mirror.maintained", "app", "no_multi_pack_index"],
            ["mirror.maintained", "app", "no_commit_graph"],
            ["mirror.maintained", "app", "packs"],
            ["mirror.maintained", "app", "interval"],
        ]);
        assert.deepEqual(fake.overlaps, []);
    });

    it("maintains no mirror with REPO_SERVICE_MAINTENANCE=off", async () => {
        const fake = await fakeMirrors({ made: ["app"], env: { REPO_SERVICE_MAINTENANCE: "off" } });
        fake.addPacks("app", 40);
        await fake.service.refresh();
        fake.clock += 48 * 60 * 60 * 1000;
        await fake.service.refresh();
        assert.deepEqual(fake.verbs("app").filter((verb) => verb === "fetch"), ["fetch", "fetch"], "the refreshes still fetch");
        assert.deepEqual(fake.verbs("app").filter((verb) => verb === "repack" || verb === "commit-graph"), []);
        assert.deepEqual(fake.maintained(), []);
    });

    it("a failed maintenance is logged and fails no refresh; that mirror is not tried again before the interval", async () => {
        const fake = await fakeMirrors({ made: ["app"] });
        fake.failures.set("app repack", "fatal: no space left on device");
        await fake.service.refresh();
        assert.deepEqual(fake.verbs("app"), ["fetch", "ls-remote", "pack-refs", "repack"]);
        const failed = fake.events.filter((entry) => entry.event === "mirror.maintenance_failed").map(({ repo, reason, packsBefore, message }) => ({ repo, reason, packsBefore, message }));
        assert.deepEqual(failed, [{ repo: "app", reason: "no_multi_pack_index", packsBefore: 0, message: "fatal: no space left on device" }]);
        fake.failures.clear();
        await fake.service.refresh();
        assert.equal(fake.verbs("app").filter((verb) => verb === "repack").length, 1, "not again at the next refresh");
        fake.clock += 24 * 60 * 60 * 1000;
        await fake.service.refresh();
        assert.deepEqual(fake.maintained(), [["mirror.maintenance_failed", "app", "no_multi_pack_index"], ["mirror.maintained", "app", "no_multi_pack_index"]]);
    });
});

describe("repo service: links a session can plant", () => {
    it("cleanup refuses to delete through a linked tree folder; lock removal skips a linked .git", async () => {
        const fx = await fixture();
        const svc = await serviceFor(fx, { entryTtlMs: 1000 });
        const made = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-l", repo: "app" })).body;
        // The session swaps its tree folder for a link to somewhere else.
        const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "ps-link-target-"));
        cleanups.push(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
        fs.mkdirSync(path.join(elsewhere, "app"));
        fs.writeFileSync(path.join(elsewhere, "app", "precious.txt"), "keep");
        fs.renameSync(path.join(fx.root, "sessions/tree-l"), path.join(fx.root, "sessions/tree-l.real"));
        fs.symlinkSync(elsewhere, path.join(fx.root, "sessions/tree-l"));
        const refused = await svc.call("DELETE", "/v1/clones", { rootSessionId: "tree-l", repo: "app" });
        assert.equal(refused.status, 409);
        assert.equal(refused.body.error.code, "CHECKOUT_UNSAFE");
        assert.ok(fs.existsSync(path.join(elsewhere, "app", "precious.txt")), "nothing behind the link was deleted");
        fs.unlinkSync(path.join(fx.root, "sessions/tree-l"));
        fs.renameSync(path.join(fx.root, "sessions/tree-l.real"), path.join(fx.root, "sessions/tree-l"));

        // The session swaps its .git for a link to the mirror, which has a lock file.
        const mirrorLock = path.join(fx.mirror, "packed-refs.lock");
        fs.writeFileSync(mirrorLock, "");
        cleanups.push(() => fs.rmSync(mirrorLock, { force: true }));
        fs.renameSync(path.join(made.path, ".git"), path.join(made.path, ".git.real"));
        fs.symlinkSync(fx.mirror, path.join(made.path, ".git"));
        const lease = (sessionId, worker) => svc.call("POST", "/v1/leases", { checkout: "sessions/tree-l/app", sessionId, rootSessionId: "tree-l", workerNodeId: worker, turnIndex: 0 }).then((r) => r.body);
        await lease("l1", "w1");
        svc.alive.delete("w1");
        svc.advance(2_000);
        const next = await lease("l2", "w2");
        assert.equal(next.ok, true);
        assert.equal(next.removedLocks, undefined, "no lock removal through a linked .git");
        assert.ok(fs.existsSync(mirrorLock), "the mirror's lock file is intact");
        assert.equal((await svc.call("POST", "/v1/leases", { checkout: "sessions/tree-l/app/src", sessionId: "l3", rootSessionId: "tree-l", workerNodeId: "w2", turnIndex: 0 })).status, 400,
            "a lease names an exact checkout");
    });
});

describe("repo service: credentials (G6)", () => {
    it("the per-clone helper wins over a global one; a clone without it cannot push; other hosts get no token", async () => {
        const fx = await fixture();
        const tokens = await startGitTokenServer({ projectRoot: fx.root });
        cleanups.push(() => tokens.close());
        const remoteUrl = tokens.url("remotes/app.git");
        // The service's URL is not known until it listens; the helper reads it at run time.
        const env = { REPO_SERVICE_URL: "" };
        const svc = await serviceFor(fx, {
            repos: { app: { remote: remoteUrl } },
            mintToken: () => tokens.mintToken(),
            credentialHelper: `!REPO_SERVICE_URL="$PS_TEST_REPO_SERVICE_URL" '${process.execPath}' '${HELPER}'`,
        });
        env.REPO_SERVICE_URL = svc.url;
        const globalConfig = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ps-g6-")), "gitconfig");
        cleanups.push(() => fs.rmSync(path.dirname(globalConfig), { recursive: true, force: true }));
        fs.writeFileSync(globalConfig, "[credential]\n\thelper = \"!f() { echo username=x; echo password=wrong-token; }; f\"\n");
        const withGlobal = { GIT_CONFIG_GLOBAL: globalConfig, PS_TEST_REPO_SERVICE_URL: svc.url };

        const serviceClone = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-g6", repo: "app" })).body.path;
        await git(["-C", serviceClone, "commit", "-q", "--allow-empty", "-m", "g6 via the per-clone helper"], { env: withGlobal });
        const pushed = await tryGit(["-C", serviceClone, "push", "-q", "origin", "HEAD:refs/heads/agent/g6"], { env: withGlobal });
        assert.equal(pushed.ok, true, `the per-clone helper's token wins: ${pushed.stderr}`);

        const plain = await fx.cloneSession({ rootSessionId: "tree-plain", originUrl: remoteUrl });
        await git(["-C", plain, "commit", "-q", "--allow-empty", "-m", "no per-clone helper"], { env: withGlobal });
        const refused = await tryGit(["-C", plain, "push", "-q", "origin", "HEAD:refs/heads/agent/plain"], { env: withGlobal });
        assert.equal(refused.ok, false, "a clone without the per-clone helper cannot push");

        // Async, so this process keeps serving the repo service the helper calls.
        const fill = (host, pathName) => new Promise((resolve) => {
            const child = spawn("git", ["-C", serviceClone, "credential", "fill"], { env: gitEnv({ ...withGlobal, GIT_TERMINAL_PROMPT: "0" }) });
            let stdout = "";
            child.stdout.on("data", (chunk) => { stdout += chunk; });
            child.on("close", () => resolve(stdout));
            child.stdin.end(`protocol=${new URL(remoteUrl).protocol.replace(":", "")}\nhost=${host}\npath=${pathName}\n\n`);
        });
        const own = await fill(new URL(remoteUrl).host, "remotes/app.git");
        assert.match(own, /password=/, "the clone's own remote gets a token (the helper is reachable)");
        const other = await fill("evil.example", "x.git");
        assert.ok(!/password=/.test(other), `no token for another host: ${other}`);
    });

    it("git in a clone never goes through the deployment's runGit, which may add credentials", async () => {
        const fx = await fixture();
        const seen = [];
        const svc = await serviceFor(fx, { runGit: (args) => { seen.push(args); return git(args); } });
        const made = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-own", repo: "app" })).body;
        const lease = { checkout: made.workspace.folder, sessionId: "s1", rootSessionId: "tree-own", workerNodeId: "w1", turnIndex: 1 };
        assert.equal((await svc.call("POST", "/v1/leases", lease)).body.ok, true);
        await svc.call("DELETE", "/v1/leases", lease);
        assert.equal((await svc.call("DELETE", "/v1/clones", { rootSessionId: "tree-own", repo: "app" })).body.deleted, true);
        await svc.service.refresh();
        assert.ok(seen.some((args) => args.includes("fetch")), "the mirror's git still does");
        assert.deepEqual(seen.filter((args) => args[0] === "clone" || args.some((arg) => String(arg).startsWith(made.path))), []);
    });
});

describe("provider, tools and register()", () => {
    it("checks the export marker, leases only session clones, passes adopt through, and releases", async () => {
        const fx = await fixture();
        const svc = await serviceFor(fx);
        await svc.call("POST", "/v1/clones", { rootSessionId: "tree-p", repo: "app" });
        const provider = createRepoWorkspaceProvider({ roots: [{ name: "fx", path: fx.root }], serviceUrls: { fx: svc.url } });
        const req = (folder, extra = {}) => ({ sessionId: "p1", rootSessionId: "tree-p", workerNodeId: "w1", turnIndex: 0, revision: 1, workspace: { schema: 1, root: "fx", ...(folder ? { folder } : {}) }, ...extra });

        const attached = await provider.ensureAttached(req("sessions/tree-p/app"));
        assert.deepEqual(attached, { ok: true, path: path.join(fx.root, "sessions/tree-p/app"), adopt: { agents: true, skills: false, instructions: true } });
        assert.equal(svc.service.state().leases["sessions/tree-p/app"].length, 1);
        assert.deepEqual(await provider.ensureAttached(req("sessions/tree-p/app", { rootSessionId: "tree-q" })),
            { ok: false, code: "WORKSPACE_IN_USE", message: "sessions/tree-p/app belongs to session tree tree-p" });
        assert.equal((await provider.ensureAttached({ ...req("x"), workspace: { schema: 1, root: "nope" } })).code, "WORKSPACE_ROOT_UNKNOWN");
        // Only session clones: the root, a tree folder and other folders are refused.
        for (const folder of [undefined, "markers", "sessions", "sessions/tree-p", "repos/app.git"]) {
            assert.equal((await provider.ensureAttached(req(folder))).code, "WORKSPACE_PATH_INVALID", `refused: ${folder}`);
        }
        assert.equal((await provider.ensureAttached(req("sessions/tree-p/app/missing"))).code, "WORKSPACE_FOLDER_MISSING");
        // A subfolder of a clone, or a link into one, leases the clone that contains it.
        fs.mkdirSync(path.join(fx.root, "sessions/tree-p/app/src"));
        assert.equal((await provider.ensureAttached(req("sessions/tree-p/app/src", { rootSessionId: "tree-q", sessionId: "q1" }))).code, "WORKSPACE_IN_USE",
            "another tree cannot use a subfolder of the clone");
        fs.mkdirSync(path.join(fx.root, "sessions/tree-q"), { recursive: true });
        fs.symlinkSync(path.join(fx.root, "sessions/tree-p/app"), path.join(fx.root, "sessions/tree-q/borrowed"));
        assert.equal((await provider.ensureAttached(req("sessions/tree-q/borrowed", { rootSessionId: "tree-q", sessionId: "q1" }))).code, "WORKSPACE_IN_USE",
            "nor a link into it");
        const child = await provider.ensureAttached(req("sessions/tree-p/app/src", { sessionId: "p1-child" }));
        assert.equal(child.ok, true);
        assert.deepEqual(svc.service.state().leases["sessions/tree-p/app"].map((e) => e.sessionId).sort(), ["p1", "p1-child"], "the subfolder session holds an entry on the clone");
        await provider.release(req("sessions/tree-p/app/src", { sessionId: "p1-child" }));

        await provider.release(req("sessions/tree-p/app"));
        assert.equal(svc.service.state().leases["sessions/tree-p/app"], undefined, "released, the subfolder session's entry included");

        fs.rmSync(path.join(fx.root, ".pilotswarm-export"));
        const unmounted = await provider.ensureAttached(req("sessions/tree-p/app"));
        assert.equal(unmounted.code, "WORKSPACE_NOT_MOUNTED");
        assert.ok(unmounted.retryAfterMs > 0);
        fs.writeFileSync(path.join(fx.root, ".pilotswarm-export"), "");

        await svc.service.close();
        const down = await provider.ensureAttached(req("sessions/tree-p/app"));
        assert.equal(down.code, "WORKSPACE_ATTACH_FAILED");
    });

    it("the tools make, list and remove clones for the calling session's tree", async () => {
        const fx = await fixture();
        const svc = await serviceFor(fx);
        const tools = createRepoTools({ serviceUrl: svc.url, getCatalog: () => ({ getSession: async (id) => ({ sessionId: id, rootSessionId: "tree-root" }) }) });
        const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
        const child = { durableSessionId: "child-session" };
        const made = JSON.parse(await byName.create_session_clone.handler({ repo: "app" }, child));
        assert.deepEqual(made.workspace, { root: "fx", folder: "sessions/tree-root/app" }, "the clone belongs to the tree root");
        assert.deepEqual(JSON.parse(await byName.list_session_clones.handler({}, child)).clones.map((c) => c.workspace.folder), ["sessions/tree-root/app"]);
        assert.equal(JSON.parse(await byName.remove_session_clone.handler({ repo: "app" }, child)).deleted, true);
        await assert.rejects(byName.remove_session_clone.handler({ repo: "app" }, child), /CLONE_UNKNOWN/);
    });

    it("register(worker) sets the provider and the tools from the environment", async () => {
        assert.deepEqual(parseRoots("a=/ws/a, b=/ws/b"), [{ name: "a", path: "/ws/a" }, { name: "b", path: "/ws/b" }]);
        assert.throws(() => parseRoots("nope"), /name=path/);
        const worker = { provider: null, tools: [], catalog: null, setWorkspaceProvider(p) { this.provider = p; }, registerTools(t) { this.tools.push(...t); } };
        await register(worker, { env: { PS_WORKSPACE_ROOTS: "a=/ws/a", REPO_SERVICE_URL: "http://repo:8080" } });
        assert.deepEqual(await worker.provider.listRoots(), [{ name: "a", path: "/ws/a" }]);
        assert.deepEqual(worker.tools.map((t) => t.name), ["list_repos", "add_repo", "create_session_clone", "list_session_clones", "remove_session_clone"]);
        await assert.rejects(register(worker, { env: {} }), /REPO_SERVICE_URL is required/);
    });
});
