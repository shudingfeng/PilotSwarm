/**
 * The reference deployment's phase 3 pieces (docs/proposals/session-workspaces.md,
 * section 12.1): a repo mirrored from an upstream with a sandbox remote that
 * takes the sessions' pushes, the node attacher, and plain roots with a
 * marker check.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRepoService, createRepoServiceFromEnv } from "../../examples/repo-workspaces/repo-service.mjs";
import { SANDBOX_PRE_RECEIVE_MESSAGES } from "../../examples/repo-workspaces/sandbox-remote.mjs";
import { callAttacher, createAttacher, DEFAULT_MOUNT_OPTIONS, isMountedAt, mountAtStart, parseAttacherRoots } from "../../examples/repo-workspaces/attacher.mjs";
import { createPlainRootProvider } from "../../examples/repo-workspaces/provider.mjs";
import { createWorkspaceProvider } from "../../examples/repo-workspaces/index.mjs";
import { createRepoTools } from "../../examples/repo-workspaces/tools.mjs";
import { createGitFixture, git, tryGit } from "../helpers/git-fixture.mjs";

const REQ = { sessionId: "s1", rootSessionId: "s1", revision: 1, workerNodeId: "worker-a", turnIndex: 1 };

async function freePort() {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));
    return port;
}

describe("a repo mirrored from an upstream, with a sandbox remote", () => {
    let fixture;
    let root;
    let service;
    let base;
    before(async () => {
        fixture = await createGitFixture();
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-sandbox-root-")));
        const port = await freePort();
        base = `http://127.0.0.1:${port}`;
        service = createRepoService({
            root,
            rootName: "a",
            publicUrl: base,
            repos: { app: { upstream: fixture.remote, sandbox: true } },
            runGit: (args) => git(args),
        });
        await service.prepare();
        await service.listen(port);
    });
    after(async () => {
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(root, { recursive: true, force: true });
    });

    const call = async (method, pathname, body) => {
        const response = await fetch(new URL(pathname, base), { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
        return response.json();
    };
    const withToken = async () => {
        const url = new URL(`${base}/git/app.git`);
        const answer = await call("POST", "/v1/token", { protocol: "http", host: url.host, path: url.pathname.slice(1) });
        assert.ok(answer.password, `a token for the sandbox: ${JSON.stringify(answer)}`);
        url.username = answer.username;
        url.password = answer.password;
        return url.toString();
    };

    it("prepare mirrors the upstream and makes a sandbox with the mirror's branches; clones use the sandbox as origin", async () => {
        const upstreamMain = await git(["-C", fixture.remote, "rev-parse", "refs/heads/main"]);
        assert.equal(await git(["-C", path.join(root, "repos", "app.git"), "rev-parse", "refs/heads/main"]), upstreamMain);
        assert.equal(await git(["-C", path.join(root, "remotes", "app.git"), "rev-parse", "refs/heads/main"]), upstreamMain);
        const made = await call("POST", "/v1/clones", { rootSessionId: "tree-1", repo: "app" });
        assert.equal(made.workspace.folder, "sessions/tree-1/app");
        assert.equal(await git(["-C", made.path, "remote", "get-url", "origin"]), `${base}/git/app.git`);
        // The clone checks out the upstream's default branch: the mirror's
        // HEAD follows the upstream, whatever `git init` named.
        assert.equal(await git(["-C", made.path, "rev-parse", "--abbrev-ref", "HEAD"]), "main");
        assert.equal(await git(["-C", made.path, "rev-parse", "HEAD"]), upstreamMain);
    });

    it("a token is minted only for the sandbox; a push needs it; a new branch is taken, main is refused", async () => {
        const made = await call("POST", "/v1/clones", { rootSessionId: "tree-2", repo: "app" });
        const clone = made.path;
        assert.deepEqual(await call("POST", "/v1/token", { protocol: "https", host: "github.com", path: "someone/else" }), {}, "no token for any other remote");
        await git(["-C", clone, "switch", "-q", "-c", "agent/fix-1"]);
        fs.writeFileSync(path.join(clone, "fix.txt"), "fix\n");
        await git(["-C", clone, "add", "fix.txt"]);
        await git(["-C", clone, "-c", "user.name=agent", "-c", "user.email=agent@example.invalid", "commit", "-q", "-m", "fix"]);

        const anonymous = await tryGit(["-C", clone, "push", "-q", `${base}/git/app.git`, "HEAD:refs/heads/agent/fix-1"]);
        assert.equal(anonymous.ok, false, "a push without a token fails");

        const authed = await withToken();
        const pushed = await tryGit(["-C", clone, "push", "-q", authed, "HEAD:refs/heads/agent/fix-1"]);
        assert.equal(pushed.ok, true, pushed.stderr);
        assert.equal(await git(["-C", path.join(root, "remotes", "app.git"), "rev-parse", "refs/heads/agent/fix-1"]), await git(["-C", clone, "rev-parse", "HEAD"]));

        const toMain = await tryGit(["-C", clone, "push", "-q", authed, "HEAD:refs/heads/main"]);
        assert.equal(toMain.ok, false);
        assert.match(toMain.stderr, new RegExp(SANDBOX_PRE_RECEIVE_MESSAGES.protectedBranch));
    });

    it("refresh brings the sandbox's main up to the upstream and leaves the sessions' branches alone", async () => {
        const moved = await fixture.pushUpstream({ branch: "main" });
        await service.refresh();
        assert.equal(await git(["-C", path.join(root, "repos", "app.git"), "rev-parse", "refs/heads/main"]), moved);
        assert.equal(await git(["-C", path.join(root, "remotes", "app.git"), "rev-parse", "refs/heads/main"]), moved);
        assert.ok(await git(["-C", path.join(root, "remotes", "app.git"), "rev-parse", "--verify", "refs/heads/agent/fix-1"]), "the pushed branch stays");
    });

    it("packs the mirror's refs after prepare and after each refresh: a clone reads one file, not one per branch", async () => {
        const mirror = path.join(root, "repos", "app.git");
        const looseRefs = () => fs.readdirSync(path.join(mirror, "refs"), { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => path.relative(mirror, path.join(entry.parentPath, entry.name)));
        assert.deepEqual(looseRefs(), []);
        const moved = await fixture.pushUpstream({ branch: "main" });
        await service.refresh();
        assert.deepEqual(looseRefs(), []);
        assert.match(fs.readFileSync(path.join(mirror, "packed-refs"), "utf8"), new RegExp(`^${moved} refs/heads/main$`, "m"));
    });

    it("the sandbox's hook cannot be changed by a session: it is rewritten at prepare", async () => {
        const hook = path.join(root, "remotes", "app.git", "hooks", "pre-receive");
        fs.writeFileSync(hook, "#!/bin/sh\nexit 0\n");
        await service.prepare();
        assert.match(fs.readFileSync(hook, "utf8"), /sandbox-pre-receive/);
    });
});

describe("adding a repo at run time (POST /v1/repos)", () => {
    let fixture;
    let root;
    let stateDir;
    let prefixDir;
    let prefix;
    let service;
    let base;
    // A fetch of a mirror whose path names `slow.git` waits for this gate.
    let gate = null;
    let onEvent = null;
    const runGit = async (args) => {
        if (gate && args.includes("fetch") && args.some((arg) => String(arg).includes("slow.git"))) await gate.promise;
        return git(args);
    };
    const start = async (registerPrefixes, registerWaitMs = 60_000) => {
        const port = await freePort();
        base = `http://127.0.0.1:${port}`;
        service = createRepoService({
            root,
            rootName: "a",
            publicUrl: base,
            stateFile: path.join(stateDir, "state.json"),
            registerPrefixes,
            registerWaitMs,
            runGit,
            log: (entry) => onEvent?.(entry),
        });
        await service.prepare();
        await service.listen(port);
    };
    const call = async (method, pathname, body) => {
        const response = await fetch(new URL(pathname, base), { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
        return { status: response.status, body: await response.json() };
    };
    const upstream = (name) => pathToFileURL(path.join(prefixDir, `${name}.git`)).href;

    before(async () => {
        fixture = await createGitFixture();
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-register-root-")));
        stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-register-state-"));
        prefixDir = path.dirname(fixture.remote);
        prefix = `${pathToFileURL(prefixDir).href}/`;
        for (const name of ["other", "slow"]) await git(["clone", "-q", "--bare", fixture.remote, path.join(prefixDir, `${name}.git`)]);
        await start(undefined);
    });
    after(async () => {
        gate?.resolve();
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(stateDir, { recursive: true, force: true });
    });

    it("is off unless the deployment lists the URL prefixes repos may come from", async () => {
        const refused = await call("POST", "/v1/repos", { upstream: upstream("app") });
        assert.equal(refused.status, 403);
        assert.equal(refused.body.error.code, "REGISTER_DISABLED");
        assert.deepEqual((await call("GET", "/v1/repos")).body.add, { allowed: false });
        await service.close();
        await start(prefix);
    });

    it("refuses a URL outside the prefixes, and a URL that carries a password", async () => {
        const outside = await call("POST", "/v1/repos", { upstream: pathToFileURL(path.join(os.tmpdir(), "elsewhere.git")).href });
        assert.equal(outside.status, 403);
        assert.equal(outside.body.error.code, "REGISTER_NOT_ALLOWED");
        const secret = await call("POST", "/v1/repos", { upstream: "https://user:secret@github.com/acme/app.git" });
        assert.equal(secret.status, 400);
        assert.equal(fs.existsSync(path.join(root, "repos", "elsewhere.git")), false);
    });

    it("mirrors an added repo and serves it with a sandbox: its clones push to the sandbox, never to the URL", async () => {
        const added = await call("POST", "/v1/repos", {
            upstream: upstream("app"), remote: "https://example.test/team/app.git",
            sandbox: false, credentialKey: "credential-one", adopt: { agents: true, skills: true, instructions: true },
        });
        assert.equal(added.status, 200, JSON.stringify(added.body));
        assert.equal(added.body.status, "added");
        assert.equal(added.body.repo, "app");
        const listed = (await call("GET", "/v1/repos")).body;
        assert.deepEqual(listed.repos.map((repo) => [repo.repo, repo.added, repo.sandbox]), [["app", true, true]]);
        assert.equal(listed.repos[0].defaultBranch, "main");
        assert.deepEqual(service.getRepositoryConfig("app").adopt, { agents: false, skills: false, instructions: false });
        assert.equal(service.getRepositoryConfig("app").credentialKey, undefined, "worker input cannot choose credentials");
        assert.equal(service.getRepositoryConfig("app").sandbox, true, "worker input cannot select a direct remote");

        const made = (await call("POST", "/v1/clones", { rootSessionId: "tree-1", repo: "app" })).body;
        assert.equal(await git(["-C", made.path, "remote", "get-url", "origin"]), `${base}/git/app.git`);
        assert.equal(await git(["-C", made.path, "rev-parse", "HEAD"]), await git(["-C", fixture.remote, "rev-parse", "refs/heads/main"]));

        await git(["-C", made.path, "switch", "-q", "-c", "agent/fix-1"]);
        fs.writeFileSync(path.join(made.path, "fix.txt"), "fix\n");
        await git(["-C", made.path, "add", "fix.txt"]);
        await git(["-C", made.path, "-c", "user.name=agent", "-c", "user.email=agent@example.invalid", "commit", "-q", "-m", "fix"]);
        const url = new URL(`${base}/git/app.git`);
        const token = (await call("POST", "/v1/token", { protocol: "http", host: url.host, path: url.pathname.slice(1) })).body;
        url.username = token.username;
        url.password = token.password;
        const pushed = await tryGit(["-C", made.path, "push", "-q", url.toString(), "HEAD:refs/heads/agent/fix-1"]);
        assert.equal(pushed.ok, true, pushed.stderr);
        assert.ok(await git(["-C", path.join(root, "remotes", "app.git"), "rev-parse", "--verify", "refs/heads/agent/fix-1"]));
        assert.equal((await tryGit(["-C", fixture.remote, "rev-parse", "--verify", "refs/heads/agent/fix-1"])).ok, false, "the URL never sees the push");
    });

    it("adding the same URL again answers with the served repo; another URL under a served name is refused", async () => {
        const again = await call("POST", "/v1/repos", { upstream: `${upstream("app")}/`, name: "app-copy" });
        assert.equal(again.body.status, "served");
        assert.equal(again.body.repo, "app");
        const clash = await call("POST", "/v1/repos", { upstream: upstream("other"), name: "app" });
        assert.equal(clash.status, 409);
        assert.equal(clash.body.error.code, "REPO_EXISTS");
    });

    it("the agent tools list the repos and add one by URL, which the tree can then clone", async () => {
        const tools = Object.fromEntries(createRepoTools({ serviceUrl: base }).map((tool) => [tool.name, tool]));
        const listed = JSON.parse(await tools.list_repos.handler({}));
        assert.deepEqual(listed.add, { allowed: true, prefixes: [prefix], max: 50 });
        const added = JSON.parse(await tools.add_repo.handler({ url: upstream("other"), name: "tooled" }));
        assert.deepEqual([added.repo, added.status], ["tooled", "added"]);
        const made = JSON.parse(await tools.create_session_clone.handler({ repo: "tooled" }, { durableSessionId: "tree-tools" }));
        assert.deepEqual(made.workspace, { root: "a", folder: "sessions/tree-tools/tooled" });
        await assert.rejects(tools.add_repo.handler({ url: "https://example.invalid/acme/app.git" }), /REGISTER_NOT_ALLOWED/);
    });

    it("a failed first mirror leaves no mirror or sandbox behind, and is reported", async () => {
        const failed = await call("POST", "/v1/repos", { upstream: upstream("missing") });
        assert.equal(failed.status, 502);
        assert.equal(failed.body.error.code, "REPO_FETCH_FAILED");
        assert.doesNotMatch(failed.body.error.message, /fetch -q|--prune|git -C/, "the answer carries no git command line");
        assert.equal(fs.existsSync(path.join(root, "repos", "missing.git")), false);
        assert.equal(fs.existsSync(path.join(root, "remotes", "missing.git")), false);
        const listed = (await call("GET", "/v1/repos")).body;
        assert.deepEqual(listed.failed.map((entry) => [entry.repo, entry.code]), [["missing", "REPO_FETCH_FAILED"]]);
        assert.equal(listed.repos.some((repo) => repo.repo === "missing"), false);
    });

    it("answers \"mirroring\" when the first mirror is slow; clones wait for it, and asking again joins it", async () => {
        await service.close();
        await start(prefix, 200);
        let release;
        gate = { promise: new Promise((resolve) => { release = resolve; }), resolve: () => release() };
        const first = await call("POST", "/v1/repos", { upstream: upstream("slow") });
        assert.equal(first.body.status, "mirroring");
        assert.deepEqual((await call("GET", "/v1/repos")).body.adding.map((entry) => entry.repo), ["slow"]);
        const early = await call("POST", "/v1/clones", { rootSessionId: "tree-2", repo: "slow" });
        assert.equal(early.status, 409);
        assert.equal(early.body.error.code, "REPO_PREPARING");
        await assert.rejects(service.adoptPreparedRepository("slow", {
            remote: "https://example.test/team/slow.git", sandbox: false, credentialKey: "credential-one",
        }), { code: "REPO_EXISTS" }, "a worker registration cannot be replaced while its mirror is pending");
        const joined = await call("POST", "/v1/repos", { upstream: upstream("slow") });
        assert.equal(joined.body.status, "mirroring", "the same add again joins the running one");
        assert.deepEqual((await call("GET", "/v1/repos")).body.adding.map((entry) => entry.repo), ["slow"], "one add, not two");

        const added = new Promise((resolve) => { onEvent = (entry) => { if (entry.event === "repo.added" && entry.repo === "slow") resolve(); }; });
        gate.resolve();
        await added;
        gate = null;
        onEvent = null;
        const served = await call("POST", "/v1/repos", { upstream: upstream("slow") });
        assert.deepEqual([served.body.repo, served.body.status], ["slow", "served"]);
        assert.equal((await call("POST", "/v1/clones", { rootSessionId: "tree-2", repo: "slow" })).status, 200);
    });

    it("a restarted service serves the added repos again from its state file, even with adding off", async () => {
        await service.close();
        await start(undefined);
        const listed = (await call("GET", "/v1/repos")).body;
        assert.deepEqual(listed.repos.map((repo) => repo.repo).sort(), ["app", "slow", "tooled"]);
        const made = await call("POST", "/v1/clones", { rootSessionId: "tree-3", repo: "app" });
        assert.equal(made.status, 200, JSON.stringify(made.body));
        assert.equal(await git(["-C", made.body.path, "remote", "get-url", "origin"]), `${base}/git/app.git`);
    });
});

/** Clone URLs under this prefix name bare repos in a local folder (git's url.<base>.insteadOf, for the service's git only). */
const TEAM = "https://git.example.com/team/";

