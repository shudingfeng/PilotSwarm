/**
 * The repo service's push gateway (examples/repo-workspaces/push-gateway.mjs),
 * opt-in per repo or for every repo: clone credentials (4.1), push tokens
 * bound to the clone's repo (4.2, 4.3), forwarding a session's push to a
 * local upstream through the gateway's pre-receive hook (4.4), the pull
 * request endpoint (4.5), the default behaviour without the gateway, and a
 * repository moving onto or off the gateway (4.7). Local bare repositories
 * and stub hooks only.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRepoService, createRepoServiceFromEnv } from "../../examples/repo-workspaces/repo-service.mjs";
import {
    GATEWAY_PRE_RECEIVE_MESSAGES as MESSAGES,
    azureDevOpsOrganization,
    branchFallback,
    branchName,
    canonicalRepoUrl,
    createHookServer,
    forwardOutcome,
    parseGatewayBranchPrefix,
    parsePrTargets,
    upstreamMessages,
} from "../../examples/repo-workspaces/push-gateway.mjs";
import { git, gitEnv, tryGit } from "../helpers/git-fixture.mjs";
import { startGitTokenServer } from "../helpers/git-token-server.mjs";
import {
    ADO, ISOLATED, SUBMODULE, adoRewrite, commitIn, credentialOf, fixture, runCleanups, scratch, sha256, startService, tokenAsk, track,
    upstreamRepo, waitFor,
} from "../helpers/push-gateway-fixture.mjs";

const BRANCH_HELPER = fileURLToPath(new URL("../../examples/repo-workspaces/repo-branch.mjs", import.meta.url));
/** For suites that ask for many branch fetches or pull requests from one clone; the limit has a test of its own. */
const UNLIMITED = Object.freeze({ intervalMs: 1, burst: 1_000 });

after(runCleanups);

/** A mirror in `root` as an embedding application prepares it for adoption, its origin `remote`. */
async function preparedMirror(fx, root, remote) {
    const preparer = createRepoService({ root, repos: { app: { remote: fx.remote } }, runGit: (args) => git(args), log: () => {} });
    try { await preparer.prepare(); } finally { await preparer.close(); }
    await git(["-C", path.join(root, "repos", "app.git"), "remote", "set-url", "origin", remote]);
}

/** The status of a gateway repo's info/refs, with a push token or without. */
async function infoRefs(svc, repo, password) {
    const response = await fetch(`${svc.base}/git/${repo}.git/info/refs?service=git-upload-pack`, {
        headers: password ? { authorization: `Basic ${Buffer.from(`x-clone:${password}`).toString("base64")}` } : {},
    });
    await response.arrayBuffer();
    return response.status;
}

/**
 * A state file with one repo added at run time in gateway mode, and services
 * restored from it (not prepared: nothing here needs the mirror).
 */
function addedInGatewayMode() {
    const record = { upstream: "https://example.com/team/added.git", registeredAt: 1, gateway: true, credentialKey: "shared-key", prTargets: ["main"] };
    const stateFile = path.join(scratch("ps-gw-added-state-"), "state.json");
    fs.writeFileSync(stateFile, JSON.stringify({ registeredRepos: { added: record } }));
    const root = scratch("ps-gw-added-");
    const events = [];
    const start = () => {
        const service = createRepoService({
            root, stateFile, publicUrl: "http://127.0.0.1:1", runGit: (args) => git(args), log: (entry) => events.push(entry),
            mintToken: ({ config }) => `token-for-${config.credentialKey}`,
        });
        track(() => service.close());
        return service;
    };
    return { record, stateFile, events, start, saved: () => JSON.parse(fs.readFileSync(stateFile, "utf8")) };
}

describe("push gateway: repository URLs and forward outcomes", () => {
    it("names every Azure DevOps URL form of a repository the same way, and refuses other shapes", () => {
        const expected = "https://dev.azure.com/contoso/project/_git/lib";
        for (const form of [
            expected,
            "https://contoso@dev.azure.com/contoso/project/_git/lib",
            "https://contoso.visualstudio.com/project/_git/lib",
            "https://contoso.visualstudio.com/DefaultCollection/project/_git/lib",
            "https://dev.azure.com/contoso/project/_git/lib.git",
            "https://dev.azure.com/contoso/project/_git/lib/",
        ]) assert.equal(canonicalRepoUrl(form)?.url, expected, form);
        assert.equal(canonicalRepoUrl(expected).path, "dev.azure.com/contoso/project/_git/lib");
        assert.equal(canonicalRepoUrl("https://dev.azure.com/Contoso/Project/_git/Lib").key, canonicalRepoUrl(expected).key,
            "Azure DevOps names ignore case");
        assert.equal(canonicalRepoUrl("https://dev.azure.com/contoso/My%20Project/_git/lib").path, "dev.azure.com/contoso/My%20Project/_git/lib");
        assert.equal(canonicalRepoUrl("https://example.com/team/app.git").url, "https://example.com/team/app");
        for (const bad of [
            "http://dev.azure.com/contoso/project/_git/lib",
            "https://user:secret@dev.azure.com/contoso/project/_git/lib",
            "https://dev.azure.com/contoso/project/lib",
            "https://dev.azure.com/contoso/project/_git/lib?version=1",
            "https://dev.azure.com/contoso/project/_git/%2e%2e",
            "https://dev.azure.com/contoso/project/_git/a%2Fb",
            "https://example.com/team/a%5Cb",
            "file:///srv/repos/lib.git",
            "not a url",
        ]) assert.equal(canonicalRepoUrl(bad), null, bad);
        assert.equal(azureDevOpsOrganization("https://dev.azure.com/contoso/project/"), "contoso");
        assert.equal(azureDevOpsOrganization("https://contoso.visualstudio.com/"), "contoso");
        assert.equal(azureDevOpsOrganization("https://example.com/contoso/"), null);
    });

    it("reads a forward's outcome from git push --porcelain: landed, rejected or unclear", () => {
        const ref = "refs/heads/agent/x";
        const porcelain = (flag, summary, target = ref) => `To /srv/upstream.git\n${flag}\t0123abc:${target}\t${summary}\nDone\n`;
        for (const [flag, summary] of [["*", "[new branch]"], [" ", "1234567..89abcde"], ["=", "[up to date]"]]) {
            assert.equal(forwardOutcome({ code: 0, stdout: porcelain(flag, summary) }, ref).kind, "landed", summary);
        }
        for (const summary of ["[rejected] (non-fast-forward)", "[rejected] (fetch first)", "[remote rejected] (pre-receive hook declined)"]) {
            assert.deepEqual(forwardOutcome({ code: 1, stdout: porcelain("!", summary) }, ref), { kind: "rejected", summary });
        }
        for (const result of [
            { code: 1, stdout: porcelain("!", "[remote failure] (remote failed to report status)") },
            { code: 128, stdout: "", stderr: "fatal: unable to access the upstream" },
            { code: 0, stdout: porcelain("*", "[new branch]", "refs/heads/agent/other") },
            { timedOut: true },
            undefined,
        ]) assert.equal(forwardOutcome(result, ref).kind, "unclear", JSON.stringify(result));
        assert.deepEqual(upstreamMessages("remote: upstream-policy: no        \nremote: Authorization: Bearer abc\nerror: failed to push\nhint: pull first\n"),
            ["upstream-policy: no"], "only the upstream's lines, never a credential");
    });

    it("takes branch prefixes and pull request targets as plain branch names only", () => {
        for (const none of [undefined, "", "  "]) assert.equal(parseGatewayBranchPrefix(none), "", "no prefix: any branch but the protected ones");
        assert.equal(parseGatewayBranchPrefix("dev/team-a/"), "dev/team-a/");
        for (const bad of ["agent", "/agent/", "a..b/", "agent.lock/", "agent//"]) assert.throws(() => parseGatewayBranchPrefix(bad), /ending with "\/"/, bad);
        assert.deepEqual(parsePrTargets(["main", "refs/heads/release/1", "main"]), ["main", "release/1"]);
        for (const bad of [[], ["../x"], ["a b"], "main"]) assert.throws(() => parsePrTargets(bad), /prTargets/, JSON.stringify(bad));
        assert.equal(branchName("refs/heads/agent/x"), "agent/x");
        for (const bad of ["agent/", "agent/../x", "agent/x.lock", "-x", "agent/@{x}"]) assert.equal(branchName(bad), null, bad);
    });

    it("hears a hook only with its push's key, before reading its body, and never reads more than the limit", async () => {
        const handled = [];
        const hook = createHookServer({
            accept: (key) => key === "push-key",
            handle: async (body, key) => { handled.push([body, key]); return { ok: true, message: "checked" }; },
            maxBodyBytes: 1024,
        });
        try {
            const url = new URL("/receive", await hook.url());
            // Without the key the answer comes while the body is still on its way.
            let timer;
            const unread = await Promise.race([
                new Promise((resolve, reject) => {
                    const request = http.request(url, { method: "POST", headers: { "content-type": "application/json" } }, (response) => {
                        response.resume();
                        resolve(response.statusCode);
                        request.destroy();
                    });
                    request.on("error", (error) => { if (error.code !== "ECONNRESET") reject(error); });
                    request.write(`{"updates": [${"0".repeat(4096)}`);
                }),
                new Promise((resolve) => { timer = setTimeout(() => resolve("no answer before the body ended"), 5000); }),
            ]).finally(() => clearTimeout(timer));
            assert.equal(unread, 403);
            const ask = (key, body) => fetch(url, { method: "POST", headers: { "x-repo-service-push": key }, body: JSON.stringify(body) });
            const wrong = await ask("another-key", { updates: [] });
            assert.equal(wrong.status, 403);
            assert.equal((await wrong.json()).message, MESSAGES.notThroughService);
            assert.equal((await ask("push-key", { updates: [], padding: "x".repeat(2048) })).status, 413);
            const heard = await ask("push-key", { updates: [] });
            assert.deepEqual([heard.status, await heard.json()], [200, { ok: true, message: "checked" }]);
            assert.deepEqual(handled, [[{ updates: [] }, "push-key"]]);
        } finally {
            await hook.close();
        }
    });
});

