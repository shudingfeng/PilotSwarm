import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { promisify } from "node:util";
import { acquireWriterGuard, createManagedRepoService, WRITER_GUARD } from "../../examples/repo-workspaces/managed-repo-service.mjs";
import { verifyManagedMounts } from "../../examples/repo-workspaces/managed-workspace-mounts.mjs";
import { createRepoService, createRepoServiceFromEnv } from "../../examples/repo-workspaces/repo-service.mjs";
import { createGitFixture, git } from "../helpers/git-fixture.mjs";

const exec = promisify(execFile);
const layout = "a0b1c2d3-0123-4567-89ab-cdef12345678";
const managedEnv = {
    REPO_SERVICE_ROOT: "/ws/a",
    REPO_SERVICE_ROOT_NAME: "a",
    REPO_SERVICE_STATE_FILE: "/var/lib/repo-service/state.json",
    REPO_SERVICE_CLONE_UID: "1000",
    PS_WORKSPACE_NFS_LAYOUT_ID: layout,
};

function scratch(t) {
    const root = path.resolve(import.meta.dirname, "../../.tmp");
    fs.mkdirSync(root, { recursive: true });
    const dir = fs.mkdtempSync(path.join(root, "managed-workspaces-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function mountFixture() {
    const targets = { a: "/ws/a", home: "/ws/home", shared: "/ws/shared", private: "/var/lib/repo-service" };
    const lines = Object.values(targets).map((target, i) =>
        `${i + 2} 1 0:${i + 10} / ${target} ro,relatime - nfs4 example.test:/export${i} rw,vers=4.1,hard`);
    const files = new Map();
    const add = (name, dir, uid, mode, text) =>
        files.set(name, { isFile: () => !dir, isDirectory: () => dir, uid, gid: uid, mode, text, size: text?.length ?? 0 });
    for (const [name, target] of Object.entries(targets)) {
        add(target, true, 0, name === "shared" ? 0o1777 : name === "private" ? 0o700 : 0o755);
        add(`${target}/.pilotswarm-export`, false, 0, name === "private" ? 0o600 : 0o644, `${layout}:${name}\n`);
    }
    add("/ws/a/sessions", true, 1000, 0o755);
    add("/ws/a/repos", true, 0, 0o755);
    add("/ws/home/users", true, 1000, 0o755);
    add("/var/lib/repo-service/remotes", true, 0, 0o700);
    const fsOps = {
        lstatSync: (name) => files.get(name),
        openSync: (name) => name,
        fstatSync: (fd) => files.get(fd),
        readFileSync: (fd) => files.get(fd).text,
        closeSync: () => {},
    };
    const check = (names = Object.keys(targets), mountInfo = lines.join("\n")) =>
        verifyManagedMounts(names, layout, { platform: "linux", fsOps, mountInfo });
    return { lines, check, files };
}

test("mount verification fails closed on a local fallback, aliases or an unsafe NFS mount", () => {
    const { lines, check } = mountFixture();
    assert.doesNotThrow(() => check());
    assert.throws(() => verifyManagedMounts(["a"], layout, { platform: "win32" }), /require Linux/);
    assert.throws(() => check(["a", "home"], lines.slice(0, 1).join("\n")), /distinct hard NFS.*\/ws\/home/);
    for (const altered of [
        lines[0].replace("nfs4", "ext4"), lines[0].replace(",hard", ",soft"),
        lines[0].replace("vers=4.1", "vers=3"), lines[0].replace(" / /ws/a", " /subdir /ws/a"),
        lines[0].replace(",hard", ",hard,nocto"), `${lines[0]}\n${lines[0]}`,
    ]) {
        assert.throws(() => check(["a"], altered), /distinct hard NFS/);
    }
    assert.throws(() => check(["a", "private"], [lines[0], lines[3].replace("0:13", "0:10")].join("\n")), /distinct hard NFS.*repo-service/);
    assert.throws(() => verifyManagedMounts(["a"], layout, { platform: "linux", mountInfo: lines[0], requireWritable: true }), /hard NFS.*\/ws\/a/);
});

test("layout markers are role- and instance-specific, and legacy private data is refused", () => {
    const { check, files } = mountFixture();
    const marker = files.get("/ws/home/.pilotswarm-export");
    marker.text = `${layout}:data\n`;
    assert.throws(() => check(["home"]), /Wrong managed workspace layout marker/);
    const sessionDir = files.get("/ws/a/sessions");
    sessionDir.uid = 0;
    assert.throws(() => check(["a"]), /Unexpected type, owner or mode: \/ws\/a\/sessions/);
    sessionDir.uid = 1000;
    files.set("/ws/a/remotes", { isDirectory: () => true });
    assert.throws(() => check(["a"]), /Service-private data is present/);
    files.get("/var/lib/repo-service/remotes").mode = 0o755;
    assert.throws(() => check(["private"]), /Unexpected type, owner or mode.*\/remotes/);
});

test("only one process gets the writer guard, and exit never releases it", async (t) => {
    const dir = scratch(t);
    const url = new URL("../../examples/repo-workspaces/managed-repo-service.mjs", import.meta.url);
    const script = `import { acquireWriterGuard } from ${JSON.stringify(url.href)}; acquireWriterGuard(process.argv[1]);`;
    const attempts = await Promise.allSettled(Array.from({ length: 4 }, () =>
        exec(process.execPath, ["--input-type=module", "-e", script, dir])));
    assert.equal(attempts.filter((entry) => entry.status === "fulfilled").length, 1);
    for (const { status, reason } of attempts) {
        if (status === "rejected") assert.match(reason.stderr, /guard exists; fence the old writer offline/);
    }
    assert.ok(fs.statSync(path.join(dir, WRITER_GUARD)).isDirectory());
    assert.throws(() => acquireWriterGuard(dir), /guard exists/);
});

test("managed construction cannot read service state before mount validation and ownership", (t) => {
    const dir = scratch(t);
    let starts = 0;
    const fake = {
        verifyMounts(names, id, options) {
            assert.deepEqual(names, ["a", "private"]);
            assert.equal(id, layout);
            assert.equal(options.requireWritable, true);
        },
        acquireGuard() { acquireWriterGuard(dir); },
        create(_env, storage) {
            starts++;
            assert.deepEqual(storage, {
                root: "/ws/a", rootName: "a", cloneUid: 1000, stateFile: "/var/lib/repo-service/state.json",
                remotesDir: "/var/lib/repo-service/remotes", gatewaysDir: "/var/lib/repo-service/gateways",
                operateOnClonesAsOwner: true, registerPrefixes: [],
            });
            throw new Error("failed after acquiring");
        },
    };
    assert.throws(() => createManagedRepoService({ ...managedEnv, REPO_SERVICE_CLONE_UID: "0" }, {}, fake), /Unexpected managed repo-service paths or clone UID/);
    assert.throws(() => createManagedRepoService({ ...managedEnv, REPO_SERVICE_REGISTER_PREFIXES: "https://example.test/" }, {}, fake), /do not accept runtime URL registration/);
    assert.throws(() => createManagedRepoService(managedEnv, {}, { ...fake, verifyMounts() { throw new Error("wrong mount"); } }), /wrong mount/);
    assert.equal(fs.existsSync(path.join(dir, WRITER_GUARD)), false);
    assert.equal(starts, 0);
    assert.throws(() => createManagedRepoService(managedEnv, {
        root: "/other", stateFile: "/other/state.json", operateOnClonesAsOwner: false,
    }, fake), /failed after acquiring/);
    assert.throws(() => createManagedRepoService(managedEnv, {}, fake), /guard exists/);
    assert.equal(starts, 1);
    assert.throws(() => acquireWriterGuard(path.join(dir, "absent")), { code: "ENOENT" });
});

test("managed writers add repos at run time only with the push gateway on, keeping its repositories private", () => {
    const seen = [];
    const fake = {
        verifyMounts() {},
        acquireGuard() {},
        create(env, storage) { seen.push({ env, storage }); return "service"; },
    };
    const adding = { ...managedEnv, REPO_SERVICE_REGISTER_PREFIXES: "https://example.test/team/" };
    assert.throws(() => createManagedRepoService(adding, {}, fake), /do not accept runtime URL registration without the push gateway/);
    assert.throws(() => createManagedRepoService({ ...adding, REPO_SERVICE_GATEWAY: "maybe" }, {}, fake), /REPO_SERVICE_GATEWAY must be on or off/);
    assert.equal(seen.length, 0);
    assert.equal(createManagedRepoService({ ...adding, REPO_SERVICE_GATEWAY: "on" }, {}, fake), "service");
    const [{ env, storage }] = seen;
    assert.equal(env.REPO_SERVICE_REGISTER_PREFIXES, "https://example.test/team/");
    assert.equal(Object.hasOwn(storage, "registerPrefixes"), false, "the deployment's prefixes reach the service");
    assert.deepEqual([storage.remotesDir, storage.gatewaysDir], ["/var/lib/repo-service/remotes", "/var/lib/repo-service/gateways"]);
});

test("no deployment entry point passes on the tests-only runner for git in a clone", async (t) => {
    const seen = [];
    createManagedRepoService(managedEnv, { runCloneGit: () => "never", adminToken: "admin" }, {
        verifyMounts() {}, acquireGuard() {}, create(_env, storage) { seen.push(storage); return "service"; },
    });
    assert.equal(Object.hasOwn(seen[0], "runCloneGit"), false, "a managed writer drops it");
    assert.equal(seen[0].adminToken, "admin", "and passes on the rest");

    const fixture = await createGitFixture();
    t.after(() => fixture.cleanup());
    const dir = scratch(t);
    const used = [];
    const service = createRepoServiceFromEnv({
        REPO_SERVICE_ROOT: path.join(dir, "a"),
        REPO_SERVICE_STATE_FILE: path.join(dir, "private", "state.json"),
        REPO_SERVICE_REPOS: JSON.stringify({ app: { remote: fixture.remote } }),
    }, {
        cloneUid: undefined, runGit: (args) => git(args), log: () => {},
        runCloneGit: (args, options) => { used.push(args); return git(args, { env: options?.env }); },
    });
    t.after(() => service.close());
    const url = await service.listen();
    const response = await fetch(`${url}/v1/clones`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rootSessionId: "tree", repo: "app" }),
    });
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual(used, [], "the service from the environment made the clone with its own runner");
});