async function eventually(check, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (!(await check())) {
        if (Date.now() > deadline) throw new Error("timed out waiting");
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

/**
 * A repo service with registerPrefixes TEAM, (re)started with other options
 * by start(); upstream(name) makes the bare repo url(name) names. While
 * hold(name) is not released, that repo's first mirror waits; while
 * `failHeadOf` names a repo, reading its mirror's default branch fails.
 */
async function teamService() {
    const fixture = await createGitFixture();
    const [root, stateDir, upstreams] = ["root", "state", "up"]
        .map((name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ps-team-${name}-`))));
    const stateFile = path.join(stateDir, "state.json");
    const rewrite = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${pathToFileURL(upstreams).href}/.insteadOf`, GIT_CONFIG_VALUE_0: TEAM };
    const team = {
        fixture, root, events: [], service: null, base: null, held: null, failHeadOf: null,
        url: (name) => `${TEAM}${name}.git`,
        saved: () => JSON.parse(fs.readFileSync(stateFile, "utf8")).registeredRepos,
        mirrored: (name) => fs.existsSync(path.join(root, "repos", `${name}.git`)),
    };
    const names = (args, name) => Boolean(name) && args.some((arg) => String(arg).endsWith(`${name}.git`));
    const runGit = async (args) => {
        if (names(args, team.held?.name) && args.includes("fetch")) await team.held.promise;
        if (names(args, team.failHeadOf) && args.includes("symbolic-ref") && args.includes("-q")) throw new Error("HEAD cannot be read now");
        return git(args, { env: rewrite });
    };
    team.upstream = async (name, { head } = {}) => {
        const target = path.join(upstreams, `${name}.git`);
        await git(["clone", "-q", "--bare", fixture.remote, target]);
        if (head) {
            await git(["-C", target, "branch", "-m", "main", head]);
            await git(["-C", target, "symbolic-ref", "HEAD", `refs/heads/${head}`]);
        }
    };
    team.emptyUpstream = (name) => git(["init", "-q", "--bare", path.join(upstreams, `${name}.git`)]);
    team.hold = (name) => {
        let release;
        const promise = new Promise((resolve) => { release = resolve; });
        team.held = { name, promise, release: () => { team.held = null; release(); } };
        return team.held;
    };
    team.start = async (options = {}) => {
        await team.service?.close();
        const port = await freePort();
        team.base = `http://127.0.0.1:${port}`;
        team.service = createRepoService({
            root, rootName: "a", publicUrl: team.base, stateFile, registerPrefixes: TEAM, registerWaitMs: 60_000,
            runGit, log: (entry) => team.events.push(entry), ...options,
        });
        await team.service.prepare();
        await team.service.listen(port);
        await team.service.prepared();
    };
    team.call = async (method, pathname, body) => {
        const response = await fetch(new URL(pathname, team.base), { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
        return { status: response.status, body: await response.json() };
    };
    team.close = async () => {
        team.held?.release();
        await team.service?.close();
        await fixture.cleanup();
        for (const dir of [root, stateDir, upstreams]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    };
    return team;
}

describe("adding a repo on its first clone (POST /v1/clones with upstream)", () => {
    let team;
    const clone = (tree, repo, upstream) => team.call("POST", "/v1/clones", { rootSessionId: tree, repo, ...(upstream ? { upstream } : {}) });
    const listed = async () => (await team.call("GET", "/v1/repos")).body;
    before(async () => {
        team = await teamService();
        for (const name of ["app", "tooled", "slow"]) await team.upstream(name);
        await team.start();
    });
    after(async () => { await team?.close(); });

    it("adds a repo not served yet from a URL under the prefixes, waits for its first mirror, then clones it", async () => {
        const held = team.hold("app");
        const making = clone("tree-1", "app", team.url("app"));
        await eventually(async () => (await listed()).adding.some((entry) => entry.repo === "app"));
        let timer;
        const early = await Promise.race([making, new Promise((resolve) => { timer = setTimeout(() => resolve("waiting"), 200); })])
            .finally(() => clearTimeout(timer));
        assert.equal(early, "waiting", "the clone waits for the first mirror");
        held.release();
        const made = await making;
        assert.equal(made.status, 200, JSON.stringify(made.body));
        assert.deepEqual([made.body.repo, made.body.workspace, made.body.created], ["app", { root: "a", folder: "sessions/tree-1/app" }, true]);
        assert.equal(await git(["-C", made.body.path, "rev-parse", "HEAD"]), await git(["-C", team.fixture.remote, "rev-parse", "refs/heads/main"]));
        assert.deepEqual((await listed()).repos.map((repo) => [repo.repo, repo.upstream, repo.added]), [["app", team.url("app"), true]]);
    });

    it("refuses a URL outside the prefixes with REGISTER_NOT_ALLOWED, and adds nothing", async () => {
        const outside = await clone("tree-2", "elsewhere", "https://git.example.com/other/elsewhere.git");
        assert.deepEqual([outside.status, outside.body.error.code], [403, "REGISTER_NOT_ALLOWED"]);
        const now = await listed();
        assert.deepEqual([now.repos.map((repo) => repo.repo), now.adding], [["app"], []]);
        assert.equal(team.mirrored("elsewhere"), false);
    });

    it("refuses a served name with another URL with REPO_CONFLICT, and adds nothing", async () => {
        const conflict = await clone("tree-2", "app", team.url("tooled"));
        assert.deepEqual([conflict.status, conflict.body.error.code], [409, "REPO_CONFLICT"]);
        assert.match(conflict.body.error.message, /"app" is served from https:\/\/git\.example\.com\/team\/app\.git/);
        const now = await listed();
        assert.deepEqual([now.repos.map((repo) => repo.repo), now.adding], [["app"], []]);
        assert.equal(team.mirrored("tooled"), false);
    });

    it("clones the repo that serves the URL under another name, and answers with that name", async () => {
        const made = await clone("tree-3", "app-copy", "https://git.example.com/team/app");
        assert.equal(made.status, 200, JSON.stringify(made.body));
        assert.deepEqual([made.body.repo, made.body.workspace.folder], ["app", "sessions/tree-3/app"]);
        assert.deepEqual((await listed()).repos.map((repo) => repo.repo), ["app"], "nothing is added under the other name");
    });

    it("create_session_clone sends the url only when given: without it an unknown repo is refused as before and nothing is added", async () => {
        const tools = Object.fromEntries(createRepoTools({ serviceUrl: team.base }).map((tool) => [tool.name, tool]));
        const session = { durableSessionId: "tree-4" };
        await assert.rejects(tools.create_session_clone.handler({ repo: "tooled" }, session), /REPO_UNKNOWN/);
        assert.deepEqual((await listed()).repos.map((repo) => repo.repo), ["app"], "nothing is added without a url");
        const plain = await clone("tree-4", "app");
        assert.deepEqual(Object.keys(plain.body).sort(), ["created", "path", "removedAfterIdleHours", "workspace"], "the answer without upstream is as before");
        const made = JSON.parse(await tools.create_session_clone.handler({ repo: "tooled", url: team.url("tooled") }, session));
        assert.deepEqual([made.repo, made.workspace.folder, made.created], ["tooled", "sessions/tree-4/tooled", true]);
    });

    it("answers REPO_PREPARING when the first mirror outlasts the wait; asking again joins that add, and the clone follows once it is ready", async () => {
        await team.start({ registerWaitMs: 200 });
        const held = team.hold("slow");
        const early = await clone("tree-5", "slow", team.url("slow"));
        assert.deepEqual([early.status, early.body.error.code, early.body.error.message], [409, "REPO_PREPARING", "\"slow\" is being mirrored; retry shortly"]);
        assert.equal((await clone("tree-5", "slow", team.url("slow"))).body.error.code, "REPO_PREPARING");
        assert.deepEqual((await listed()).adding.map((entry) => entry.repo), ["slow"], "one add, not two");
        const other = await clone("tree-5", "slow", team.url("other"));
        assert.deepEqual([other.status, other.body.error.code], [409, "REPO_CONFLICT"], "another URL for the name being added");
        held.release();
        await eventually(() => team.events.some((entry) => entry.event === "repo.added" && entry.repo === "slow"));
        const made = await clone("tree-5", "slow", team.url("slow"));
        assert.deepEqual([made.status, made.body.repo, made.body.created], [200, "slow", true]);
    });
});

describe("what repos added at run time adopt (REPO_SERVICE_REGISTER_ADOPT)", () => {
    let team;
    const adoptOf = (name) => team.service.getRepositoryConfig(name).adopt;
    before(async () => {
        team = await teamService();
        for (const name of ["plain", "adopting", "cloned"]) await team.upstream(name);
        await team.start();
    });
    after(async () => { await team?.close(); });

    it("adopts what the setting lists, keeps it with the repo's record across restarts; a record kept without it takes the setting", async () => {
        assert.equal((await team.call("POST", "/v1/repos", { upstream: team.url("plain") })).body.status, "added");
        assert.deepEqual([adoptOf("plain"), team.saved().plain.adopt], [{ agents: false, skills: false, instructions: false }, undefined],
            "without the setting, nothing, and the record is as before");

        await team.start({ registerAdopt: "Agents, instructions" });
        const listed = { agents: true, skills: false, instructions: true };
        assert.deepEqual([adoptOf("plain"), team.saved().plain.adopt], [listed, listed], "a record kept without it takes the setting, and keeps it");
        assert.equal((await team.call("POST", "/v1/repos", { upstream: team.url("adopting") })).body.status, "added");
        const made = (await team.call("POST", "/v1/clones", { rootSessionId: "tree-1", repo: "cloned", upstream: team.url("cloned") })).body;
        assert.equal(made.repo, "cloned", JSON.stringify(made));
        assert.deepEqual([adoptOf("adopting"), team.saved().adopting.adopt, adoptOf("cloned"), team.saved().cloned.adopt], [listed, listed, listed, listed]);
        const lease = await team.call("POST", "/v1/leases", {
            checkout: made.workspace.folder, sessionId: "s1", rootSessionId: "tree-1", workerNodeId: "worker-a", turnIndex: 1,
        });
        assert.deepEqual(lease.body.adopt, listed, "sessions in its clones adopt it");

        await team.start({ registerAdopt: "skills" });
        assert.deepEqual(["plain", "adopting", "cloned"].map(adoptOf), [listed, listed, listed], "what a repo kept wins over the setting now");
    });

    it("refuses malformed settings at start, named as the deployment sets them", () => {
        const env = { REPO_SERVICE_ROOT: team.root, REPO_SERVICE_STATE_FILE: path.join(team.root, "env-state.json") };
        assert.throws(() => createRepoServiceFromEnv({ ...env, REPO_SERVICE_REGISTER_ADOPT: "agents,mcp" }),
            /REPO_SERVICE_REGISTER_ADOPT may list only agents, skills and instructions, not "mcp"/);
        assert.throws(() => createRepoServiceFromEnv({ ...env, REPO_SERVICE_REGISTER_PR_TARGETS: "main" }), /REPO_SERVICE_REGISTER_PR_TARGETS must be default-branch/);
        assert.throws(() => createRepoService({ root: team.root, repos: {}, registerAdopt: ["agent"] }), /registerAdopt may list only/);
        assert.throws(() => createRepoService({ root: team.root, repos: {}, registerPrTargets: "any" }), /registerPrTargets must be default-branch/);
        // Well-formed values reach the service: a record kept without adopt takes them.
        fs.writeFileSync(env.REPO_SERVICE_STATE_FILE, JSON.stringify({ registeredRepos: { kept: { upstream: team.url("kept"), registeredAt: 1 } } }));
        const service = createRepoServiceFromEnv({
            ...env, REPO_SERVICE_PUBLIC_URL: "http://127.0.0.1:1", REPO_SERVICE_REGISTER_ADOPT: " Skills ,", REPO_SERVICE_REGISTER_PR_TARGETS: "Default-Branch",
        }, { log: () => {} });
        assert.deepEqual(service.getRepositoryConfig("kept").adopt, { agents: false, skills: true, instructions: false });
    });
});

describe("pull request targets of repos added in gateway mode (REPO_SERVICE_REGISTER_PR_TARGETS)", () => {
    let team;
    const gatewayMode = (extra = {}) => ({
        gateway: true, registerVolumePercent: 100, createPullRequest: async () => assert.fail("no pull request is opened"), ...extra,
    });
    const targetsOf = (name) => team.service.getRepositoryConfig(name).prTargets;
    const add = (name) => team.call("POST", "/v1/repos", { upstream: team.url(name) });
    before(async () => {
        team = await teamService();
        for (const name of ["old", "older"]) await team.upstream(name);
        await team.upstream("trunky", { head: "trunk" });
        await team.emptyUpstream("empty");
        await team.start(gatewayMode());
    });
    after(async () => { await team?.close(); });

    it("a repo added with default-branch targets its mirror's default branch and keeps it; one kept without targets takes them at start", async () => {
        for (const name of ["old", "older"]) assert.equal((await add(name)).body.status, "added");
        assert.deepEqual([targetsOf("old"), team.saved().old.prTargets], [undefined, undefined], "without the setting, any branch, and the record is as before");

        team.failHeadOf = "old";
        await team.start(gatewayMode({ registerPrTargets: "default-branch" }));
        assert.deepEqual([targetsOf("older"), team.saved().older.prTargets], [["main"], ["main"]], "taken at start, and kept");
        assert.equal(targetsOf("old"), undefined, "its default branch could not be read at start");
        const added = await add("trunky");
        assert.equal(added.body.status, "added", JSON.stringify(added.body));
        assert.deepEqual([targetsOf("trunky"), team.saved().trunky.prTargets], [["trunk"], ["trunk"]]);
        const empty = await add("empty");
        assert.deepEqual([empty.status, empty.body.error.code], [409, "REPO_NO_DEFAULT_BRANCH"]);
        assert.equal(team.mirrored("empty"), false);
    });

    it("opens no pull request for a repo whose targets are not read yet; it takes them as soon as they can be, and keeps them", async () => {
        const made = (await team.call("POST", "/v1/clones", { rootSessionId: "tree-1", repo: "old" })).body;
        const cloneCredential = fs.readFileSync(path.join(made.path, ".git", "repo-service", "credential"), "utf8");
        const ask = () => team.call("POST", "/v1/pull-requests", { cloneCredential, sourceRef: "refs/heads/agent/x", title: "x" });
        const refused = await ask();
        assert.deepEqual([refused.status, refused.body.error.code], [409, "REPO_NO_DEFAULT_BRANCH"]);
        team.failHeadOf = null;
        const read = await ask();
        assert.deepEqual([read.status, read.body.error.code], [403, "PR_SOURCE_NOT_PUSHED"], "the targets are read; the request goes on to its own checks");
        assert.deepEqual([targetsOf("old"), team.saved().old.prTargets], [["main"], ["main"]]);

        await team.start(gatewayMode());
        assert.deepEqual(["old", "older", "trunky"].map(targetsOf), [["main"], ["main"], ["trunk"]], "kept targets stay without the setting");
    });
});

describe("programmatic adoption of prepared repositories", () => {
    let fixture;
    before(async () => { fixture = await createGitFixture(); });
    after(async () => { await fixture?.cleanup(); });

    const definition = (name = "app") => ({
        remote: `https://example.test/team/${name}.git`,
        sandbox: false,
        credentialKey: "credential-one",
    });
    const gate = () => {
        let resolve;
        const promise = new Promise((done) => { resolve = done; });
        return { promise, resolve };
    };
    async function setup(t, overrides = {}) {
        const dir = fs.mkdtempSync(path.join(process.cwd(), ".repo-adoption-"));
        const root = path.join(dir, "root");
        const stateFile = path.join(dir, "state.json");
        const services = [];
        const start = (extra = {}) => {
            const service = createRepoService({ root, stateFile, runGit: git, log: () => {}, ...overrides, ...extra });
            services.push(service);
            return service;
        };
        t.after(async () => {
            for (const service of services) await service.close();
            fs.rmSync(dir, { recursive: true, force: true });
        });
        const mirror = async (name, config = definition(name)) => {
            const target = path.join(root, "repos", `${name}.git`);
            const preparer = createRepoService({ root, repos: { [name]: { remote: fixture.remote } }, runGit: (args) => git(args), log: () => {} });
            try { await preparer.prepare(); } finally { await preparer.close(); }
            await git(["-C", target, "remote", "set-url", "origin", config.upstream ?? config.remote]);
            await git(["-C", target, "branch", "-m", "main", "trunk"]);
            await git(["-C", target, "symbolic-ref", "HEAD", "refs/heads/trunk"]);
            return target;
        };
        const call = (base) => async (method, route, body) => {
            const response = await fetch(new URL(route, base), {
                method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
            });
            return { status: response.status, body: await response.json() };
        };
        return { dir, root, stateFile, start, mirror, call };
    }

    it("publishes live defensive configuration, actual HEAD, clones, adoption and live token resolution", async (t) => {
        const h = await setup(t);
        const config = { ...definition(), upstream: "https://example.test/fetch/app.git", adopt: { skills: true } };
        await h.mirror("app", config);
        const credentials = new Map([["credential-one", "first-token"]]);
        const calls = [];
        const service = h.start({
            mintToken: ({ repo, url, config: current }) => {
                calls.push([repo, url, current]);
                return credentials.get(current.credentialKey);
            },
        });
        const call = h.call(await service.listen(0));
        const receipt = await service.adoptPreparedRepository("app", config);
        assert.deepEqual(receipt, { repo: "app", defaultBranch: "trunk" });
        const expected = { ...config, adopt: { agents: false, skills: true, instructions: false } };
        assert.deepEqual(service.getRepositoryCatalog(), { app: expected });
        assert.deepEqual(service.getAddedRepositories(), [], "an adopted repo is not one added at run time");
        assert.deepEqual(service.getRepositoryConfig("app"), expected);
        assert.equal(service.getRepositoryConfig("missing"), null);
        const copy = service.getRepositoryCatalog();
        copy.app.adopt.skills = false;
        copy.app.credentialKey = "other";
        delete copy.app;
        service.getRepositoryConfig("app").adopt.skills = false;
        config.adopt.skills = false;
        assert.equal(service.getRepositoryConfig("app").adopt.skills, true);
        assert.equal((await call("GET", "/v1/repos")).body.repos[0].defaultBranch, "trunk");
        const made = await call("POST", "/v1/clones", { rootSessionId: "tree", repo: "app" });
        assert.equal(made.status, 200, JSON.stringify(made));
        assert.equal(await git(["-C", made.body.path, "remote", "get-url", "origin"]), expected.remote);
        const leased = await call("POST", "/v1/leases", {
            checkout: "sessions/tree/app", rootSessionId: "tree", sessionId: "child", workerNodeId: "worker", turnIndex: 1,
        });
        assert.deepEqual(leased.body.adopt, expected.adopt);
        const ask = () => call("POST", "/v1/token", { protocol: "https", host: "example.test", path: "team/app.git" });
        assert.equal((await ask()).body.password, "first-token");
        credentials.set("credential-one", "second-token");
        assert.equal((await ask()).body.password, "second-token");
        assert.deepEqual(calls.map(([repo, url, current]) => [repo, url, current.credentialKey]), [
            ["app", expected.remote, "credential-one"], ["app", expected.remote, "credential-one"],
        ]);
        assert.equal((await call("POST", "/v1/token", { protocol: "https", host: "elsewhere.test", path: "team/app.git" })).body.password, undefined);
        const saved = fs.readFileSync(h.stateFile, "utf8");
        assert.doesNotMatch(saved, /first-token|second-token/);
        assert.deepEqual(await service.adoptPreparedRepository("app", expected), receipt);
        assert.equal(fs.readFileSync(h.stateFile, "utf8"), saved, "an exact retry does not rewrite state");
    });

    it("rejects malformed or conflicting definitions, missing state and catalog overflow", async (t) => {
        const h = await setup(t);
        const service = h.start({ registerMax: 1 });
        await assert.rejects(h.start({ stateFile: undefined }).adoptPreparedRepository("app", definition()), { code: "STATE_REQUIRED" });
        for (const name of ["../app", "__proto__", "constructor", "toString", "CON", "nul.git", "app.", "", 42]) {
            await assert.rejects(service.adoptPreparedRepository(name, definition()), { code: "BAD_REQUEST" });
        }
        const invalid = [
            null, [], Object.create({ remote: definition().remote }),
            { ...definition(), extra: true },
            { ...definition(), sandbox: true },
            { ...definition(), sandbox: undefined },
            { ...definition(), credentialKey: "" },
            { ...definition(), credentialKey: "contains whitespace" },
            { ...definition(), credentialKey: undefined },
            ...["http://example.test/app", "file:///app", "https://user@example.test/app",
                "https://user:password@example.test/app", "https://example.test/app?key=value",
                "https://example.test/app#branch", "https://example.test\\app"].map((remote) => ({ ...definition(), remote })),
            { ...definition(), upstream: "https://user@example.test/app" },
            { ...definition(), adopt: null },
            { ...definition(), adopt: { agents: "true" } },
            { ...definition(), adopt: { agents: 1 } },
            { ...definition(), adopt: { hooks: false } },
            { ...definition(), adopt: Object.create({ agents: true }) },
            { ...definition(), [Symbol("unknown")]: false },
            { ...definition(), get credentialKey() { throw new Error("accessors must not run"); } },
            { ...definition(), adopt: { get agents() { throw new Error("accessors must not run"); } } },
        ];
        for (const candidate of invalid) await assert.rejects(service.adoptPreparedRepository("app", candidate), { code: "BAD_REQUEST" });
        await h.mirror("app");
        await service.adoptPreparedRepository("app", definition());
        for (const changed of [
            { ...definition(), remote: "https://example.test/other/app.git" },
            { ...definition(), upstream: "https://example.test/fetch/app.git" },
            { ...definition(), credentialKey: "credential-two" },
            { ...definition(), adopt: { instructions: true } },
        ]) await assert.rejects(service.adoptPreparedRepository("app", changed), { code: "REPO_EXISTS" });
        await assert.rejects(service.adoptPreparedRepository("alias", definition()), { code: "REPO_EXISTS" });
        await assert.rejects(service.adoptPreparedRepository("APP", definition("other")), { code: "REPO_EXISTS" });
        await assert.rejects(service.adoptPreparedRepository("other", definition("other")), { code: "REGISTER_FULL" });
    });

    it("only inspects an existing bare mirror with the exact origin and a commit-bearing symbolic HEAD", async (t) => {
        const h = await setup(t);
        const calls = [];
        const service = h.start({ runGit: (args) => { calls.push(args); return git(args); } });
        await assert.rejects(service.adoptPreparedRepository("missing", definition("missing")), { code: "REPO_NOT_PREPARED" });
        const mirror = await h.mirror("app");
        await git(["-C", mirror, "remote", "set-url", "origin", `${definition().remote}/`]);
        await assert.rejects(service.adoptPreparedRepository("app", definition()), { code: "REPO_NOT_PREPARED" });
        await git(["-C", mirror, "remote", "set-url", "origin", definition().remote]);
        await git(["-C", mirror, "config", "--add", "remote.origin.url", "https://example.test/other.git"]);
        await assert.rejects(service.adoptPreparedRepository("app", definition()), { code: "REPO_NOT_PREPARED" });
        await git(["-C", mirror, "config", "--unset-all", "remote.origin.url"]);
        await git(["-C", mirror, "config", "remote.origin.url", definition().remote]);
        await git(["-C", mirror, "symbolic-ref", "HEAD", "refs/heads/unborn"]);
        await assert.rejects(service.adoptPreparedRepository("app", definition()), { code: "REPO_NOT_PREPARED" });
        await git(["-C", mirror, "symbolic-ref", "HEAD", "refs/heads/trunk"]);
        const commit = await git(["-C", mirror, "rev-parse", "HEAD"]);
        await git(["-C", mirror, "update-ref", "--no-deref", "HEAD", commit]);
        await assert.rejects(service.adoptPreparedRepository("app", definition()), { code: "REPO_NOT_PREPARED" });
        await git(["-C", mirror, "symbolic-ref", "HEAD", "refs/heads/trunk"]);
        await git(["-C", mirror, "config", "core.bare", "false"]);
        await assert.rejects(service.adoptPreparedRepository("app", definition()), { code: "REPO_NOT_PREPARED" });
        await git(["-C", mirror, "config", "core.bare", "true"]);
        const ordinaryRefs = ["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"];
        assert.deepEqual((await git(["-C", mirror, "config", "--get-all", "remote.origin.fetch"])).split("\n"), ordinaryRefs);
        for (const refs of [
            [], ["+refs/*:refs/*"], [ordinaryRefs[0]],
            [...ordinaryRefs, "^refs/heads/excluded/*"],
            [...ordinaryRefs, "+refs/notes/*:refs/notes/*"],
            ["+refs/heads/*:refs/remotes/origin/*", ordinaryRefs[1]],
            [` ${ordinaryRefs[0]}`, ordinaryRefs[1]],
        ]) {
            const unset = await tryGit(["-C", mirror, "config", "--unset-all", "remote.origin.fetch"]);
            assert.ok(unset.ok || unset.code === 5, unset.stderr);
            for (const ref of refs) await git(["-C", mirror, "config", "--add", "remote.origin.fetch", ref]);
            const before = fs.readFileSync(path.join(mirror, "config"), "utf8");
            await assert.rejects(service.adoptPreparedRepository("app", definition()), { code: "REPO_NOT_PREPARED" });
            assert.deepEqual(service.getRepositoryCatalog(), {});
            assert.equal(fs.existsSync(h.stateFile), false, "an invalid refspec is never persisted");
            assert.equal(fs.readFileSync(path.join(mirror, "config"), "utf8"), before, "verification never changes the mirror config");
        }
        await git(["-C", mirror, "config", "--unset-all", "remote.origin.fetch"]);
        for (const ref of [...ordinaryRefs].reverse()) await git(["-C", mirror, "config", "--add", "remote.origin.fetch", ref]);
        await service.adoptPreparedRepository("app", definition());
        await service.prepare();
        assert.ok(calls.every((args) => !args.some((arg) => ["init", "clone", "fetch", "ls-remote", "set-url"].includes(arg))));
        assert.equal(fs.existsSync(path.join(h.root, "remotes")), false);
        const call = h.call(await service.listen(0));
        await git(["-C", mirror, "symbolic-ref", "HEAD", "refs/heads/unborn"]);
        assert.equal((await call("GET", "/v1/repos")).body.repos[0].defaultBranch, null);
        assert.deepEqual(await service.adoptPreparedRepository("app", definition()), { repo: "app", defaultBranch: "trunk" }, "retry receipt is stable");
        await fs.promises.rm(mirror, { recursive: true, force: true });
        await assert.rejects(service.prepare(), { code: "REPO_NOT_PREPARED" });
        assert.equal(fs.existsSync(mirror), false, "trusted missing mirrors are never rebuilt");
    });

    it("commits concurrent aliases against the latest clone and lease state and joins exact in-flight retries", async (t) => {
        const h = await setup(t);
        const blocked = gate();
        const entered = gate();
        const service = h.start({
            registerMax: 2,
            publicUrl: "http://example.test",
            registerPrefixes: ["https://example.test/"],
            repos: { original: { remote: fixture.remote } },
            runGit: async (args) => {
                if (args.includes("--is-bare-repository")) { entered.resolve(); await blocked.promise; }
                return git(args);
            },
        });
        t.after(() => blocked.resolve());
        await h.mirror("app");
        await h.mirror("other");
        const call = h.call(await service.listen(0));
        assert.equal((await call("POST", "/v1/clones", { rootSessionId: "old", repo: "original" })).status, 200);
        assert.equal((await call("DELETE", "/v1/clones", { rootSessionId: "old", repo: "original" })).status, 200);
        const first = service.adoptPreparedRepository("app", definition());
        const joined = service.adoptPreparedRepository("app", { ...definition(), adopt: { agents: false, skills: false, instructions: false } });
        assert.equal(first, joined);
        await entered.promise;
        const workerAttempt = await call("POST", "/v1/repos", { upstream: "https://example.test/other/app.git", name: "app" });
        assert.equal(workerAttempt.body.error.code, "REPO_EXISTS", "a worker registration cannot replace an in-flight prepared definition");
        await assert.rejects(service.adoptPreparedRepository("app", { ...definition(), credentialKey: "different" }), { code: "REPO_EXISTS" });
        await assert.rejects(service.adoptPreparedRepository("alias", definition()), { code: "REPO_EXISTS" });
        const second = service.adoptPreparedRepository("other", definition("other"));
        await assert.rejects(service.adoptPreparedRepository("overflow", definition("overflow")), { code: "REGISTER_FULL" });
        assert.deepEqual(Object.keys(service.getRepositoryCatalog()), ["original"], "pending entries are not advertised");
        assert.equal((await call("POST", "/v1/clones", { rootSessionId: "tree", repo: "original" })).status, 200);
        const lease = { checkout: "sessions/tree/original", rootSessionId: "tree", sessionId: "child", workerNodeId: "worker", turnIndex: 3 };
        assert.equal((await call("POST", "/v1/leases", lease)).body.ok, true);
        const before = service.state();
        blocked.resolve();
        await Promise.all([first, joined, second]);
        const saved = JSON.parse(fs.readFileSync(h.stateFile, "utf8"));
        assert.deepEqual(saved.clones, before.clones);
        assert.deepEqual(saved.leases, before.leases);
        assert.deepEqual(saved.removals, before.removals);
        assert.deepEqual(Object.keys(saved.trustedRepositories).sort(), ["app", "other"]);
        const restarted = h.start({ repos: { original: { remote: fixture.remote } } });
        assert.deepEqual(restarted.state(), before);
        assert.deepEqual(restarted.getRepositoryCatalog(), service.getRepositoryCatalog());
        const restartedCall = h.call(await restarted.listen(0));
        assert.equal((await restartedCall("POST", "/v1/clones", { rootSessionId: "tree", repo: "original" })).body.created, false);
        assert.equal((await restartedCall("DELETE", "/v1/clones", { rootSessionId: "tree", repo: "original" })).body.error.code, "CHECKOUT_IN_USE");
        assert.throws(() => h.start({ repos: { app: { ...definition(), credentialKey: "different" } } }), { code: "REPO_EXISTS" });
    });

    it("normalizes configured retries without changing adoption or credentials on restart", async (t) => {
        const h = await setup(t);
        await h.mirror("app");
        const service = h.start({ repos: { app: definition() } });
        const receipt = await service.adoptPreparedRepository("app", { ...definition(), adopt: { agents: false } });
        const saved = fs.readFileSync(h.stateFile, "utf8");
        const restarted = h.start({ repos: { app: { ...definition(), adopt: { skills: false, instructions: false } } } });
        assert.deepEqual(await restarted.adoptPreparedRepository("app", definition()), receipt);
        assert.equal(fs.readFileSync(h.stateFile, "utf8"), saved);
        assert.deepEqual(restarted.getRepositoryConfig("app"), service.getRepositoryConfig("app"));
    });

    it("does not advertise failed writes and fences stale writers and malformed trusted state", async (t) => {
        const h = await setup(t);
        await h.mirror("app");
        await h.mirror("other");
        const service = h.start();
        const stale = h.start();
        fs.mkdirSync(h.stateFile);
        await assert.rejects(service.adoptPreparedRepository("app", definition()));
        assert.deepEqual(service.getRepositoryCatalog(), {});
        fs.rmdirSync(h.stateFile);
        assert.deepEqual(fs.readdirSync(h.dir), ["root"], "failed writes leave no lock or temporary snapshot");
        const rename = t.mock.method(fs, "renameSync", () => { throw Object.assign(new Error("write denied"), { code: "EACCES" }); });
        try {
            await assert.rejects(service.adoptPreparedRepository("app", definition()), { code: "EACCES" });
        } finally { rename.mock.restore(); }
        assert.deepEqual(service.getRepositoryCatalog(), {});
        assert.deepEqual(fs.readdirSync(h.dir), ["root"], "a failed atomic rename cleans up its unique temporary file");
        await service.adoptPreparedRepository("app", definition());
        const saved = fs.readFileSync(h.stateFile, "utf8");
        await assert.rejects(stale.adoptPreparedRepository("other", definition("other")), { code: "STATE_CONFLICT" });
        assert.deepEqual(stale.getRepositoryCatalog(), {});
        assert.equal(fs.readFileSync(h.stateFile, "utf8"), saved);
        fs.writeFileSync(`${h.stateFile}.lock`, "");
        await assert.rejects(service.adoptPreparedRepository("other", definition("other")), { code: "STATE_CONFLICT" });
        assert.equal(service.getRepositoryConfig("other"), null);
        fs.unlinkSync(`${h.stateFile}.lock`);
        for (const invalid of ["{", "null", '{"trustedRepositories":[]}', JSON.stringify({
            trustedRepositories: { broken: { definition: { ...definition(), credentialKey: "" }, defaultBranch: "trunk" } },
        })]) {
            fs.writeFileSync(h.stateFile, invalid);
            assert.throws(() => h.start());
            assert.equal(fs.readFileSync(h.stateFile, "utf8"), invalid);
        }
    });
});

describe("a service that already runs as the clone uid (a laptop run)", () => {
    it("makes a clone without switching users, so it needs no setpriv (macOS has none)", { skip: process.platform === "win32" && "Windows has no Unix uid" }, async () => {
        const fixture = await createGitFixture();
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-own-uid-root-")));
        const port = await freePort();
        const base = `http://127.0.0.1:${port}`;
        // No runGit: the service's own runner, as `node repo-service.mjs` uses it.
        const service = createRepoService({
            root,
            rootName: "a",
            publicUrl: base,
            repos: { app: { upstream: fixture.remote, sandbox: true } },
            cloneUid: process.getuid(),
        });
        try {
            await service.prepare();
            await service.listen(port);
            const response = await fetch(new URL("/v1/clones", base), {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ rootSessionId: "tree-own", repo: "app" }),
            });
            const made = await response.json();
            assert.equal(made.workspace?.folder, "sessions/tree-own/app", JSON.stringify(made));
            assert.equal(await git(["-C", made.path, "rev-parse", "HEAD"]), await git(["-C", fixture.remote, "rev-parse", "refs/heads/main"]));
        } finally {
            await service.close();
            await fixture.cleanup();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});

describe("a clone made as another uid than the mirror's owner", () => {
    // On the repo pod the service owns the mirror and the clone runs as the
    // session uid. Git 2.45.1 to 2.47 (the pod has Debian's 2.47) refuses a
    // local clone of another uid's repository ("dubious ownership"); found on a
    // real two-uid run. Newer git allows it. GIT_TEST_ASSUME_DIFFERENT_OWNER
    // makes git treat every repository as another uid's.
    let fixture;
    let root;
    let service;
    let base;
    const calls = [];
    const knob = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
    before(async () => {
        fixture = await createGitFixture();
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-owner-root-")));
        service = createRepoService({
            root,
            rootName: "a",
            repos: { app: { remote: fixture.remote } },
            runGit: (args) => git(args),
            // Git in the clone, as another uid would run it.
            runCloneGit: (args, opts = {}) => {
                calls.push(args);
                return git(args, { env: { ...opts.env, ...(args.includes("clone") ? knob : {}) } });
            },
        });
        base = await service.listen(0);
    });
    after(async () => {
        await service?.close();
        await fixture?.cleanup();
        fs.rmSync(root, { recursive: true, force: true });
    });

    const makeClone = async (rootSessionId) => {
        const response = await fetch(new URL("/v1/clones", base), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ rootSessionId, repo: "app" }),
        });
        const made = await response.json();
        assert.equal(response.status, 200, JSON.stringify(made));
        return made;
    };

    it("the exception goes to the upload-pack that reads the mirror, names only that mirror, and is written nowhere", async () => {
        const made = await makeClone("tree-1");
        const mirror = path.join(root, "repos", "app.git");
        const clone = calls.find((args) => args.includes("clone"));
        assert.ok(clone.includes(`--upload-pack=git -c 'safe.directory=${mirror}' upload-pack`), JSON.stringify(clone));
        assert.equal(await git(["-C", made.path, "rev-parse", "HEAD"]), await git(["-C", fixture.remote, "rev-parse", "refs/heads/main"]));
        const own = await tryGit(["-C", made.path, "config", "--get-all", "safe.directory"]);
        assert.equal(own.stdout.trim(), "", "the clone's own config has no exception");
    });

    it("with a git that refuses another uid's repository, the clone still works", async (t) => {
        // Only where this git refuses: a plain clone of the mirror must fail first.
        const mirror = path.join(root, "repos", "app.git");
        const probe = path.join(root, "probe");
        const plain = await tryGit(["clone", "-q", "--shared", mirror, probe], { env: knob });
        fs.rmSync(probe, { recursive: true, force: true });
        if (plain.ok) {
            t.skip(`${(await git(["--version"]))} lets a local clone read another uid's repository; the repo pod's git 2.47 does not`);
            return;
        }
        assert.match(plain.stderr, /dubious ownership/);
        const made = await makeClone("tree-2");
        assert.equal(made.created, true);
    });
});

describe("the node attacher", () => {
    it("mounts with the proposal's options plus nosharecache, so a remount after ESTALE gets a new kernel instance", () => {
        // Checked on a real kernel: with sharecache, a remount while a process
        // still held the old mount reused the old instance (same device number).
        assert.deepEqual(DEFAULT_MOUNT_OPTIONS.split(","), [
            "nfsvers=4.1", "hard", "timeo=600", "retrans=2", "actimeo=3", "lookupcache=positive", "nconnect=4", "nosharecache",
        ]);
    });

    it("parses its roots and refuses bad ones", () => {
        assert.deepEqual(parseAttacherRoots("a=nfs.svc:/ws/a, shared=10.0.0.5:/ws/shared"), [
            { name: "a", server: "nfs.svc", exportPath: "/ws/a" },
            { name: "shared", server: "10.0.0.5", exportPath: "/ws/shared" },
        ]);
        assert.throws(() => parseAttacherRoots("a=nfs.svc"), /name=server:\/export/);
        assert.throws(() => parseAttacherRoots("a=nfs.svc:ws/a"), /absolute/);
        assert.throws(() => parseAttacherRoots("../x=nfs:/ws"), /bad root name/);
    });

    it("reads mount points from mountinfo, octal escapes included", { skip: process.platform === "win32" && "mountinfo paths are Linux-specific" }, () => {
        const info = [
            "36 35 98:0 / /mnt/ps/a rw,noatime master:1 - nfs4 10.0.0.5:/ws/a rw",
            "37 35 98:0 / /mnt/ps/with\\040space rw - nfs4 10.0.0.5:/ws/b rw",
        ].join("\n");
        assert.equal(isMountedAt("/mnt/ps/a", info), true);
        assert.equal(isMountedAt("/mnt/ps/a/", info), true);
        assert.equal(isMountedAt("/mnt/ps/with space", info), true);
        assert.equal(isMountedAt("/mnt/ps/shared", info), false);
        assert.equal(isMountedAt("/mnt/ps", info), false);
    });

    it("mounts a known root once, even when two ask at once; remounts lazily; refuses an unknown root", async () => {
        const base = fs.mkdtempSync(path.join(os.tmpdir(), "ps-attacher-"));
        const calls = [];
        let mountinfo = "";
        const attacher = createAttacher({
            roots: [{ name: "a", server: "nfs.svc", exportPath: "/ws/a" }],
            mountBase: base,
            mountOptions: "nfsvers=4.1,hard",
            resolveHost: async () => "10.0.0.5",
            readMountinfo: () => mountinfo,
            log: () => {},
            run: async (command, args) => {
                calls.push([command, ...args]);
                if (command === "mount") mountinfo += `1 1 0:0 / ${args.at(-1)} rw - nfs4 ${args.at(-2)} rw\n`;
                if (command === "umount") mountinfo = "";
                return "";
            },
        });
        try {
            const [first, second] = await Promise.all([attacher.mount("a"), attacher.mount("a")]);
            assert.deepEqual(first, { root: "a", path: path.join(base, "a"), mounted: true });
            assert.deepEqual(second, first);
            assert.deepEqual(calls, [["mount", "-t", "nfs4", "-o", "nfsvers=4.1,hard", "10.0.0.5:/ws/a", path.join(base, "a")]], "one mount for two asks");
            await attacher.remount("a");
            assert.deepEqual(calls.slice(1).map((c) => c.slice(0, 2)), [["umount", "-l"], ["mount", "-t"]]);
            await assert.rejects(() => attacher.mount("b"), /unknown root "b"/);
            assert.deepEqual(attacher.status().roots, [{ root: "a", path: path.join(base, "a"), mounted: true }]);
        } finally {
            fs.rmSync(base, { recursive: true, force: true });
        }
    });

    it("at start, keeps retrying a root whose server is not there yet, until it is mounted", async () => {
        // Seen on the stamp: the attachers started with the workers, before
        // the repo pod's service existed, and gave up after one try.
        const base = fs.mkdtempSync(path.join(os.tmpdir(), "ps-attacher-start-"));
        let mountinfo = "";
        let lookups = 0;
        const attacher = createAttacher({
            roots: [{ name: "a", server: "repo-cache.svc", exportPath: "/ws/a" }, { name: "shared", server: "10.0.0.5", exportPath: "/ws/shared" }],
            mountBase: base,
            mountOptions: "nfsvers=4.1",
            readMountinfo: () => mountinfo,
            log: () => {},
            // The service name resolves only on the third try.
            resolveHost: async (host) => {
                if (host !== "repo-cache.svc") return host;
                lookups += 1;
                if (lookups < 3) throw new Error("getaddrinfo ENOTFOUND repo-cache.svc");
                return "10.0.0.9";
            },
            run: async (command, args) => {
                if (command === "mount") mountinfo += `1 1 0:0 / ${args.at(-1)} rw - nfs4 ${args.at(-2)} rw\n`;
                return "";
            },
        });
        const started = mountAtStart(attacher, ["a", "shared"], { intervalMs: 20, log: () => {} });
        try {
            await started.done;
            assert.deepEqual([...started.pending], ["a"], "shared mounted in the first round; a not yet");
            const deadline = Date.now() + 2_000;
            while (started.pending.size > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
            assert.equal(started.pending.size, 0, "a was mounted by a later round");
            assert.equal(lookups, 3);
            assert.deepEqual(attacher.status().roots.map((root) => root.mounted), [true, true]);
        } finally {
            started.stop();
            fs.rmSync(base, { recursive: true, force: true });
        }
    });

    it("answers over its unix socket: mount, status, and a refusal for an unknown root", { skip: process.platform === "win32" && "requires Unix domain socket paths" }, async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-attacher-sock-"));
        const socket = path.join(dir, "sock");
        let mountinfo = "";
        const attacher = createAttacher({
            roots: [{ name: "shared", server: "10.0.0.5", exportPath: "/ws/shared" }],
            mountBase: path.join(dir, "mnt"),
            readMountinfo: () => mountinfo,
            log: () => {},
            run: async (command, args) => {
                if (command === "mount") mountinfo += `1 1 0:0 / ${args.at(-1)} rw - nfs4 x rw\n`;
                return "";
            },
        });
        await new Promise((resolve) => attacher.server.listen(socket, resolve));
        try {
            assert.deepEqual(await callAttacher(socket, "POST", "/mount", { root: "shared" }), { root: "shared", path: path.join(dir, "mnt", "shared"), mounted: true });
            assert.equal((await callAttacher(socket, "GET", "/status")).roots[0].mounted, true);
            await assert.rejects(() => callAttacher(socket, "POST", "/mount", { root: "etc" }), /unknown root "etc"/);
            await assert.rejects(() => callAttacher(socket, "POST", "/unmount", { root: "shared" }), /not found/, "there is no unmount call");
        } finally {
            await new Promise((resolve) => attacher.server.close(resolve));
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("plain roots with a marker check", () => {
    let base;
    before(() => {
        base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-plain-")));
        fs.mkdirSync(path.join(base, "shared", "notes"), { recursive: true });
        fs.mkdirSync(path.join(base, "unmounted"), { recursive: true });
        fs.writeFileSync(path.join(base, "shared", ".pilotswarm-export"), "");
    });
    after(() => fs.rmSync(base, { recursive: true, force: true }));

    it("needs the marker: an empty mount point is not a mount, and a session must not write into it", async () => {
        const provider = createPlainRootProvider({ roots: [{ name: "shared", path: path.join(base, "shared") }, { name: "bare", path: path.join(base, "unmounted") }] });
        assert.deepEqual(await provider.ensureAttached({ ...REQ, workspace: { schema: 1, root: "shared", folder: "notes" } }), { ok: true, path: path.join(base, "shared", "notes") });
        const bare = await provider.ensureAttached({ ...REQ, workspace: { schema: 1, root: "bare" } });
        assert.equal(bare.code, "WORKSPACE_NOT_MOUNTED");
        assert.equal(bare.retryAfterMs, 30_000);
        const missing = await provider.ensureAttached({ ...REQ, workspace: { schema: 1, root: "shared", folder: "nope" } });
        assert.equal(missing.code, "WORKSPACE_FOLDER_MISSING");
        assert.equal("release" in provider, false, "nothing to release: no leases");
    });

    it("asks the attacher when the root is not mounted in this pod, and reports a failed attach", async () => {
        const asked = [];
        const provider = createPlainRootProvider({
            roots: [{ name: "shared", path: path.join(base, "shared") }],
            isMounted: () => false,
            attach: async (root) => { asked.push(root.name); },
        });
        assert.equal((await provider.ensureAttached({ ...REQ, workspace: { schema: 1, root: "shared" } })).ok, true);
        assert.deepEqual(asked, ["shared"]);
        const failing = createPlainRootProvider({
            roots: [{ name: "shared", path: path.join(base, "shared") }],
            isMounted: () => false,
            attach: async () => { throw new Error("socket gone"); },
        });
        const failed = await failing.ensureAttached({ ...REQ, workspace: { schema: 1, root: "shared" } });
        assert.equal(failed.code, "WORKSPACE_ATTACH_FAILED");
        assert.match(failed.message, /socket gone/);
    });

    it("the example serves plain roots through it, so a missing marker holds the folder", async () => {
        const provider = createWorkspaceProvider({
            roots: [{ name: "a", path: "/ws/a-not-here" }],
            serviceUrls: { a: "http://127.0.0.1:9" },
            plainRoots: [{ name: "bare", path: path.join(base, "unmounted") }],
        });
        const bare = await provider.ensureAttached({ ...REQ, workspace: { schema: 1, root: "bare" }, attachment: "bare" });
        assert.equal(bare.code, "WORKSPACE_NOT_MOUNTED");
    });
});