describe("push gateway: clone credentials and push tokens (4.1 to 4.3)", () => {
    let svc;
    let stateFile;
    let lib;
    let clock = 1_000_000;
    let minted = 0;
    const clones = {};
    before(async () => {
        const fx = await fixture();
        lib = await upstreamRepo(fx, scratch("ps-gw-cred-up-"), "lib.git");
        stateFile = path.join(scratch("ps-gw-cred-state-"), "state.json");
        svc = await startService({
            root: scratch("ps-gw-cred-"),
            stateFile,
            repos: {
                app: { remote: "https://example.com/team/app.git", upstream: fx.remote, gateway: true },
                lib: { remote: lib, gateway: true },
                direct: { remote: "https://example.com/team/direct.git", upstream: fx.remote },
                sbx: { upstream: fx.remote, sandbox: true },
            },
            mintToken: () => { minted += 1; return "upstream-token"; },
            idleCloneMs: 60_000,
            now: () => clock,
        });
        for (const repo of ["app", "lib", "direct"]) {
            const made = await svc.call("POST", "/v1/clones", { rootSessionId: "tree-1", repo });
            assert.equal(made.status, 200, JSON.stringify(made.body));
            clones[repo] = made.body.path;
        }
    });

    it("gives a gateway clone a credential of its own, keeps only its SHA-256, and points origin at the gateway", async () => {
        for (const kind of ["", "--push"]) {
            assert.equal(await git(["-C", clones.app, "remote", "get-url", ...(kind ? [kind] : []), "origin"]), `${svc.base}/git/app.git`);
        }
        const secret = credentialOf(clones.app);
        assert.match(secret, /^[A-Za-z0-9_-]{43}$/, "32 random bytes");
        if (process.platform !== "win32") {
            assert.equal(fs.statSync(path.join(clones.app, ".git", "repo-service", "credential")).mode & 0o777, 0o600);
        }
        assert.equal(svc.service.state().clones["sessions/tree-1/app"].credentialHash, sha256(secret));
        const saved = fs.readFileSync(stateFile, "utf8");
        assert.ok(saved.includes(sha256(secret)) && !saved.includes(secret), "the state file keeps the hash, never the credential");
        const listed = await svc.call("GET", "/v1/clones?rootSessionId=tree-1");
        assert.ok(listed.body.clones.every((clone) => !("credentialHash" in clone)), "the API shows no credential hash");
        assert.equal(fs.existsSync(path.join(clones.direct, ".git", "repo-service")), false, "a repo without the gateway gets no credential");
        assert.equal(await git(["-C", clones.direct, "remote", "get-url", "origin"]), "https://example.com/team/direct.git");
    });

    it("writes a credential as the clone uid with none of the service's environment", {
        skip: (process.platform !== "linux" || process.getuid?.() === 0) && "needs a Unix uid other than root",
    }, async () => {
        const fx = await fixture();
        // Any node process that inherits the service's environment loads this file, which leaves a mark.
        const marker = path.join(scratch("ps-gw-env-mark-"), "loaded");
        const preload = path.join(scratch("ps-gw-env-preload-"), "preload.cjs");
        fs.writeFileSync(preload, `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "loaded\\n");\n`);
        const own = await startService({
            root: scratch("ps-gw-env-"),
            repos: { app: { remote: "https://example.com/team/app.git", upstream: fx.remote, gateway: true } },
            cloneUid: process.getuid(),
        });
        const saved = process.env.NODE_OPTIONS;
        process.env.NODE_OPTIONS = `--require ${preload}`;
        let made;
        try {
            made = await own.call("POST", "/v1/clones", { rootSessionId: "tree-env", repo: "app" });
        } finally {
            if (saved === undefined) delete process.env.NODE_OPTIONS;
            else process.env.NODE_OPTIONS = saved;
        }
        assert.equal(made.status, 200, JSON.stringify(made.body));
        assert.match(credentialOf(made.body.path), /^[A-Za-z0-9_-]{43}$/);
        assert.equal(fs.existsSync(marker), false, "the credential writer got none of the service's environment");
    });

    it("gives a push token for the clone's own repo only, never an upstream token for a gateway repo", async () => {
        const appSecret = credentialOf(clones.app);
        const missing = await tokenAsk(svc, "git/app.git");
        assert.deepEqual([missing.status, missing.body.error.code], [403, "CLONE_CREDENTIAL_REQUIRED"]);
        // Another repo's credential, a stale or cut one, and odd lengths: all refused, none an error.
        for (const wrong of [credentialOf(clones.lib), appSecret.slice(0, -1), "x", "y".repeat(500), "z".repeat(600)]) {
            const refused = await tokenAsk(svc, "git/app.git", wrong);
            assert.deepEqual([refused.status, refused.body.error.code], [403, "CLONE_CREDENTIAL_INVALID"], wrong.slice(0, 8));
        }
        const issued = await tokenAsk(svc, "git/app.git", appSecret);
        assert.equal(issued.status, 200, JSON.stringify(issued.body));
        assert.equal(issued.body.username, "x-clone");
        assert.match(issued.body.password, /^[A-Za-z0-9_-]{43}$/);
        const direct = await svc.call("POST", "/v1/token", { protocol: "https", host: "example.com", path: "team/app.git", cloneCredential: appSecret });
        assert.deepEqual([direct.status, direct.body.error.code], [403, "GATEWAY_REMOTE_REQUIRED"], "the repository itself gets no token");
        assert.match(direct.body.error.message, /moves to the gateway when a session next attaches to it/);
        assert.equal(minted, 0, "no upstream token was minted for a gateway repo");
        // Repos without the gateway are served as before.
        assert.deepEqual((await svc.call("POST", "/v1/token", { protocol: "https", host: "example.com", path: "team/direct.git" })).body,
            { username: "x-token", password: "upstream-token" });
        assert.equal(minted, 1);
        assert.equal((await tokenAsk(svc, "git/sbx.git")).body.username, "x-token");
    });

    it("opens a gateway repo's git remote only with a push token given for that repo", async () => {
        const infoRefs = async (repo, password) => {
            const response = await fetch(`${svc.base}/git/${repo}.git/info/refs?service=git-upload-pack`, {
                headers: password ? { authorization: `Basic ${Buffer.from(`x-clone:${password}`).toString("base64")}` } : {},
            });
            await response.arrayBuffer();
            return response.status;
        };
        const appToken = (await tokenAsk(svc, "git/app.git", credentialOf(clones.app))).body.password;
        const libToken = (await tokenAsk(svc, "git/lib.git", credentialOf(clones.lib))).body.password;
        const sandboxToken = (await tokenAsk(svc, "git/sbx.git")).body.password;
        assert.equal(await infoRefs("app"), 401);
        assert.equal(await infoRefs("app", libToken), 401, "lib's token does not open app");
        assert.equal(await infoRefs("app", sandboxToken), 401, "a sandbox token does not open a gateway repo");
        assert.equal(await infoRefs("sbx", appToken), 401, "nor a push token a sandbox");
        assert.equal(await infoRefs("app", appToken), 200);
        const dumb = await fetch(`${svc.base}/git/app.git/HEAD`, { headers: { authorization: `Basic ${Buffer.from(`x-clone:${appToken}`).toString("base64")}` } });
        assert.equal(dumb.status, 404, "only git's smart HTTP");
        await dumb.arrayBuffer();
    });

    it("forwards a push with the default forward, and a restored clone's new credential replaces the old one", async () => {
        await git(["-C", clones.lib, "switch", "-q", "-c", "agent/default"]);
        const sha = await commitIn(clones.lib, "default.txt");
        const pushed = await tryGit(["-C", clones.lib, "push", "origin", "HEAD:refs/heads/agent/default"], { env: svc.env });
        assert.equal(pushed.ok, true, pushed.stderr);
        assert.equal(await git(["-C", lib, "rev-parse", "refs/heads/agent/default"]), sha);
        const fetched = await tryGit(["-C", clones.lib, "fetch", "origin"], { env: svc.env });
        assert.equal(fetched.ok, true, fetched.stderr);

        const oldSecret = credentialOf(clones.lib);
        const oldToken = (await tokenAsk(svc, "git/lib.git", oldSecret)).body.password;
        clock += 120_000;
        assert.ok((await svc.service.removeIdleClones()).some((removal) => removal.checkout === "sessions/tree-1/lib"));
        const restored = await svc.call("POST", "/v1/clones/restore", { rootSessionId: "tree-1", repo: "lib", sessionId: "s1" });
        assert.equal(restored.body.restored, true, JSON.stringify(restored.body));
        const newSecret = credentialOf(clones.lib);
        assert.notEqual(newSecret, oldSecret);
        assert.equal((await tokenAsk(svc, "git/lib.git", oldSecret)).status, 403, "the old credential stops working");
        assert.equal((await tokenAsk(svc, "git/lib.git", newSecret)).status, 200);
        const stale = await fetch(`${svc.base}/git/lib.git/info/refs?service=git-upload-pack`, {
            headers: { authorization: `Basic ${Buffer.from(`x-clone:${oldToken}`).toString("base64")}` },
        });
        assert.equal(stale.status, 401, "and so do the push tokens given for it");
        await stale.arrayBuffer();
    });
});