test("a private sandbox survives a service restart and never appears below the data root", async (t) => {
    const dir = scratch(t);
    const fixture = await createGitFixture();
    t.after(() => fixture.cleanup());
    const root = path.join(dir, "a");
    const privateRoot = path.join(dir, "private");
    fs.mkdirSync(root);
    fs.mkdirSync(privateRoot);
    const remotesDir = path.join(privateRoot, "remotes");
    const options = {
        root, remotesDir, stateFile: path.join(privateRoot, "state.json"),
        repos: { app: { upstream: fixture.remote, sandbox: true } }, publicUrl: "http://repo-cache:8080",
        runGit: (args) => git(["-c", "safe.bareRepository=all", ...args]), log: () => {},
    };
    let service = createRepoService(options);
    t.after(() => service.close());
    await service.prepare();
    const url = await service.listen();
    const response = await fetch(`${url}/v1/clones`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rootSessionId: "tree", repo: "app" }),
    });
    assert.equal(response.status, 200);
    const clone = (await response.json()).path;
    assert.equal(await git(["-C", clone, "remote", "get-url", "origin"]), "http://repo-cache:8080/git/app.git");
    await git(["-C", clone, "fsck"]);
    assert.ok(fs.existsSync(path.join(remotesDir, "app.git/hooks/pre-receive")));
    assert.deepEqual(fs.readdirSync(root).sort(), ["repos", "sessions"]);
    await service.close();
    service = createRepoService(options);
    await service.prepare();
    assert.ok(service.state().clones["sessions/tree/app"]);
    assert.ok(fs.existsSync(path.join(privateRoot, "state.json")));
});