describe("push gateway: forwarding (4.4) and pull requests (4.5)", () => {
    let svc;
    let upstream;
    let root;
    let clone;
    let topic;
    let automation;
    const pullRequests = [];
    const active = new Map();
    const push = (dir, ...args) => tryGit(["-C", dir, "push", ...args], { env: svc.env });
    before(async () => {
        const fx = await fixture();
        root = scratch("ps-gw-fwd-");
        upstream = await upstreamRepo(fx, scratch("ps-gw-fwd-up-"), "app.git");
        svc = await startService({
            root,
            stateFile: path.join(scratch("ps-gw-fwd-state-"), "state.json"),
            repos: { app: { remote: upstream, gateway: true, prTargets: ["main", "release/1"] } },
            cloneRequestLimit: UNLIMITED,
            forwardPush: (request) => request.run(request.args, ISOLATED),
            createPullRequest: async (request) => {
                pullRequests.push(request);
                // Long enough for two requests at once to overlap.
                await new Promise((resolve) => setTimeout(resolve, 50));
                const key = `${request.sourceRef} ${request.targetRef}`;
                if (active.has(key)) return { ...active.get(key), existing: true };
                const created = { pullRequestId: active.size + 1, url: `https://example.com/pr/${active.size + 1}`, createdBy: "writer-1" };
                active.set(key, created);
                return created;
            },
        });
        clone = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-1", repo: "app" })).body.path;
        await git(["-C", clone, "switch", "-q", "-c", "agent/topic"]);
        topic = await commitIn(clone, "topic.txt");
    });

    it("forwards one branch to the upstream, records it, and brings it into the mirror", async () => {
        const pushed = await push(clone, "origin", "HEAD:refs/heads/agent/topic");
        assert.equal(pushed.ok, true, pushed.stderr);
        assert.ok(pushed.stderr.includes(`${MESSAGES.forwarded}: refs/heads/agent/topic`), pushed.stderr);
        for (const repo of [upstream, path.join(root, "repos", "app.git"), path.join(root, "gateways", "app.git")]) {
            assert.equal(await git(["-C", repo, "rev-parse", "refs/heads/agent/topic"]), topic, repo);
        }
        const state = svc.service.state();
        assert.deepEqual(state.gatewayIntents, []);
        assert.deepEqual(state.gatewayForwards.map(({ cloneId, rootSessionId, repo, ref, sha }) => ({ cloneId, rootSessionId, repo, ref, sha })),
            [{ cloneId: "sessions/tree-1/app", rootSessionId: "tree-1", repo: "app", ref: "refs/heads/agent/topic", sha: topic }]);
    });

    it("refuses protected branches in any letter case, a tag, several refs at once and deletions before anything leaves", async () => {
        const before = await git(["-C", upstream, "for-each-ref"]);
        for (const [args, message] of [
            [["origin", "HEAD:refs/heads/main"], MESSAGES.protectedBranch],
            [["origin", "HEAD:refs/heads/MAIN"], MESSAGES.protectedBranch],
            [["origin", "HEAD:refs/heads/Master"], MESSAGES.protectedBranch],
            [["origin", "HEAD:refs/heads/release/2"], MESSAGES.protectedBranch],
            [["origin", "HEAD:refs/heads/Release/x"], MESSAGES.protectedBranch],
            [["origin", "HEAD:refs/tags/v1"], MESSAGES.notBranch],
            [["origin", "HEAD:refs/heads/agent/a", "HEAD:refs/heads/agent/b"], MESSAGES.multipleRefs],
            [["origin", "--delete", "agent/topic"], MESSAGES.deletion],
            // Around the service, straight into the gateway repository: its hook takes nothing.
            [[path.join(root, "gateways", "app.git"), "HEAD:refs/heads/agent/direct"], MESSAGES.notThroughService],
        ]) {
            const refused = await push(clone, ...args);
            assert.equal(refused.ok, false, args.join(" "));
            assert.ok(refused.stderr.includes(message), `${args.join(" ")}: ${refused.stderr}`);
        }
        assert.equal(await git(["-C", upstream, "for-each-ref"]), before, "the upstream is unchanged");
        assert.equal((await tryGit(["-C", path.join(root, "gateways", "app.git"), "rev-parse", "--verify", "-q", "refs/heads/agent/direct"])).ok, false);
        assert.deepEqual(svc.service.state().gatewayIntents, []);
    });

    it("tells a session refused a protected branch to ask the person, then go through a pull request", async () => {
        const refused = await push(clone, "origin", "HEAD:refs/heads/main");
        assert.equal(refused.ok, false);
        for (const line of [`${MESSAGES.protectedBranch}: refs/heads/main`, ...branchFallback("main")]) {
            assert.ok(refused.stderr.includes(line), `${line}\n${refused.stderr}`);
        }
        assert.match(refused.stderr, /Ask the person first/);
    });

    it("passes the upstream's refusal back, also of a forced push the gateway itself would take", async () => {
        const blocked = await push(clone, "origin", "HEAD:refs/heads/agent/blocked-1");
        assert.equal(blocked.ok, false);
        assert.ok(blocked.stderr.includes(`${MESSAGES.upstreamRejected}: refs/heads/agent/blocked-1 [remote rejected]`), blocked.stderr);
        assert.match(blocked.stderr, /upstream: upstream-policy: refs\/heads\/agent\/blocked-1 is not allowed/);
        // A policy's refusal: the way on is a pull request, with the person's consent.
        for (const line of branchFallback("agent/blocked-1")) assert.ok(blocked.stderr.includes(line), `${line}\n${blocked.stderr}`);

        await git(["-C", clone, "reset", "-q", "--hard", "HEAD~1"]);
        await commitIn(clone, "rewritten.txt");
        const forced = await push(clone, "--force", "origin", "HEAD:refs/heads/agent/topic");
        assert.equal(forced.ok, false);
        assert.ok(forced.stderr.includes(`${MESSAGES.upstreamRejected}: refs/heads/agent/topic [rejected]`), forced.stderr);
        assert.ok(forced.stderr.includes(MESSAGES.branchMoved), forced.stderr);
        assert.doesNotMatch(forced.stderr, /Ask the person first/, "not a fast-forward is the session's own to sort out");
        assert.equal(await git(["-C", upstream, "rev-parse", "refs/heads/agent/topic"]), topic, "never forced upstream");
        assert.equal((await tryGit(["-C", upstream, "rev-parse", "--verify", "-q", "refs/heads/agent/blocked-1"])).ok, false);
        assert.deepEqual(svc.service.state().gatewayForwards.map((record) => record.sha), [topic], "nothing new is recorded");
        assert.deepEqual(svc.service.state().gatewayIntents, []);
        await git(["-C", clone, "reset", "-q", "--hard", topic]);
    });

    it("takes a fast-forward commit onto a branch someone else made, as a developer's push would", async () => {
        // An automation opens a branch of its own in the repository, around the gateway.
        automation = path.join(scratch("ps-gw-fwd-auto-"), "work");
        await git(["clone", "-q", upstream, automation]);
        await git(["-C", automation, "switch", "-q", "-c", "automation/update"]);
        const theirs = await commitIn(automation, "automation.txt");
        await git(["-C", automation, "push", "-q", "origin", "HEAD:refs/heads/automation/update"]);
        await svc.service.refresh();
        const fetched = await tryGit(["-C", clone, "fetch", "-q", "origin"], { env: svc.env });
        assert.equal(fetched.ok, true, fetched.stderr);
        await git(["-C", clone, "switch", "-q", "-c", "automation/update", "origin/automation/update"]);
        const correction = await commitIn(clone, "correction.txt");
        const pushed = await push(clone, "origin", "HEAD:refs/heads/automation/update");
        assert.equal(pushed.ok, true, pushed.stderr);
        assert.ok(pushed.stderr.includes(`${MESSAGES.forwarded}: refs/heads/automation/update`), pushed.stderr);
        assert.deepEqual([await git(["-C", upstream, "rev-parse", "refs/heads/automation/update"]),
            await git(["-C", upstream, "rev-parse", "refs/heads/automation/update~1"])], [correction, theirs]);
        assert.equal(svc.service.state().gatewayForwards.find((record) => record.ref === "refs/heads/automation/update")?.cloneId, "sessions/tree-1/app");
    });

    it("brings a branch the upstream refused as not a fast-forward into the mirror and the gateway, for the session's next fetch", async () => {
        // The automation adds to its branch again; the session's next commit is not on top of it.
        await git(["-C", automation, "pull", "-q", "--ff-only", "origin", "automation/update"]);
        const theirs = await commitIn(automation, "automation-2.txt");
        await git(["-C", automation, "push", "-q", "origin", "HEAD:refs/heads/automation/update"]);
        await commitIn(clone, "correction-2.txt");
        const refused = await push(clone, "origin", "HEAD:refs/heads/automation/update");
        assert.equal(refused.ok, false);
        assert.ok(refused.stderr.includes(`${MESSAGES.upstreamRejected}: refs/heads/automation/update [rejected]`), refused.stderr);
        assert.ok(refused.stderr.includes(MESSAGES.branchMoved), refused.stderr);
        for (const repo of [path.join(root, "repos", "app.git"), path.join(root, "gateways", "app.git")]) {
            assert.equal(await git(["-C", repo, "rev-parse", "refs/heads/automation/update"]), theirs, repo);
        }
        const fetched = await tryGit(["-C", clone, "fetch", "-q", "origin"], { env: svc.env });
        assert.equal(fetched.ok, true, fetched.stderr);
        assert.equal(await git(["-C", clone, "rev-parse", "origin/automation/update"]), theirs, "the session's next fetch has the new tip");
        await git(["-C", clone, "rebase", "-q", "origin/automation/update"]);
        const pushed = await push(clone, "origin", "HEAD:refs/heads/automation/update");
        assert.equal(pushed.ok, true, pushed.stderr);
        assert.equal(await git(["-C", upstream, "rev-parse", "refs/heads/automation/update~1"]), theirs);
        await git(["-C", clone, "switch", "-q", "agent/topic"]);
    });

    it("opens a pull request only from the clone's own pushed branch that is still the upstream's tip, to an allowed target, once", async () => {
        const credential = credentialOf(clone);
        const pr = (body) => svc.call("POST", "/v1/pull-requests", { cloneCredential: credential, title: "Add the topic", ...body });
        const other = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-2", repo: "app" })).body.path;
        await git(["-C", other, "switch", "-q", "-c", "agent/other"]);
        await commitIn(other, "other.txt");
        assert.equal((await push(other, "origin", "HEAD:refs/heads/agent/other")).ok, true);

        const refusals = [
            [{ cloneCredential: "not-a-credential", sourceRef: "agent/topic", title: "x" }, 403, "CLONE_CREDENTIAL_INVALID"],
            [{ cloneCredential: credential, sourceRef: "agent/other", targetRef: "main", title: "x" }, 403, "PR_SOURCE_NOT_PUSHED"],
            [{ cloneCredential: credential, sourceRef: "agent/never", targetRef: "main", title: "x" }, 403, "PR_SOURCE_NOT_PUSHED"],
            [{ cloneCredential: credential, sourceRef: "agent/topic", targetRef: "develop", title: "x" }, 400, "PR_TARGET_NOT_ALLOWED"],
            [{ cloneCredential: credential, sourceRef: "agent/topic", targetRef: "a b", title: "x" }, 400, "BAD_REQUEST"],
            [{ cloneCredential: credential, sourceRef: "agent/topic", targetRef: "main", title: "" }, 400, "BAD_REQUEST"],
            [{ cloneCredential: credential, sourceRef: "agent/topic", targetRef: "main", title: "x", autoComplete: "yes" }, 400, "BAD_REQUEST"],
            [{ cloneCredential: credential, sourceRef: "agent/topic", targetRef: "main", title: "x", vote: 10 }, 400, "BAD_REQUEST"],
        ];
        for (const [body, status, code] of refusals) {
            const refused = await svc.call("POST", "/v1/pull-requests", body);
            assert.deepEqual([refused.status, refused.body.error?.code], [status, code], JSON.stringify(body));
        }
        assert.equal(pullRequests.length, 0, "no refused request reaches the hook");

        const asked = { sourceRef: "refs/heads/agent/topic", targetRef: "main", description: "Adds the topic.", requestedBy: "ada@example.com", workItemIds: [7] };
        const [first, second] = await Promise.all([pr(asked), pr(asked)]);
        assert.equal(first.status, 200, JSON.stringify(first.body));
        assert.deepEqual(first.body, { pullRequestId: 1, url: "https://example.com/pr/1", createdBy: "writer-1", targetRef: "refs/heads/main" });
        assert.deepEqual(second.body, first.body);
        assert.equal(pullRequests.length, 1, "two requests at once ask the upstream once");
        const [request] = pullRequests;
        assert.deepEqual(
            [request.repo, request.url, request.sourceRef, request.targetRef, request.isDraft, request.autoComplete, request.workItemIds, request.cloneId, request.rootSessionId, request.requestedBy],
            ["app", upstream, "refs/heads/agent/topic", "refs/heads/main", false, false, [7], "sessions/tree-1/app", "tree-1", "ada@example.com"],
        );
        assert.equal(request.description, "Adds the topic.\n\n---\nOpened through the repo service push gateway for session tree-1, requested by ada@example.com.");
        const again = await pr({ sourceRef: "agent/topic", targetRef: "refs/heads/main" });
        assert.deepEqual(again.body, { ...first.body, existing: true }, "the active pull request comes back");
        const omitted = await pr({ sourceRef: "agent/topic" });
        assert.deepEqual(omitted.body, { ...first.body, existing: true }, "none named: the default branch, one of prTargets");
        assert.equal(pullRequests.at(-1).targetRef, "refs/heads/main");
        assert.equal((await pr({ sourceRef: "agent/topic", targetRef: "release/1", isDraft: true })).status, 200);
        // The footer counts toward the provider's 4000 characters.
        const footer = pullRequests.at(-1).description;
        const room = 4000 - footer.length - 2;
        const tooLong = await pr({ sourceRef: "agent/topic", targetRef: "release/1", description: "d".repeat(room + 1) });
        assert.deepEqual([tooLong.status, tooLong.body.error.code], [400, "BAD_REQUEST"]);
        assert.equal((await pr({ sourceRef: "agent/topic", targetRef: "release/1", description: "d".repeat(room) })).status, 200);
        assert.equal(pullRequests.at(-1).description.length, 4000);

        // Someone moves the branch upstream, around the gateway: the clone's push is no longer its tip.
        await git(["-C", other, "fetch", "-q", upstream, "refs/heads/agent/topic"]);
        await git(["-C", other, "switch", "-q", "--detach", "FETCH_HEAD"]);
        await commitIn(other, "elsewhere.txt");
        await git(["-C", other, "push", "-q", upstream, "HEAD:refs/heads/agent/topic"]);
        const moved = await pr({ sourceRef: "agent/topic", targetRef: "main" });
        assert.deepEqual([moved.status, moved.body.error.code], [403, "PR_SOURCE_MOVED"]);
    });

    it("keeps the gateway's refs equal to the mirror's on refresh: branches made or deleted upstream follow", async () => {
        const gateway = path.join(root, "gateways", "app.git");
        await git(["-C", clone, "push", "-q", upstream, "HEAD:refs/heads/agent/upstream-only"]);
        await git(["-C", upstream, "update-ref", "-d", "refs/heads/agent/other"]);
        assert.ok(await git(["-C", gateway, "rev-parse", "--verify", "refs/heads/agent/other"]));
        await svc.service.refresh();
        assert.equal(await git(["-C", gateway, "rev-parse", "refs/heads/agent/upstream-only"]), topic);
        assert.equal((await tryGit(["-C", gateway, "rev-parse", "--verify", "-q", "refs/heads/agent/other"])).ok, false);
        assert.equal(await git(["-C", gateway, "rev-parse", "refs/heads/agent/topic"]), await git(["-C", upstream, "rev-parse", "refs/heads/agent/topic"]));
    });
});

describe("push gateway: a developer's branches (any branch but the protected ones)", () => {
    let svc;
    let upstream;
    let root;
    let clone;
    const pullRequests = [];
    const createPullRequest = async (request) => {
        pullRequests.push(request);
        return { pullRequestId: pullRequests.length, url: `https://example.com/pr/${pullRequests.length}`, createdBy: "writer-1" };
    };
    const push = (dir, ...args) => tryGit(["-C", dir, "push", ...args], { env: svc.env });
    /** Runs repo-branch.mjs in `cwd` as a session would, and resolves { ok, code, stdout, stderr }. */
    const runBranch = (cwd, args, env = svc.env) => new Promise((resolve) => {
        execFile(process.execPath, [BRANCH_HELPER, ...args], { cwd, env: gitEnv(env) }, (error, stdout, stderr) => {
            resolve({ ok: !error, code: error ? error.code : 0, stdout: String(stdout), stderr: String(stderr) });
        });
    });
    /** A bare upstream whose default branch is trunk, with a develop branch too. */
    const trunkUpstream = async (fx, dir, name = "app.git") => {
        const target = await upstreamRepo(fx, dir, name);
        await git(["-C", target, "branch", "trunk", "main"]);
        await git(["-C", target, "branch", "develop", "main"]);
        await git(["-C", target, "symbolic-ref", "HEAD", "refs/heads/trunk"]);
        return target;
    };
    before(async () => {
        const fx = await fixture();
        root = scratch("ps-gw-dev-");
        upstream = await trunkUpstream(fx, scratch("ps-gw-dev-up-"));
        svc = await startService({
            root,
            stateFile: path.join(scratch("ps-gw-dev-state-"), "state.json"),
            repos: { app: { remote: upstream, gateway: true } },
            cloneRequestLimit: UNLIMITED,
            forwardPush: (request) => request.run(request.args, ISOLATED),
            createPullRequest,
        });
        clone = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-dev", repo: "app" })).body.path;
        await commitIn(clone, "dev.txt");
    });

    it("refuses the repo's default branch, also one not named main, and every push while the mirror's HEAD names no branch", async () => {
        for (const ref of ["refs/heads/trunk", "refs/heads/Trunk"]) {
            const refused = await push(clone, "origin", `HEAD:${ref}`);
            assert.equal(refused.ok, false, ref);
            assert.ok(refused.stderr.includes(`${MESSAGES.defaultBranch}: ${ref}`), refused.stderr);
        }
        const mirror = path.join(root, "repos", "app.git");
        await git(["-C", mirror, "update-ref", "--no-deref", "HEAD", await git(["-C", mirror, "rev-parse", "HEAD"])]);
        const unknown = await push(clone, "origin", "HEAD:refs/heads/feature/x");
        assert.equal(unknown.ok, false);
        assert.ok(unknown.stderr.includes(`${MESSAGES.defaultBranchUnknown}: refs/heads/feature/x`), unknown.stderr);
        assert.ok(svc.events.some((entry) => entry.event === "gateway.default_branch_unknown"));
        await git(["-C", mirror, "symbolic-ref", "HEAD", "refs/heads/trunk"]);
        const pushed = await push(clone, "origin", "HEAD:refs/heads/feature/x");
        assert.equal(pushed.ok, true, pushed.stderr);
        assert.equal(await git(["-C", upstream, "rev-parse", "refs/heads/feature/x"]), await git(["-C", clone, "rev-parse", "HEAD"]));
        assert.equal(await git(["-C", upstream, "rev-parse", "refs/heads/trunk"]), await git(["-C", upstream, "rev-parse", "refs/heads/main"]));
    });

    it("opens a pull request into any branch the repository has, into its default branch when none is named, with auto-complete when asked", async () => {
        const pushed = await push(clone, "origin", "HEAD:refs/heads/feature/pr");
        assert.equal(pushed.ok, true, pushed.stderr);
        const pr = (body) => svc.call("POST", "/v1/pull-requests", { cloneCredential: credentialOf(clone), sourceRef: "feature/pr", title: "Feature", ...body });
        const into = await pr({ targetRef: "develop", autoComplete: true });
        assert.equal(into.status, 200, JSON.stringify(into.body));
        assert.equal(into.body.targetRef, "refs/heads/develop");
        assert.deepEqual([pullRequests.at(-1).targetRef, pullRequests.at(-1).autoComplete], ["refs/heads/develop", true], "the adapter applies auto-complete");
        const omitted = await pr({});
        assert.equal(omitted.status, 200, JSON.stringify(omitted.body));
        assert.equal(omitted.body.targetRef, "refs/heads/trunk", "none named: the repo's default branch, also when it is not main");
        assert.deepEqual([pullRequests.at(-1).targetRef, pullRequests.at(-1).autoComplete], ["refs/heads/trunk", false]);
    });

    it("refuses a pull request into a branch the repository does not have, or into its own source", async () => {
        const asked = pullRequests.length;
        const pr = (body) => svc.call("POST", "/v1/pull-requests", { cloneCredential: credentialOf(clone), sourceRef: "feature/pr", title: "Feature", ...body });
        const missing = await pr({ targetRef: "no-such-branch" });
        assert.deepEqual([missing.status, missing.body.error.code], [404, "PR_TARGET_NOT_FOUND"]);
        const itself = await pr({ targetRef: "refs/heads/feature/pr" });
        assert.deepEqual([itself.status, itself.body.error.code], [400, "BAD_REQUEST"]);
        assert.equal(pullRequests.length, asked, "neither reaches the adapter");
    });

    it("keeps a deployment's limits: a branch prefix for pushes, and prTargets for pull requests", async () => {
        const fx = await fixture();
        const limited = await startService({
            root: scratch("ps-gw-prefix-"),
            repos: { app: { remote: await trunkUpstream(fx, scratch("ps-gw-prefix-up-")), gateway: true, prTargets: ["release/1"] } },
            gatewayBranchPrefix: "agent/",
            forwardPush: (request) => request.run(request.args, ISOLATED),
            createPullRequest,
        });
        const work = (await limited.call("POST", "/v1/clones", { rootSessionId: "tree-prefix", repo: "app" })).body.path;
        await commitIn(work, "prefix.txt");
        const outside = await tryGit(["-C", work, "push", "origin", "HEAD:refs/heads/feature/x"], { env: limited.env });
        assert.equal(outside.ok, false);
        for (const line of [`${MESSAGES.outsidePrefix} (agent/...): refs/heads/feature/x`, ...branchFallback("feature/x", "agent/")]) {
            assert.ok(outside.stderr.includes(line), `${line}\n${outside.stderr}`);
        }
        const inside = await tryGit(["-C", work, "push", "origin", "HEAD:refs/heads/agent/x"], { env: limited.env });
        assert.equal(inside.ok, true, inside.stderr);

        const pr = (body) => limited.call("POST", "/v1/pull-requests", { cloneCredential: credentialOf(work), sourceRef: "agent/x", title: "Limited", ...body });
        const omitted = await pr({});
        assert.deepEqual([omitted.status, omitted.body.error?.code], [400, "PR_TARGET_REQUIRED"], "the default branch is not one of prTargets");
        const develop = await pr({ targetRef: "develop" });
        assert.deepEqual([develop.status, develop.body.error?.code], [400, "PR_TARGET_NOT_ALLOWED"], "an existing branch outside prTargets");
        const allowed = await pr({ targetRef: "release/1" });
        assert.deepEqual([allowed.status, allowed.body.targetRef], [200, "refs/heads/release/1"]);
    });

    it("fetches one branch now through repo-branch, for a branch someone else just pushed", async () => {
        // An automation pushes a branch straight to the repository; the service has not fetched since.
        const automation = path.join(scratch("ps-gw-dev-auto-"), "work");
        await git(["clone", "-q", upstream, automation]);
        await git(["-C", automation, "switch", "-q", "-c", "automation/new"]);
        const theirs = await commitIn(automation, "new.txt");
        await git(["-C", automation, "push", "-q", "origin", "HEAD:refs/heads/automation/new"]);
        assert.equal((await tryGit(["-C", path.join(root, "gateways", "app.git"), "rev-parse", "--verify", "-q", "refs/heads/automation/new"])).ok, false);

        const fetched = await runBranch(clone, ["fetch", "automation/new"]);
        assert.equal(fetched.ok, true, fetched.stderr);
        assert.deepEqual(JSON.parse(fetched.stdout), { repo: "app", branch: "automation/new", sha: theirs, tracking: "origin/automation/new" });
        assert.equal(await git(["-C", clone, "rev-parse", "origin/automation/new"]), theirs, "the clone has it to switch to");
        assert.equal(await git(["-C", path.join(root, "repos", "app.git"), "rev-parse", "refs/heads/automation/new"]), theirs);

        const missing = await runBranch(clone, ["fetch", "no-such-branch"]);
        assert.equal(missing.ok, false);
        assert.match(missing.stderr, /repo-branch: BRANCH_NOT_FOUND: the repository has no branch no-such-branch/);
        for (const [body, status, code] of [
            [{ cloneCredential: "not-a-credential", branch: "automation/new" }, 403, "CLONE_CREDENTIAL_INVALID"],
            [{ cloneCredential: credentialOf(clone), branch: "../x" }, 400, "BAD_REQUEST"],
            [{ cloneCredential: credentialOf(clone), branch: "automation/new", depth: 1 }, 400, "BAD_REQUEST"],
        ]) {
            const refused = await svc.call("POST", "/v1/branches/fetch", body);
            assert.deepEqual([refused.status, refused.body.error?.code], [status, code], JSON.stringify(body));
        }
    });

    it("opens a pull request through repo-branch with the target, draft, auto-complete and description it is given", async () => {
        const pushed = await push(clone, "origin", "HEAD:refs/heads/feature/helper");
        assert.equal(pushed.ok, true, pushed.stderr);
        const descriptionFile = path.join(scratch("ps-gw-dev-desc-"), "description.md");
        fs.writeFileSync(descriptionFile, "Fixes the `thing`.\n\nIt was \"wrong\".");
        const opened = await runBranch(clone, [
            "pull-request", "feature/helper", "--into", "develop", "--title", "Helper", "--description-file", descriptionFile,
            "--draft", "--auto-complete", "--requested-by", "ada@example.com", "--work-item", "7",
        ]);
        assert.equal(opened.ok, true, opened.stderr);
        assert.equal(JSON.parse(opened.stdout).targetRef, "refs/heads/develop");
        const request = pullRequests.at(-1);
        assert.deepEqual(
            [request.sourceRef, request.targetRef, request.title, request.isDraft, request.autoComplete, request.requestedBy, request.workItemIds],
            ["refs/heads/feature/helper", "refs/heads/develop", "Helper", true, true, "ada@example.com", [7]],
        );
        assert.ok(request.description.startsWith("Fixes the `thing`.\n\nIt was \"wrong\".\n\n---\n"), request.description);
        for (const [args, reason] of [
            [["pull-request", "feature/helper"], /needs --title/],
            [["pull-request", "feature/helper", "--title", "x", "--description", "a", "--description-file", descriptionFile], /not both/],
            [["fetch", "feature/helper", "--draft"], /fetch takes a branch only/],
            [["merge", "feature/helper"], /unknown command/],
        ]) {
            const misuse = await runBranch(clone, args);
            assert.deepEqual([misuse.ok, misuse.code], [false, 2], args.join(" "));
            assert.match(misuse.stderr, reason);
        }
    });

    it("follows the repository's default branch at each refresh, for an adopted repo too, and takes no push while the mirror lacks it", async () => {
        const fx = await fixture();
        const ado = scratch("ps-gw-head-ado-");
        const moving = await trunkUpstream(fx, ado, "app");
        const rewrite = adoRewrite(ado);
        const remote = `${ADO}app`;
        const headRoot = scratch("ps-gw-head-");
        // The embedding application prepares the mirror, then adopts it with the gateway.
        const preparer = createRepoService({ root: headRoot, repos: { app: { remote: moving } }, runGit: (args) => git(args), log: () => {} });
        try { await preparer.prepare(); } finally { await preparer.close(); }
        const mirror = path.join(headRoot, "repos", "app.git");
        await git(["-C", mirror, "remote", "set-url", "origin", remote]);
        const asked = [];
        const adopted = await startService({
            root: headRoot,
            stateFile: path.join(scratch("ps-gw-head-state-"), "state.json"),
            repos: {},
            runGit: (args) => git(args, { env: rewrite }),
            forwardPush: (request) => request.run(request.args, { ...ISOLATED, ...rewrite }),
            createPullRequest: async (request) => {
                asked.push(request);
                return { pullRequestId: asked.length, url: `https://example.com/pr/${asked.length}` };
            },
        });
        assert.deepEqual(await adopted.service.adoptPreparedRepository("app", { remote, sandbox: false, credentialKey: "shared-key", gateway: true }),
            { repo: "app", defaultBranch: "trunk" });
        const work = (await adopted.call("POST", "/v1/clones", { rootSessionId: "tree-head", repo: "app" })).body.path;
        await commitIn(work, "head.txt");
        const pushTo = (ref) => tryGit(["-C", work, "push", "origin", `HEAD:${ref}`], { env: adopted.env });

        // The repository's default branch moves from trunk to develop, and trunk goes; the next refresh follows.
        await git(["-C", moving, "symbolic-ref", "HEAD", "refs/heads/develop"]);
        await git(["-C", moving, "update-ref", "-d", "refs/heads/trunk"]);
        await adopted.service.refresh();
        assert.equal(await git(["-C", mirror, "symbolic-ref", "HEAD"]), "refs/heads/develop");
        const refused = await pushTo("refs/heads/develop");
        assert.equal(refused.ok, false);
        assert.ok(refused.stderr.includes(`${MESSAGES.defaultBranch}: refs/heads/develop`), refused.stderr);
        const pushed = await pushTo("refs/heads/feature/head");
        assert.equal(pushed.ok, true, pushed.stderr);
        const pr = await adopted.call("POST", "/v1/pull-requests", { cloneCredential: credentialOf(work), sourceRef: "feature/head", title: "Head" });
        assert.deepEqual([pr.status, pr.body.targetRef, asked.at(-1)?.targetRef], [200, "refs/heads/develop", "refs/heads/develop"],
            "none named: the new default branch");

        // A HEAD naming a branch the mirror no longer has is no default branch: no push is taken.
        await git(["-C", mirror, "update-ref", "-d", "refs/heads/develop"]);
        const unknown = await pushTo("refs/heads/feature/later");
        assert.equal(unknown.ok, false);
        assert.ok(unknown.stderr.includes(`${MESSAGES.defaultBranchUnknown}: refs/heads/feature/later`), unknown.stderr);
    });

    it("limits each clone's branch fetches and pull requests, runs few fetches at once, and remembers a missing branch briefly", { timeout: 60_000 }, async () => {
        const fx = await fixture();
        let clock = 1_000_000;
        let reads = 0;
        let hold = null;
        let heldReads = 0;
        const limits = await startService({
            root: scratch("ps-gw-limits-"),
            repos: { app: { remote: await trunkUpstream(fx, scratch("ps-gw-limits-up-")), gateway: true } },
            now: () => clock,
            // The service's reads of the repository's branches, counted, and held on demand.
            runGit: async (args) => {
                if (args.includes("ls-remote") && !args.includes("--symref")) {
                    reads += 1;
                    if (hold) {
                        heldReads += 1;
                        await hold.promise;
                    }
                }
                return git(args);
            },
            forwardPush: (request) => request.run(request.args, ISOLATED),
            createPullRequest: async () => ({ pullRequestId: 1, url: "https://example.com/pr/1" }),
        });
        const cloneFor = async (tree) => (await limits.call("POST", "/v1/clones", { rootSessionId: tree, repo: "app" })).body.path;
        const one = await cloneFor("tree-l1");
        const fetchBranch = async (clone, branch) => {
            const response = await fetch(new URL("/v1/branches/fetch", limits.base), {
                method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cloneCredential: credentialOf(clone), branch }),
            });
            return { status: response.status, body: await response.json(), retryAfter: response.headers.get("retry-after") };
        };

        // A burst of three, then one per 10 s; the helper shows when to ask again.
        for (let i = 0; i < 3; i += 1) assert.equal((await fetchBranch(one, "develop")).status, 200, `request ${i}`);
        const limited = await fetchBranch(one, "develop");
        assert.deepEqual([limited.status, limited.body.error.code, limited.body.error.retryAfterSeconds, limited.retryAfter], [429, "RATE_LIMITED", 10, "10"]);
        const shown = await runBranch(one, ["fetch", "develop"], limits.env);
        assert.equal(shown.ok, false);
        assert.match(shown.stderr, /repo-branch: RATE_LIMITED: this clone asked for too many branch fetches; try again in 10 s/);
        clock += 10_000;
        assert.equal((await fetchBranch(one, "develop")).status, 200);

        // A branch the repository does not have is answered from memory for 30 s.
        clock += 30_000;
        const before = reads;
        assert.equal((await fetchBranch(one, "no-such-branch")).status, 404);
        assert.equal((await fetchBranch(one, "no-such-branch")).status, 404);
        assert.equal(reads, before + 1, "the second answer came from memory");
        clock += 31_000;
        assert.equal((await fetchBranch(one, "no-such-branch")).status, 404);
        assert.equal(reads, before + 2, "asked again once the memory expired");

        // Pull requests have a budget of their own, with the same limit.
        await commitIn(one, "limits.txt");
        assert.equal((await tryGit(["-C", one, "push", "origin", "HEAD:refs/heads/feature/limits"], { env: limits.env })).ok, true);
        const pr = () => limits.call("POST", "/v1/pull-requests", { cloneCredential: credentialOf(one), sourceRef: "feature/limits", title: "Limits" });
        for (let i = 0; i < 3; i += 1) assert.equal((await pr()).status, 200, `pull request ${i}`);
        const tooMany = await pr();
        assert.deepEqual([tooMany.status, tooMany.body.error.code], [429, "RATE_LIMITED"]);
        assert.match(tooMany.body.error.message, /too many pull requests; try again in \d+ s/);

        // At most four fetches reach the repository at once, whichever clones ask.
        clock += 60_000;
        const two = await cloneFor("tree-l2");
        let open;
        hold = { promise: new Promise((resolve) => { open = resolve; }) };
        const running = [fetchBranch(one, "main"), fetchBranch(one, "develop"), fetchBranch(one, "release/1"), fetchBranch(two, "trunk")];
        await waitFor(() => heldReads === 4);
        const busy = await fetchBranch(two, "feature/limits");
        assert.deepEqual([busy.status, busy.body.error.code, busy.body.error.retryAfterSeconds], [429, "TOO_BUSY", 5]);
        hold = null;
        open();
        assert.deepEqual((await Promise.all(running)).map((answer) => answer.status), [200, 200, 200, 200]);
    });

    it("keeps a branch fetch off a pushed branch until receive-pack has taken the push and exited", { timeout: 60_000 }, async () => {
        const fx = await fixture();
        const raceRoot = scratch("ps-gw-hold-");
        const holding = await startService({
            root: raceRoot,
            repos: { app: { remote: await trunkUpstream(fx, scratch("ps-gw-hold-up-")), gateway: true } },
            forwardPush: (request) => request.run(request.args, ISOLATED),
        });
        const work = (await holding.call("POST", "/v1/clones", { rootSessionId: "tree-hold", repo: "app" })).body.path;
        const sha = await commitIn(work, "hold.txt");
        // A post-receive hook in the gateway repository keeps receive-pack from exiting, after it has
        // updated the ref, until the test lets it go: the window in which the push's lock must still hold.
        const flags = scratch("ps-gw-hold-flags-");
        const started = path.join(flags, "started");
        const release = path.join(flags, "release");
        const sh = (file) => file.replace(/\\/g, "/");
        fs.writeFileSync(path.join(raceRoot, "gateways", "app.git", "hooks", "post-receive"),
            `#!/bin/sh\ncat >/dev/null\n: > '${sh(started)}'\nwhile [ ! -f '${sh(release)}' ]; do sleep 0.1; done\n`, { mode: 0o755 });
        const pushing = tryGit(["-C", work, "push", "origin", "HEAD:refs/heads/feature/hold"], { env: holding.env });
        await waitFor(() => fs.existsSync(started));
        const fetching = holding.call("POST", "/v1/branches/fetch", { cloneCredential: credentialOf(work), branch: "feature/hold" });
        let timer;
        const first = await Promise.race([
            fetching.then(() => "fetched"),
            new Promise((resolve) => { timer = setTimeout(() => resolve("waiting"), 2_000); }),
        ]).finally(() => clearTimeout(timer));
        fs.writeFileSync(release, "");
        const pushed = await pushing;
        assert.equal(first, "waiting", "the fetch waits for receive-pack");
        assert.equal(pushed.ok, true, pushed.stderr);
        const fetched = await fetching;
        assert.deepEqual([fetched.status, fetched.body.sha], [200, sha]);
    });
});