test("managed clone writes, stale lock cleanup and deletion work as the unprivileged owner", {
    skip: process.platform !== "linux" || process.getuid() === 0,
}, async (t) => {
    const root = scratch(t);
    const fixture = await createGitFixture();
    t.after(() => fixture.cleanup());
    const sibling = path.join(root, "unrelated");
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, "sentinel"), "keep");
    let time = 0;
    const service = createRepoService({
        root, repos: { app: { remote: fixture.remote } }, cloneUid: process.getuid(),
        operateOnClonesAsOwner: true, entryTtlMs: 1, now: () => time, log: () => {},
        runGit: (args, options) => git(args, { env: options?.env }),
    });
    t.after(() => service.close());
    const url = await service.listen();
    const call = async (method, endpoint, body) => {
        const response = await fetch(url + endpoint, {
            method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        });
        const json = await response.json();
        assert.equal(response.status, 200, JSON.stringify(json));
        return json;
    };
    const clone = { rootSessionId: "tree", repo: "app" };
    const created = await call("POST", "/v1/clones", clone);
    await git(["-C", created.path, "fsck"]);
    assert.ok(fs.readFileSync(path.join(created.path, ".git/objects/info/alternates"), "utf8").startsWith("../"));
    const lease = { checkout: created.workspace.folder, sessionId: "session", rootSessionId: "tree", workerNodeId: "worker", turnIndex: 1 };
    assert.equal((await call("POST", "/v1/leases", lease)).ok, true);
    fs.writeFileSync(path.join(created.path, ".git/index.lock"), "");
    fs.symlinkSync(sibling, path.join(created.path, "outside"), "dir");
    time += 2;
    assert.deepEqual((await call("POST", "/v1/leases", { ...lease, turnIndex: 2 })).removedLocks, [".git/index.lock"]);
    await call("DELETE", "/v1/leases", { ...lease, turnIndex: 2 });
    assert.equal((await call("DELETE", "/v1/clones", clone)).deleted, true);
    assert.equal(fs.existsSync(created.path), false);
    assert.equal(fs.readFileSync(path.join(sibling, "sentinel"), "utf8"), "keep");
});