describe("push gateway: compatibility (4.7)", () => {
    it("without the gateway nothing changes: no credential, the configured origin, no gateway state or routes", async () => {
        const fx = await fixture();
        const root = scratch("ps-gw-off-");
        const stateFile = path.join(scratch("ps-gw-off-state-"), "state.json");
        const svc = await startService({ root, stateFile, repos: { app: { remote: fx.remote } } });
        const made = await svc.call("POST", "/v1/clones", { rootSessionId: "tree-0", repo: "app" });
        assert.equal(await git(["-C", made.body.path, "remote", "get-url", "origin"]), fx.remote);
        assert.equal(fs.existsSync(path.join(made.body.path, ".git", "repo-service")), false);
        assert.equal(fs.existsSync(path.join(root, "gateways")), false);
        const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        assert.deepEqual(Object.keys(saved).sort(), ["clones", "leases", "registeredRepos", "removals", "trustedRepositories"]);
        assert.equal("credentialHash" in saved.clones["sessions/tree-0/app"], false);
        assert.deepEqual((await svc.call("GET", "/v1/repos")).body.repos.map((repo) => Object.keys(repo).sort()),
            [["added", "defaultBranch", "repo", "sandbox", "upstream"]]);
        for (const [pathname, body] of [
            ["/v1/pull-requests", { cloneCredential: "x", sourceRef: "agent/x", title: "x" }],
            ["/v1/clones/submodules", { cloneCredential: "x", path: "libs/lib" }],
        ]) assert.equal((await svc.call("POST", pathname, body)).status, 403, pathname);
        const byUrl = await svc.call("GET", "/git/by-url/dev.azure.com/contoso/project/_git/app/info/refs?service=git-upload-pack");
        assert.deepEqual([byUrl.status, byUrl.body.error.code], [404, "NOT_FOUND"]);
    });

    it("adopts a prepared repository with the gateway, keeps it in the trusted definition, and serves it through the gateway", async () => {
        const fx = await fixture();
        const root = scratch("ps-gw-adopt-");
        const stateFile = path.join(scratch("ps-gw-adopt-state-"), "state.json");
        const definition = { remote: "https://example.com/team/app.git", sandbox: false, credentialKey: "shared-key", gateway: true, prTargets: ["main"] };
        const preparer = createRepoService({ root, repos: { app: { remote: fx.remote } }, runGit: (args) => git(args), log: () => {} });
        try { await preparer.prepare(); } finally { await preparer.close(); }
        await git(["-C", path.join(root, "repos", "app.git"), "remote", "set-url", "origin", definition.remote]);
        let failGateway = false;
        // The service's own git, failing with a deployment's argument in its command line.
        const runGit = async (args) => {
            if (failGateway && args[0] === "clone" && String(args.at(-1)).includes(`${path.sep}gateways${path.sep}`)) {
                throw Object.assign(new Error(`git -c http.extraHeader=Authorization: Bearer leaked-value ${args.join(" ")} failed`),
                    { stderr: "fatal: cannot make the gateway repository" });
            }
            return git(args);
        };
        const svc = await startService({ root, stateFile, repos: {}, runGit });
        for (const bad of [{ ...definition, gateway: "yes" }, { ...definition, prTargets: ["a b"] }]) {
            await assert.rejects(svc.service.adoptPreparedRepository("app", bad), { code: "BAD_REQUEST" }, JSON.stringify(bad));
        }
        assert.deepEqual(await svc.service.adoptPreparedRepository("app", definition), { repo: "app", defaultBranch: "main" });
        const expected = { ...definition, upstream: definition.remote, adopt: { agents: false, skills: false, instructions: false } };
        assert.deepEqual(svc.service.getRepositoryConfig("app"), expected);
        failGateway = true;
        const notReady = await svc.call("POST", "/v1/clones", { rootSessionId: "tree-a", repo: "app" });
        failGateway = false;
        assert.deepEqual([notReady.status, notReady.body.error.code], [502, "GATEWAY_NOT_READY"]);
        assert.doesNotMatch(notReady.body.error.message, /leaked-value|clone/, "no git command line reaches the caller");
        assert.equal(svc.events.findLast((entry) => entry.event === "gateway.not_ready").message, "fatal: cannot make the gateway repository");
        const made = await svc.call("POST", "/v1/clones", { rootSessionId: "tree-a", repo: "app" });
        assert.equal(made.status, 200, JSON.stringify(made.body));
        assert.equal(await git(["-C", made.body.path, "remote", "get-url", "origin"]), `${svc.base}/git/app.git`);
        assert.ok(fs.existsSync(path.join(made.body.path, ".git", "repo-service", "credential")));
        await svc.service.close();
        const restarted = await startService({ root, stateFile, repos: {} });
        assert.deepEqual(restarted.service.getRepositoryConfig("app"), expected, "restored from the trusted state");
    });

    it("moves an adopted repository off the gateway and back in two phases, and a restart keeps what was committed", async () => {
        const fx = await fixture();
        const root = scratch("ps-gw-change-");
        const stateFile = path.join(scratch("ps-gw-change-state-"), "state.json");
        const definition = { remote: "https://example.com/team/app.git", sandbox: false, credentialKey: "shared-key", gateway: true, prTargets: ["main"] };
        await preparedMirror(fx, root, definition.remote);
        const svc = await startService({ root, stateFile, repos: {}, mintToken: () => "upstream-token" });
        await svc.service.adoptPreparedRepository("app", definition);
        const saved = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
        const upstreamToken = async () => (await svc.call("POST", "/v1/token", { protocol: "https", host: "example.com", path: "team/app.git" })).body;
        const clone = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-a", repo: "app" })).body.path;
        const pushToken = (await tokenAsk(svc, "git/app.git", credentialOf(clone))).body.password;
        assert.equal(await infoRefs(svc, "app", pushToken), 200);

        const was = { gateway: true, prTargets: ["main"] };
        const off = { gateway: false };
        const begun = await svc.service.beginGatewayChange("app", off);
        assert.deepEqual(begun, { repo: "app", from: was, to: off, pending: true });
        assert.deepEqual(saved().gatewayChanges, { app: { from: was, to: off } });
        assert.equal(svc.service.getRepositoryConfig("app").gateway, true, "nothing is live before the commit");
        assert.deepEqual(await svc.service.beginGatewayChange("app", off), begun, "an exact retry joins");
        await assert.rejects(svc.service.beginGatewayChange("app", { gateway: true }), { code: "REPO_BUSY" });
        await assert.rejects(svc.service.beginCredentialRebind("app", { credentialKey: "other-key" }), { code: "REPO_BUSY" });
        await assert.rejects(svc.service.adoptPreparedRepository("app", definition), { code: "REPO_EXISTS" });

        assert.deepEqual(await svc.service.commitGatewayChange("app", off), { repo: "app", gateway: false, changed: true });
        const { gateway: _gateway, prTargets: _prTargets, ...plain } = definition;
        const expected = { ...plain, upstream: definition.remote, adopt: { agents: false, skills: false, instructions: false } };
        assert.deepEqual(svc.service.getRepositoryConfig("app"), expected);
        assert.deepEqual(saved().trustedRepositories.app.definition, expected, "the trusted definition, in the snapshot that drops the record");
        assert.equal(saved().gatewayChanges, undefined);
        assert.deepEqual(await upstreamToken(), { username: "x-token", password: "upstream-token" }, "off the gateway, upstream tokens again");
        assert.deepEqual(await svc.service.commitGatewayChange("app", off), { repo: "app", gateway: false, changed: false });
        assert.deepEqual(await svc.service.adoptPreparedRepository("app", plain), { repo: "app", defaultBranch: "main" },
            "adopting the new definition again is a retry");

        await svc.service.beginGatewayChange("app", was);
        assert.deepEqual(await svc.service.commitGatewayChange("app", was), { repo: "app", ...was, changed: true });
        assert.equal((await upstreamToken()).error.code, "GATEWAY_REMOTE_REQUIRED");
        assert.equal(await infoRefs(svc, "app", pushToken), 401, "leaving the gateway dropped the push tokens given before");
        assert.equal(await infoRefs(svc, "app", (await tokenAsk(svc, "git/app.git", credentialOf(clone))).body.password), 200);
        assert.deepEqual(svc.events.filter((entry) => entry.event.startsWith("repo.gateway_")).map((entry) => [entry.event, entry.gateway]), [
            ["repo.gateway_change_begun", false], ["repo.gateway_changed", false], ["repo.gateway_change_begun", true], ["repo.gateway_changed", true],
        ]);
        await svc.service.close();
        const restarted = await startService({ root, stateFile, repos: {} });
        assert.deepEqual(restarted.service.getRepositoryConfig("app"), { ...expected, ...was });
    });

    it("a restart settles a gateway settings change cut short from the startup configuration, once, before serving", async () => {
        const fx = await fixture();
        const root = scratch("ps-gw-settle-");
        const stateFile = path.join(scratch("ps-gw-settle-state-"), "state.json");
        const plain = { remote: "https://example.com/team/app.git", sandbox: false, credentialKey: "shared-key" };
        await preparedMirror(fx, root, plain.remote);
        const events = [];
        const start = (repos = {}) => {
            const service = createRepoService({ root, stateFile, publicUrl: "http://127.0.0.1:1", repos, runGit: (args) => git(args), log: (entry) => events.push(entry) });
            track(() => service.close());
            return service;
        };
        await start().adoptPreparedRepository("app", { ...plain, gateway: true });
        const adopted = fs.readFileSync(stateFile, "utf8");
        const on = { gateway: true };
        const off = { gateway: false };
        const recorded = (changes, base = JSON.parse(adopted)) => fs.writeFileSync(stateFile, JSON.stringify({ ...base, gatewayChanges: changes }));
        const saved = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
        const settled = () => events.filter((entry) => entry.event === "repo.gateway_change_settled").map((entry) => [entry.repo, entry.outcome]);

        recorded({ app: { from: on, to: off } });
        assert.equal(start().getRepositoryConfig("app").gateway, true, "without configuration the trusted settings stay");
        assert.equal(saved().gatewayChanges, undefined);
        assert.equal(saved().trustedRepositories.app.definition.gateway, true);
        recorded({ app: { from: on, to: off } });
        assert.equal(start({ app: plain }).getRepositoryConfig("app").gateway, undefined, "a configuration naming the new settings completes it");
        assert.equal(saved().trustedRepositories.app.definition.gateway, undefined);
        start({ app: plain });
        recorded({ app: { from: off, to: on } }, { gatewayChanges: {} });
        assert.equal(start({ app: { remote: plain.remote } }).getRepositoryConfig("app").gateway, undefined, "a configured repository keeps its startup settings");
        assert.deepEqual(saved().trustedRepositories, {}, "and gains no trusted record");
        recorded({ gone: { from: on, to: off } });
        start();
        assert.deepEqual(settled(), [["app", "rolled_back"], ["app", "completed"], ["app", "rolled_back"], ["gone", "dropped"]],
            "a settled record is not settled again");

        for (const changes of [
            { app: { from: on, to: on } },
            { app: { from: on, to: { gateway: "no" } } },
            { app: { from: on, to: { gateway: true, prTargets: [] } } },
            { app: { from: on, to: off, at: 1 } },
            { app: { from: on, to: { gateway: false, extra: true } } },
            { app: "off" },
        ]) {
            recorded(changes);
            assert.throws(() => start(), { code: "STATE_INVALID" }, JSON.stringify(changes));
        }
        fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(adopted), gatewayChanges: { app: { from: on, to: off } },
            credentialRebinds: { app: { from: "shared-key", to: "other-key" } } }));
        assert.throws(() => start(), { code: "STATE_INVALID" }, "one change of a repository at a time");
        recorded({ app: { from: on, to: off } });
        const before = fs.readFileSync(stateFile, "utf8");
        assert.throws(() => start({ app: { ...plain, gateway: true, prTargets: ["release"] } }), { code: "STATE_INVALID" },
            "a configuration naming neither settings fails startup");
        assert.equal(fs.readFileSync(stateFile, "utf8"), before);
    });

    it("refuses gateway settings changes it could not carry out or settle, and aborts", async () => {
        const fx = await fixture();
        const root = scratch("ps-gw-refuse-");
        const stateFile = path.join(scratch("ps-gw-refuse-state-"), "state.json");
        // A repo added without the gateway has a sandbox remote.
        fs.writeFileSync(stateFile, JSON.stringify({ registeredRepos: {
            added: { upstream: "https://example.com/team/added.git", registeredAt: 1 },
        } }));
        const make = (extra) => {
            const service = createRepoService({ root, stateFile, publicUrl: "http://127.0.0.1:1", runGit: (args) => git(args), log: () => {}, ...extra });
            track(() => service.close());
            return service;
        };
        const service = make({ repos: { app: { remote: "https://example.com/team/app.git" }, box: { upstream: fx.remote, sandbox: true } } });
        const operations = [service.beginGatewayChange, service.commitGatewayChange, service.abortGatewayChange];
        for (const operation of operations) {
            for (const name of ["../app", "__proto__", "", 42]) await assert.rejects(operation(name, { gateway: true }), { code: "BAD_REQUEST" });
            for (const [index, request] of [
                null, [], {}, { gateway: "yes" }, { gateway: true, extra: 1 }, { gateway: true, prTargets: [] }, { gateway: true, prTargets: ["a b"] },
                { get gateway() { throw new Error("accessors must not run"); } },
            ].entries()) await assert.rejects(operation("app", request), { code: "BAD_REQUEST" }, `request ${index}`);
            await assert.rejects(operation("missing", { gateway: true }), { code: "REPO_UNKNOWN" });
            await assert.rejects(operation("box", { gateway: true }), { code: "REPO_SANDBOX" });
            await assert.rejects(operation("added", { gateway: true }), { code: "REPO_SANDBOX" });
        }
        await assert.rejects(make({ stateFile: undefined, repos: { app: { remote: "https://example.com/team/app.git" } } })
            .beginGatewayChange("app", { gateway: true }), { code: "STATE_REQUIRED" });
        await assert.rejects(make({ publicUrl: undefined, repos: { app: { remote: "https://example.com/team/app.git" } } })
            .beginGatewayChange("app", { gateway: true }), { code: "BAD_REQUEST" }, "a gateway repository needs publicUrl");
        await assert.rejects(make({ gateway: true, repos: { app: { remote: "https://example.com/team/app.git" } } })
            .beginGatewayChange("app", { gateway: false }), { code: "GATEWAY_FOR_ALL" });
        const tokensOff = make({ upstreamTokens: false, repos: { app: { remote: "https://example.com/team/app.git", gateway: true } } });
        for (const operation of [tokensOff.beginGatewayChange, tokensOff.commitGatewayChange]) {
            await assert.rejects(operation("app", { gateway: false }),
                { status: 409, code: "UPSTREAM_TOKENS_OFF", message: /^turn repository tokens on first/ }, "off the gateway, its clones would get no token");
        }
        assert.equal((await tokensOff.beginGatewayChange("app", { gateway: true })).pending, false, "staying on the gateway needs no upstream token");

        const untouched = fs.readFileSync(stateFile, "utf8");
        assert.deepEqual(await service.beginGatewayChange("app", { gateway: false }), { repo: "app", from: { gateway: false }, to: { gateway: false }, pending: false });
        assert.deepEqual(await service.commitGatewayChange("app", { gateway: false }), { repo: "app", gateway: false, changed: false });
        await assert.rejects(service.commitGatewayChange("app", { gateway: true }), { code: "CHANGE_NOT_PENDING" });
        assert.deepEqual(await service.abortGatewayChange("app", { gateway: true }), { repo: "app", aborted: false });
        assert.equal(fs.readFileSync(stateFile, "utf8"), untouched, "nothing was written");

        await service.beginGatewayChange("app", { gateway: true, prTargets: ["main"] });
        assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")).gatewayChanges,
            { app: { from: { gateway: false }, to: { gateway: true, prTargets: ["main"] } } });
        for (const operation of [service.commitGatewayChange, service.abortGatewayChange]) {
            await assert.rejects(operation("app", { gateway: true }), { code: "CHANGE_NOT_PENDING" }, "another target");
        }
        assert.deepEqual(await service.abortGatewayChange("app", { gateway: true, prTargets: ["refs/heads/main"] }), { repo: "app", aborted: true });
        assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).gatewayChanges, undefined, "an abort drops the record");
        assert.equal(service.getRepositoryConfig("app").gateway, undefined);
    });

    it("changes the pull request targets of a repo added in gateway mode, and its record keeps them across a restart", async () => {
        const h = addedInGatewayMode();
        let service = h.start();
        const targets = { gateway: true, prTargets: ["release/1"] };
        await service.beginGatewayChange("added", targets);
        assert.deepEqual(await service.commitGatewayChange("added", targets), { repo: "added", ...targets, changed: true });
        assert.deepEqual(h.saved().registeredRepos.added, { ...h.record, prTargets: ["release/1"] }, "in the snapshot that drops the change");
        assert.equal(h.saved().gatewayChanges, undefined);
        await service.close();
        service = h.start();
        assert.deepEqual([service.getRepositoryConfig("added").gateway, service.getRepositoryConfig("added").prTargets], [true, ["release/1"]]);
    });

    it("restores a repo added in gateway mode and moved off it as a real remote with upstream tokens, never a sandbox", async () => {
        const h = addedInGatewayMode();
        let service = h.start();
        await service.beginGatewayChange("added", { gateway: false });
        await service.commitGatewayChange("added", { gateway: false });
        const { prTargets: _prTargets, ...offGateway } = h.record;
        assert.deepEqual(h.saved().registeredRepos.added, { ...offGateway, gateway: false });
        await service.close();
        service = h.start();
        const config = service.getRepositoryConfig("added");
        assert.deepEqual([config.remote, config.upstream, config.sandbox, config.gateway, config.credentialKey],
            [h.record.upstream, h.record.upstream, false, undefined, "shared-key"]);
        const base = await service.listen(0);
        const token = async (body) => (await fetch(new URL("/v1/token", base), {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        })).json();
        assert.deepEqual(await token({ protocol: "https", host: "example.com", path: "team/added.git" }), { username: "x-token", password: "token-for-shared-key" });
        assert.deepEqual(await token({ protocol: "http", host: "127.0.0.1:1", path: "git/added.git" }), {}, "no sandbox remote, and no token at its old gateway remote");
        // Back onto the gateway, as from any other repo.
        await service.beginGatewayChange("added", { gateway: true });
        await service.commitGatewayChange("added", { gateway: true });
        assert.deepEqual(h.saved().registeredRepos.added, { ...offGateway, gateway: true });
    });

    it("settles an interrupted change of a repo added in gateway mode from its record at the next start: rolled back", async () => {
        const h = addedInGatewayMode();
        const change = { from: { gateway: true, prTargets: ["main"] }, to: { gateway: false } };
        fs.writeFileSync(h.stateFile, JSON.stringify({ registeredRepos: { added: h.record }, gatewayChanges: { added: change } }));
        const service = h.start();
        assert.deepEqual(h.events.filter((entry) => entry.event === "repo.gateway_change_settled").map((entry) => [entry.repo, entry.outcome]),
            [["added", "rolled_back"]]);
        assert.deepEqual([service.getRepositoryConfig("added").gateway, service.getRepositoryConfig("added").prTargets], [true, ["main"]]);
        assert.equal(h.saved().gatewayChanges, undefined, "settled on disk before serving");
        assert.deepEqual(h.saved().registeredRepos.added, h.record);
        await service.close();
        fs.writeFileSync(h.stateFile, JSON.stringify({ registeredRepos: { added: h.record }, gatewayChanges: { added: { ...change, from: { gateway: false } } } }));
        assert.throws(() => h.start(), { code: "STATE_INVALID" }, "a record naming neither settings fails startup");
    });

    it("moves a gateway clone back at its first git call after its repo left the gateway, also with no gateway repo left", async () => {
        const fx = await fixture();
        const tokens = await startGitTokenServer({ projectRoot: fx.root });
        track(() => tokens.close());
        const remote = tokens.url("remotes/app.git");
        let minted = 0;
        const svc = await startService({
            root: scratch("ps-gw-left-"),
            stateFile: path.join(scratch("ps-gw-left-state-"), "state.json"),
            repos: { app: { remote, upstream: fx.remote, gateway: true } },
            mintToken: () => { minted += 1; return tokens.mintToken(); },
        });
        const clone = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-left", repo: "app" })).body.path;
        await git(["-C", clone, "switch", "-q", "-c", "agent/left"]);
        const sha = await commitIn(clone, "left.txt");
        await svc.service.beginGatewayChange("app", { gateway: false });
        await svc.service.commitGatewayChange("app", { gateway: false });
        // No lease in between: the session's push itself finds out.
        const refused = await tryGit(["-C", clone, "push", "origin", "HEAD:refs/heads/agent/left"], { env: svc.env });
        assert.equal(refused.ok, false);
        assert.match(refused.stderr, /repo service: "app" left the repo service gateway; this clone now names the repository itself\. Run the command again\./);
        assert.equal(await git(["-C", clone, "remote", "get-url", "origin"]), remote);
        assert.equal(svc.service.state().clones["sessions/tree-left/app"].credentialHash, undefined);
        assert.equal(minted, 0);
        const pushed = await tryGit(["-C", clone, "push", "origin", "HEAD:refs/heads/agent/left"], { env: svc.env });
        assert.equal(pushed.ok, true, pushed.stderr);
        assert.equal(await git(["-C", fx.remote, "rev-parse", "refs/heads/agent/left"]), sha);
        assert.equal(minted, 1, "with an upstream token, as before the gateway");
        // Another credential, or none, gets nothing at the old gateway remote.
        assert.deepEqual((await tokenAsk(svc, "git/app.git", "not-a-credential")).body, {});
    });

    it("tells git to retry while a clone that left the gateway is busy, and removes a clone only after its move", async () => {
        const fx = await fixture();
        const gate = () => {
            let open;
            const promise = new Promise((resolve) => { open = resolve; });
            return { promise, open };
        };
        let holdStatus = null;
        let holdMove = null;
        let statusReached = () => {};
        let moveReached = () => {};
        const svc = await startService({
            root: scratch("ps-gw-race-"),
            stateFile: path.join(scratch("ps-gw-race-state-"), "state.json"),
            repos: { app: { remote: "https://example.com/team/app.git", upstream: fx.remote, gateway: true } },
            runCloneGit: async (args, opts = {}) => {
                if (holdStatus && args.includes("status")) { statusReached(); await holdStatus; }
                if (holdMove && args.includes("remote.origin.url")) { moveReached(); await holdMove; }
                return git(args, { env: opts.env });
            },
        });
        const make = async (tree) => (await svc.call("POST", "/v1/clones", { rootSessionId: tree, repo: "app" })).body.path;
        const removing = (tree) => svc.call("DELETE", "/v1/clones", { rootSessionId: tree, repo: "app" });
        const one = await make("tree-1");
        const two = await make("tree-2");
        await svc.service.beginGatewayChange("app", { gateway: false });
        await svc.service.commitGatewayChange("app", { gateway: false });

        // A removal is under way: the token request moves nothing and tells git to retry.
        const statusGate = gate();
        holdStatus = statusGate.promise;
        const reachedStatus = new Promise((resolve) => { statusReached = resolve; });
        const removingOne = removing("tree-1");
        await reachedStatus;
        const busy = await tokenAsk(svc, "git/app.git", credentialOf(one));
        holdStatus = null;
        statusGate.open();
        assert.deepEqual([busy.status, busy.body.error.code], [409, "CLONE_BUSY"]);
        assert.match(busy.body.error.message, /run the command again shortly/);
        assert.equal((await removingOne).body.deleted, true);

        // A move is under way: a removal waits for it.
        const moveGate = gate();
        holdMove = moveGate.promise;
        const reachedMove = new Promise((resolve) => { moveReached = resolve; });
        const moving = tokenAsk(svc, "git/app.git", credentialOf(two));
        await reachedMove;
        const removingTwo = removing("tree-2");
        let timer;
        const settled = await Promise.race([
            removingTwo.then(() => "removed"),
            new Promise((resolve) => { timer = setTimeout(() => resolve("waiting"), 1500); }),
        ]).finally(() => clearTimeout(timer));
        holdMove = null;
        moveGate.open();
        assert.equal(settled, "waiting", "the removal waits for the move that started first");
        const moved = await moving;
        assert.deepEqual([moved.status, moved.body.error.code], [403, "GATEWAY_LEFT"]);
        assert.match(moved.body.error.message, /Run the command again/);
        assert.equal((await removingTwo).body.deleted, true);
        assert.deepEqual(svc.events.filter((entry) => entry.checkout === "sessions/tree-2/app" && ["clone.migrated", "clone.removed"].includes(entry.event))
            .map((entry) => entry.event), ["clone.migrated", "clone.removed"]);
    });

    it("checks the gateway settings at start", () => {
        const root = scratch("ps-gw-settings-");
        const remote = "https://example.com/team/app.git";
        const make = (extra) => createRepoService({ root, publicUrl: "http://127.0.0.1:1", repos: {}, ...extra });
        for (const [extra, message] of [
            [{ repos: { app: { upstream: remote, sandbox: true, gateway: true } } }, /both a sandbox remote and the push gateway/],
            [{ repos: { app: { remote, gateway: "yes" } } }, /gateway must be true or false/],
            [{ repos: { app: { remote, gateway: true, prTargets: [] } } }, /prTargets/],
            [{ gatewayBranchPrefix: "agent" }, /ending with "\/"/],
            [{ registerCredentialKey: "not a reference" }, /opaque credential reference/],
            [{ registerVolumePercent: 0 }, /1 to 100/],
            [{ publicUrl: undefined, repos: { app: { remote, gateway: true } } }, /needs publicUrl/],
            [{ publicUrl: undefined, gateway: true }, /needs publicUrl/],
        ]) assert.throws(() => make(extra), message, JSON.stringify(extra));
        assert.doesNotThrow(() => make({ gatewayBranchPrefix: "" }), "an empty prefix: any branch but the protected ones");
        const env = {
            REPO_SERVICE_ROOT: root,
            REPO_SERVICE_STATE_FILE: path.join(root, "state.json"),
            REPO_SERVICE_PUBLIC_URL: "http://127.0.0.1:1",
            REPO_SERVICE_REPOS: JSON.stringify({ app: { remote, gateway: true, prTargets: ["main"] } }),
        };
        assert.deepEqual(createRepoServiceFromEnv(env).getRepositoryConfig("app"), {
            remote, upstream: remote, sandbox: false, adopt: { agents: false, skills: false, instructions: false }, gateway: true, prTargets: ["main"],
        });
        assert.throws(() => createRepoServiceFromEnv({ ...env, REPO_SERVICE_GATEWAY: "on", REPO_SERVICE_PUBLIC_URL: "" }), /needs publicUrl/,
            "REPO_SERVICE_GATEWAY=on turns the gateway on");
        assert.throws(() => createRepoServiceFromEnv({ ...env, REPO_SERVICE_GATEWAY: "yes" }), /REPO_SERVICE_GATEWAY must be on or off/);
        assert.throws(() => createRepoServiceFromEnv({ ...env, REPO_SERVICE_UPSTREAM_TOKENS: "0" }), /REPO_SERVICE_UPSTREAM_TOKENS must be on or off/);
        assert.throws(() => createRepoServiceFromEnv({ ...env, REPO_SERVICE_GATEWAY_BRANCH_PREFIX: "agent" }), /ending with "\/"/);
    });

    it("moves a clone made before the cutover to the gateway at its next lease, and back after a rollback, never through a linked .git", async () => {
        const fx = await fixture();
        const tokens = await startGitTokenServer({ projectRoot: fx.root });
        track(() => tokens.close());
        const remote = tokens.url("remotes/app.git");
        const root = scratch("ps-gw-cutover-");
        const stateFile = path.join(scratch("ps-gw-cutover-state-"), "state.json");
        let minted = 0;
        const repos = (gateway) => ({
            app: { remote, upstream: fx.remote, ...(gateway ? { gateway: true } : {}) },
            direct: { remote: "https://example.com/team/direct.git", upstream: fx.remote },
        });
        const mintToken = () => { minted += 1; return tokens.mintToken(); };
        const lease = (svc, tree) => svc.call("POST", "/v1/leases", {
            checkout: `sessions/${tree}/app`, sessionId: `session-${tree}`, rootSessionId: tree, workerNodeId: "w1", turnIndex: 1,
        });
        const recordOf = (tree) => JSON.parse(fs.readFileSync(stateFile, "utf8")).clones[`sessions/${tree}/app`];
        const earlier = await startService({ root, stateFile, repos: repos(false), mintToken });
        const old = (await earlier.call("POST", "/v1/clones", { rootSessionId: "tree-old", repo: "app" })).body.path;
        assert.equal(await git(["-C", old, "remote", "get-url", "origin"]), remote);
        await earlier.service.close();

        const cutover = await startService({
            root, stateFile, repos: repos(true), mintToken, upstreamTokens: false,
            // The deployment's forward adds its own credential to the push, through the environment only.
            forwardPush: (request) => request.run(request.args, {
                ...ISOLATED,
                GIT_CONFIG_COUNT: "1",
                GIT_CONFIG_KEY_0: "http.extraHeader",
                GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-token:${tokens.mintToken()}`).toString("base64")}`,
            }),
        });
        // Work from before the cutover, not pushed yet.
        await git(["-C", old, "switch", "-q", "-c", "agent/old"]);
        const oldSha = await commitIn(old, "old.txt");
        const refused = await tryGit(["-C", old, "push", "origin", "HEAD:refs/heads/agent/old"], { env: cutover.env });
        assert.equal(refused.ok, false);
        assert.match(refused.stderr, /repo service: "app" now pushes through the repo service gateway.*moves to the gateway when a session next attaches to it/);
        const off = await cutover.call("POST", "/v1/token", { protocol: "https", host: "example.com", path: "team/direct.git" });
        assert.deepEqual([off.status, off.body.error.code], [403, "UPSTREAM_TOKENS_OFF"]);

        // The session renamed origin meanwhile: the move writes origin whole.
        await git(["-C", old, "remote", "rename", "origin", "upstream"]);
        assert.equal((await lease(cutover, "tree-old")).body.ok, true);
        assert.equal(await git(["-C", old, "remote", "get-url", "origin"]), `${cutover.base}/git/app.git`, "the next lease moves it to the gateway");
        assert.equal(await git(["-C", old, "config", "remote.origin.fetch"]), "+refs/heads/*:refs/remotes/origin/*");
        assert.equal(recordOf("tree-old").credentialHash, sha256(credentialOf(old)));
        assert.ok(cutover.events.some((entry) => entry.event === "clone.migrated" && entry.checkout === "sessions/tree-old/app" && entry.gateway === true));
        const pushedOld = await tryGit(["-C", old, "push", "origin", "HEAD:refs/heads/agent/old"], { env: cutover.env });
        assert.equal(pushedOld.ok, true, pushedOld.stderr);
        assert.equal(await git(["-C", fx.remote, "rev-parse", "refs/heads/agent/old"]), oldSha, "the work from before the cutover is not stranded");

        const fresh = (await cutover.call("POST", "/v1/clones", { rootSessionId: "tree-new", repo: "app" })).body.path;
        assert.equal(await git(["-C", fresh, "remote", "get-url", "origin"]), `${cutover.base}/git/app.git`);
        await git(["-C", fresh, "switch", "-q", "-c", "agent/new"]);
        const sha = await commitIn(fresh, "new.txt");
        const pushed = await tryGit(["-C", fresh, "push", "origin", "HEAD:refs/heads/agent/new"], { env: cutover.env });
        assert.equal(pushed.ok, true, pushed.stderr);
        assert.equal(await git(["-C", fx.remote, "rev-parse", "refs/heads/agent/new"]), sha);
        assert.equal(minted, 0, "no upstream token left the service");

        // The rollback: the entry's gateway off and upstream tokens on. Each gateway clone moves back at its next lease.
        await cutover.service.close();
        let swapWhileMoving = null;
        const rollback = await startService({
            root, stateFile, repos: repos(false), mintToken,
            runCloneGit: async (args, opts = {}) => {
                const out = await git(args, { env: opts.env });
                if (swapWhileMoving && args[1] === swapWhileMoving && args.includes("remote.origin.url")) {
                    fs.renameSync(path.join(swapWhileMoving, ".git"), path.join(swapWhileMoving, ".git.real"));
                    fs.symlinkSync(path.join(swapWhileMoving, ".git.real"), path.join(swapWhileMoving, ".git"));
                    swapWhileMoving = null;
                }
                return out;
            },
        });
        const failures = (tree) => rollback.events.filter((entry) => entry.event === "clone.migrate_failed" && entry.checkout === `sessions/${tree}/app`);
        const unlink = (clone) => {
            fs.unlinkSync(path.join(clone, ".git"));
            fs.renameSync(path.join(clone, ".git.real"), path.join(clone, ".git"));
        };
        // A session swaps its clone's .git for a link to another clone's: nothing changes through it.
        fs.renameSync(path.join(fresh, ".git"), path.join(fresh, ".git.real"));
        fs.symlinkSync(path.join(old, ".git"), path.join(fresh, ".git"));
        assert.equal((await lease(rollback, "tree-new")).body.ok, true);
        assert.equal(await git(["-C", old, "remote", "get-url", "origin"]), `${cutover.base}/git/app.git`, "the other clone is untouched");
        assert.ok(recordOf("tree-new").credentialHash);
        assert.match(failures("tree-new")[0]?.message ?? "", /not a plain folder/);
        unlink(fresh);
        // Or swaps it while the clone moves: the record stays as it was, for the next lease.
        swapWhileMoving = old;
        assert.equal((await lease(rollback, "tree-old")).body.ok, true);
        assert.ok(recordOf("tree-old").credentialHash);
        assert.match(failures("tree-old")[0]?.message ?? "", /changed while it moved/);
        unlink(old);
        for (const [tree, clone] of [["tree-old", old], ["tree-new", fresh]]) {
            assert.equal((await lease(rollback, tree)).body.ok, true);
            assert.equal(await git(["-C", clone, "remote", "get-url", "origin"]), remote, tree);
            assert.equal(recordOf(tree).credentialHash, undefined, tree);
        }
        const after = await commitIn(fresh, "after.txt");
        const direct = await tryGit(["-C", fresh, "push", "origin", "HEAD:refs/heads/agent/new"], { env: rollback.env });
        assert.equal(direct.ok, true, direct.stderr);
        assert.equal(await git(["-C", fx.remote, "rev-parse", "refs/heads/agent/new"]), after);
        assert.ok(minted > 0, "pushed with an upstream token again");
    });
});

describe("push gateway: a root named by its 8.3 short name (Windows)", () => {
    it("forwards a push and initializes a submodule when the service's root is an 8.3 short name and git reports long ones", async (t) => {
        if (process.platform !== "win32") return t.skip("8.3 short names exist on Windows only");
        const long = fs.realpathSync.native(scratch("ps-gw-short-name-root-"));
        const short = execSync(`for %I in ("${long}") do @echo %~sI`, { encoding: "utf8" }).trim();
        if (short.toLowerCase() === long.toLowerCase()) return t.skip(`the volume of ${long} makes no 8.3 short names`);

        // app has lib as a submodule, named by an Azure DevOps URL the gateway serves.
        const fx = await fixture();
        const ado = scratch("ps-gw-short-name-ado-");
        const lib = await upstreamRepo(fx, ado, "lib");
        const app = await upstreamRepo(fx, ado, "app");
        const libMain = await git(["-C", lib, "rev-parse", "refs/heads/main"]);
        const work = path.join(scratch("ps-gw-short-name-work-"), "app");
        await git(["clone", "-q", app, work]);
        fs.writeFileSync(path.join(work, ".gitmodules"), `[submodule "lib"]\n\tpath = libs/lib\n\turl = ${ADO}lib\n`);
        await git(["-C", work, "add", ".gitmodules"]);
        await git(["-C", work, "update-index", "--add", "--cacheinfo", `160000,${libMain},libs/lib`]);
        await git(["-C", work, "commit", "-q", "-m", "lib as a submodule"]);
        await git(["-C", work, "push", "-q", "origin", "HEAD:refs/heads/main"]);
        const rewrite = adoRewrite(ado);
        fs.mkdirSync(path.join(long, "service"));
        // The service is given the short name, as an 8.3 temp folder gives it; git reports the long one.
        const root = path.join(short, "service");
        const svc = await startService({
            root,
            stateFile: path.join(scratch("ps-gw-short-name-state-"), "state.json"),
            repos: {
                app: { remote: `${ADO}app`, upstream: app, gateway: true },
                lib: { remote: `${ADO}lib`, upstream: lib, gateway: true },
            },
            runGit: (args) => git(args, { env: rewrite }),
            forwardPush: (request) => request.run(request.args, { ...ISOLATED, ...rewrite }),
        });
        const clone = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-short", repo: "app" })).body.path;
        assert.ok(clone.startsWith(root), clone);

        const sha = await commitIn(clone, "short.txt");
        const pushed = await tryGit(["-C", clone, "push", "origin", "HEAD:refs/heads/feature/short"], { env: svc.env });
        assert.equal(pushed.ok, true, pushed.stderr);
        assert.equal(await git(["-C", app, "rev-parse", "refs/heads/feature/short"]), sha);

        const init = await new Promise((resolve) => {
            execFile(process.execPath, [SUBMODULE, "init", "libs/lib"], { cwd: clone, env: gitEnv(svc.env) }, (error, stdout, stderr) => {
                resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr) });
            });
        });
        assert.equal(init.ok, true, init.stderr);
        assert.equal(await git(["-C", path.join(clone, "libs", "lib"), "rev-parse", "HEAD"]), libMain);
    });
});
