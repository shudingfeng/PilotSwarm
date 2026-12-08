/**
 * The push gateway's recovery and reach (examples/repo-workspaces/push-gateway.mjs):
 * forwards whose outcome is unclear or that time out, settled by reading the
 * upstream's ref, and intents a restart left behind (4.4); submodules of a
 * gateway clone through child clone credentials and repo-submodule, with no
 * global git credentials (4.6); first-use mirroring in gateway mode,
 * persisted across a restart (4.6); and a gateway repository made with its
 * refs packed. Local bare repositories and stub hooks only: the fake Azure
 * DevOps URLs are sent to local repositories by git's own url.<base>.insteadOf.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { GATEWAY_PRE_RECEIVE_MESSAGES as MESSAGES } from "../../examples/repo-workspaces/push-gateway.mjs";
import { createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";
import { git, gitEnv, tryGit } from "../helpers/git-fixture.mjs";
import {
    ADO, CREDENTIAL_HELPER, ISOLATED, SUBMODULE, adoRewrite, commitIn, credentialOf, fixture, freePort, runCleanups, scratch, sha256,
    startService, tokenAsk, track, upstreamRepo, waitFor,
} from "../helpers/push-gateway-fixture.mjs";

after(runCleanups);

/** Whether two paths name one folder, each as the file system names it (git reports long names on Windows). */
const samePlace = (a, b) => path.relative(fs.realpathSync.native(a), fs.realpathSync.native(b)) === "";

describe("push gateway: unclear forwards and a restart (4.4)", () => {
    let svc;
    let root;
    let stateFile;
    let upstream;
    let clone;
    let mode = "hang";
    let failReads = false;
    // The forward a deployment injects, misbehaving on purpose.
    const forwardPush = async (request) => {
        if (mode === "hang") return new Promise(() => {});
        if (mode === "argv-credential") {
            return request.run(["-c", "http.extraHeader=Authorization: Bearer leaked-value", ...request.args], ISOLATED);
        }
        if (mode === "url-userinfo") {
            return request.run(["-c", "url.https://user:leaked-value@example.com/.insteadOf=https://nowhere.example/", ...request.args], ISOLATED);
        }
        if (mode === "proxy-userinfo") {
            return request.run(["-c", "http.proxy=http://user:leaked-value@proxy.example/", ...request.args], ISOLATED);
        }
        if (mode === "config-env") {
            return request.run(["--config-env=http.extraHeader=FORWARD_HEADER", ...request.args], { ...ISOLATED, FORWARD_HEADER: "X-Forwarded-By: gateway" });
        }
        await request.run(request.args, ISOLATED);
        if (mode === "landed-then-hang") return new Promise(() => {});
        return { code: 128, stdout: "", stderr: "fatal: the connection was reset" };
    };
    // The service's own git, failing a read of the upstream with a deployment's argument in its command line.
    const runGit = async (args) => {
        if (failReads && args.includes("ls-remote")) {
            throw Object.assign(new Error(`git -c http.extraHeader=Authorization: Bearer leaked-value ${args.join(" ")} failed: fatal: unable to access the upstream`),
                { stderr: "fatal: unable to access the upstream" });
        }
        return git(args);
    };
    const createPullRequest = async () => ({ pullRequestId: 1, url: "https://example.com/pr/1", createdBy: "writer-1" });
    const repos = () => ({ app: { remote: upstream, gateway: true } });
    const push = (...args) => tryGit(["-C", clone, "push", ...args], { env: svc.env });
    before(async () => {
        const fx = await fixture();
        root = scratch("ps-gw-unclear-");
        stateFile = path.join(scratch("ps-gw-unclear-state-"), "state.json");
        upstream = await upstreamRepo(fx, scratch("ps-gw-unclear-up-"), "app.git");
        svc = await startService({ root, stateFile, repos: repos(), forwardPush, runGit, createPullRequest, gatewayForwardTimeoutMs: 3000 });
        clone = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-d", repo: "app" })).body.path;
        await git(["-C", clone, "switch", "-q", "-c", "agent/slow"]);
    });

    it("fails a push whose forward times out without reaching the upstream, and keeps no record", async () => {
        mode = "hang";
        await commitIn(clone, "slow.txt");
        const failed = await push("origin", "HEAD:refs/heads/agent/slow");
        assert.equal(failed.ok, false);
        assert.ok(failed.stderr.includes(`${MESSAGES.notLanded}: the forward timed out`), failed.stderr);
        assert.equal((await tryGit(["-C", upstream, "rev-parse", "--verify", "-q", "refs/heads/agent/slow"])).ok, false);
        assert.deepEqual(svc.service.state().gatewayIntents, []);
        assert.deepEqual(svc.service.state().gatewayForwards, []);
    });

    it("takes a push whose forward landed although its answer was lost or late: the upstream's ref decides", async () => {
        for (const [index, outcome] of ["landed-unclear", "landed-then-hang"].entries()) {
            mode = outcome;
            const sha = await commitIn(clone, `landed-${index}.txt`);
            const pushed = await push("origin", "HEAD:refs/heads/agent/slow");
            assert.equal(pushed.ok, true, `${outcome}: ${pushed.stderr}`);
            assert.ok(pushed.stderr.includes(MESSAGES.forwarded), pushed.stderr);
            assert.equal(await git(["-C", upstream, "rev-parse", "refs/heads/agent/slow"]), sha);
            assert.deepEqual(svc.service.state().gatewayForwards.map((record) => [record.ref, record.sha]), [["refs/heads/agent/slow", sha]]);
            assert.deepEqual(svc.service.state().gatewayIntents, []);
        }
    });

    it("refuses a forward that would carry a credential on git's command line, and says so in the log only", async () => {
        await git(["-C", clone, "switch", "-q", "-c", "agent/argv"]);
        await commitIn(clone, "argv.txt");
        // A header given with -c, and URLs with a password inside settings.
        for (const kind of ["argv-credential", "url-userinfo", "proxy-userinfo"]) {
            mode = kind;
            const failed = await push("origin", "HEAD:refs/heads/agent/argv");
            assert.equal(failed.ok, false, kind);
            assert.ok(failed.stderr.includes(`${MESSAGES.notLanded}: the forward failed`), failed.stderr);
            assert.equal((await tryGit(["-C", upstream, "rev-parse", "--verify", "-q", "refs/heads/agent/argv"])).ok, false, kind);
            assert.match(svc.events.findLast((entry) => entry.event === "gateway.forward_error").message, /extraEnv/);
            assert.ok(!`${failed.stderr}${JSON.stringify(svc.events)}`.includes("leaked-value"), kind);
        }
        await git(["-C", clone, "switch", "-q", "agent/slow"]);
    });

    it("forwards a branch whose name says extraheader, with a header the forward takes from the environment", async () => {
        mode = "config-env";
        await git(["-C", clone, "switch", "-q", "-c", "agent/fix-extraheader"]);
        const sha = await commitIn(clone, "extraheader.txt");
        const pushed = await push("origin", "HEAD:refs/heads/agent/fix-extraheader");
        assert.equal(pushed.ok, true, pushed.stderr);
        assert.equal(await git(["-C", upstream, "rev-parse", "refs/heads/agent/fix-extraheader"]), sha);
        await git(["-C", clone, "switch", "-q", "agent/slow"]);
    });

    it("keeps a password in the repository's URL off every command line, also the read of the upstream", async () => {
        const fx = await fixture();
        const leakyUpstream = await upstreamRepo(fx, scratch("ps-gw-leaky-up-"), "leaky.git");
        const commandLines = [];
        const leaky = await startService({
            root: scratch("ps-gw-leaky-"),
            stateFile: path.join(scratch("ps-gw-leaky-state-"), "state.json"),
            repos: { leaky: { remote: "https://user:leaked-value@example.com/team/leaky.git", upstream: leakyUpstream, gateway: true } },
            runGit: (args) => {
                if (args.some((arg) => String(arg).includes("leaked-value"))) {
                    commandLines.push(args);
                    return Promise.reject(Object.assign(new Error("not run"), { stderr: "not run" }));
                }
                return git(args);
            },
        });
        const leakyClone = (await leaky.call("POST", "/v1/clones", { rootSessionId: "tree-l", repo: "leaky" })).body.path;
        await git(["-C", leakyClone, "switch", "-q", "-c", "agent/leak"]);
        await commitIn(leakyClone, "leak.txt");
        const failed = await tryGit(["-C", leakyClone, "push", "origin", "HEAD:refs/heads/agent/leak"], { env: leaky.env });
        assert.equal(failed.ok, false);
        assert.ok(!failed.stderr.includes("leaked-value"), failed.stderr);
        assert.deepEqual(commandLines, [], "the service's own git never got the URL either");
        assert.match(leaky.events.findLast((entry) => entry.event === "gateway.push_unknown")?.message ?? "", /carries a credential/);
    });

    it("answers a failed read of the upstream without git's command line", async () => {
        failReads = true;
        try {
            const pr = await svc.call("POST", "/v1/pull-requests", { cloneCredential: credentialOf(clone), sourceRef: "agent/slow", title: "Slow" });
            assert.deepEqual([pr.status, pr.body.error.code], [502, "UPSTREAM_UNAVAILABLE"]);
            assert.doesNotMatch(pr.body.error.message, /leaked-value|ls-remote|extraHeader/);
            assert.equal(svc.events.findLast((entry) => entry.event === "gateway.upstream_read_failed").message, "fatal: unable to access the upstream");
        } finally {
            failReads = false;
        }
    });

    it("settles at the next start what a restart cut short: recorded when the upstream has it, dropped when not", async () => {
        await svc.service.close();
        await git(["-C", clone, "switch", "-q", "-c", "agent/crash"]);
        const landed = await commitIn(clone, "landed.txt");
        // The forward reached the upstream; the service went down before it could record it.
        await git(["-C", clone, "push", "-q", upstream, "HEAD:refs/heads/agent/crash"]);
        const lost = await commitIn(clone, "lost.txt");
        const intent = (opId, ref, sha) => ({
            opId, cloneId: "sessions/tree-d/app", rootSessionId: "tree-d", repo: "app", ref, old: "0".repeat(40), new: sha, startedAt: 1,
        });
        const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        saved.gatewayIntents = { landed: intent("landed", "refs/heads/agent/crash", landed), lost: intent("lost", "refs/heads/agent/lost", lost) };
        fs.writeFileSync(stateFile, JSON.stringify(saved));

        const restarted = await startService({ root, stateFile, repos: repos(), forwardPush });
        const state = restarted.service.state();
        assert.deepEqual(state.gatewayIntents, []);
        const record = state.gatewayForwards.find((entry) => entry.ref === "refs/heads/agent/crash");
        assert.deepEqual({ ...record, forwardedAt: undefined }, {
            cloneId: "sessions/tree-d/app", rootSessionId: "tree-d", repo: "app", ref: "refs/heads/agent/crash", sha: landed,
            identity: null, forwardedAt: undefined,
        });
        assert.equal(state.gatewayForwards.some((entry) => entry.ref === "refs/heads/agent/lost"), false);
        assert.equal(await git(["-C", path.join(root, "repos", "app.git"), "rev-parse", "refs/heads/agent/crash"]), landed, "fetched into the mirror");
        assert.deepEqual(restarted.events.filter((entry) => entry.event === "gateway.intent_reconciled").map((entry) => [entry.ref, entry.outcome]).sort(),
            [["refs/heads/agent/crash", "landed"], ["refs/heads/agent/lost", "not_landed"]]);
        assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).gatewayIntents, undefined, "settled on disk too");
    });
});

describe("push gateway: submodules through child clone credentials (4.6)", () => {
    let svc;
    let ado;
    let parent;
    let libMain;
    const pullRequests = [];
    const runSubmodule = (cwd, args) => new Promise((resolve) => {
        execFile(process.execPath, [SUBMODULE, ...args], { cwd, env: gitEnv(svc.env) }, (error, stdout, stderr) => {
            resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr) });
        });
    });
    before(async () => {
        const fx = await fixture();
        ado = scratch("ps-gw-ado-");
        const lib = await upstreamRepo(fx, ado, "lib");
        libMain = await git(["-C", lib, "rev-parse", "refs/heads/main"]);
        const app = await upstreamRepo(fx, ado, "app");
        // The parent names its submodules with one of the Azure DevOps URL forms, and with a relative URL; a plain
        // `git submodule update` leaves the last one out (update = none).
        const work = path.join(scratch("ps-gw-ado-work-"), "app");
        await git(["clone", "-q", app, work]);
        fs.writeFileSync(path.join(work, ".gitmodules"), [
            `[submodule "lib"]\n\tpath = libs/lib\n\turl = https://contoso@dev.azure.com/contoso/project/_git/lib\n`,
            `[submodule "rel"]\n\tpath = libs/rel\n\turl = ../lib\n`,
            `[submodule "none"]\n\tpath = libs/none\n\turl = ../lib\n\tupdate = none\n`,
        ].join(""));
        await git(["-C", work, "add", ".gitmodules"]);
        for (const at of ["libs/lib", "libs/rel", "libs/none"]) await git(["-C", work, "update-index", "--add", "--cacheinfo", `160000,${libMain},${at}`]);
        await git(["-C", work, "commit", "-q", "-m", "lib as a submodule"]);
        await git(["-C", work, "push", "-q", "origin", "HEAD:refs/heads/main"]);
        const rewrite = adoRewrite(ado);
        svc = await startService({
            root: scratch("ps-gw-sub-"),
            stateFile: path.join(scratch("ps-gw-sub-state-"), "state.json"),
            repos: {
                app: { remote: `${ADO}app`, upstream: app, gateway: true },
                lib: { remote: `${ADO}lib`, upstream: lib, gateway: true },
            },
            runGit: (args) => git(args, { env: rewrite }),
            forwardPush: (request) => request.run(request.args, { ...ISOLATED, ...rewrite }),
            createPullRequest: async (request) => {
                pullRequests.push(request);
                return { pullRequestId: 9, url: "https://example.com/pr/9", createdBy: "writer-2" };
            },
        });
        parent = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-s", repo: "app" })).body.path;
    });

    it("repo-submodule init clones a submodule through the gateway with a child credential, and configures the submodule", async () => {
        const result = await runSubmodule(parent, ["init", "libs/lib"]);
        assert.equal(result.ok, true, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout.trim().split("\n").at(-1)), { path: "libs/lib", repo: "lib", cloneId: "sessions/tree-s/app/libs/lib" });
        const sub = path.join(parent, "libs", "lib");
        assert.equal(await git(["-C", sub, "rev-parse", "HEAD"]), libMain);
        assert.ok(fs.existsSync(path.join(sub, "README.md")));
        const subGitDir = await git(["-C", sub, "rev-parse", "--absolute-git-dir"]);
        const childSecret = fs.readFileSync(path.join(subGitDir, "repo-service", "credential"), "utf8");
        assert.notEqual(childSecret, credentialOf(parent));
        assert.deepEqual(svc.service.state().childClones, {
            "sessions/tree-s/app/libs/lib": {
                rootSessionId: "tree-s", repo: "lib", parent: "sessions/tree-s/app", path: "libs/lib",
                credentialHash: sha256(childSecret), createdAt: svc.service.state().childClones["sessions/tree-s/app/libs/lib"].createdAt,
            },
        });
        const config = async (key) => (await tryGit(["-C", sub, "config", "--local", "--get-all", key])).stdout;
        assert.equal(await config("credential.helper"), `\n${CREDENTIAL_HELPER}\n`, "an empty helper first, then the parent's");
        assert.equal(await config("credential.useHttpPath"), "true\n");
        assert.equal(await config("protocol.file.allow"), "never\n");
        assert.equal(await config("submodule.recurse"), "false\n");
        assert.deepEqual((await config(`url.${svc.base}/git/by-url/dev.azure.com/contoso/.insteadOf`)).trim().split("\n"), [
            "https://dev.azure.com/contoso/", "https://contoso@dev.azure.com/contoso/",
            "https://contoso.visualstudio.com/DefaultCollection/", "https://contoso.visualstudio.com/",
        ]);
        assert.deepEqual(fs.readdirSync(path.join(parent, ".git", "repo-service")), ["credential"], "the clone-time credential file is gone");
        assert.equal(await git(["-C", sub, "remote", "get-url", "origin"]), `${svc.base}/git/lib.git`);
        assert.equal(await git(["-C", parent, "config", "submodule.lib.url"]), `${svc.base}/git/lib.git`);
    });

    it("clones a submodule named by a relative URL from its own gateway remote, not next to the parent's", async () => {
        const result = await runSubmodule(parent, ["init", "libs/rel"]);
        assert.equal(result.ok, true, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout.trim().split("\n").at(-1)), { path: "libs/rel", repo: "lib", cloneId: "sessions/tree-s/app/libs/rel" });
        const rel = path.join(parent, "libs", "rel");
        assert.equal(await git(["-C", rel, "rev-parse", "HEAD"]), libMain);
        assert.equal(await git(["-C", rel, "remote", "get-url", "origin"]), `${svc.base}/git/lib.git`);
    });

    it("checks out a submodule whose update mode is none, which a plain git submodule update leaves out", async () => {
        const clone = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-u", repo: "app" })).body.path;
        const parentSecret = credentialOf(clone);
        const result = await runSubmodule(clone, ["init", "libs/none"]);
        assert.equal(result.ok, true, result.stderr);
        const sub = path.join(clone, "libs", "none");
        assert.ok(samePlace(await git(["-C", sub, "rev-parse", "--show-toplevel"]), sub), "a work tree of its own");
        assert.equal(await git(["-C", sub, "rev-parse", "HEAD"]), libMain);
        assert.equal(await git(["-C", sub, "remote", "get-url", "origin"]), `${svc.base}/git/lib.git`);
        const childSecret = fs.readFileSync(path.join(await git(["-C", sub, "rev-parse", "--absolute-git-dir"]), "repo-service", "credential"), "utf8");
        assert.equal(sha256(childSecret), svc.service.state().childClones["sessions/tree-u/app/libs/none"].credentialHash);
        assert.equal(credentialOf(clone), parentSecret, "the parent keeps its own credential");
        assert.equal((await svc.call("DELETE", "/v1/clones", { rootSessionId: "tree-u", repo: "app" })).body.deleted, true);
    });

    it("writes nothing and keeps the parent clone as it was when git checks nothing out, as for an unmerged path", async () => {
        const clone = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-m", repo: "app" })).body.path;
        // Two branches point libs/lib at different commits; their merge leaves it unmerged, which `git submodule
        // update` skips while it exits 0.
        for (const [branch, sha] of [["ours", "1".repeat(40)], ["theirs", "2".repeat(40)]]) {
            await git(["-C", clone, "switch", "-q", "-c", branch, "main"]);
            await git(["-C", clone, "update-index", "--cacheinfo", `160000,${sha},libs/lib`]);
            await git(["-C", clone, "commit", "-q", "-m", `libs/lib on ${branch}`]);
        }
        await git(["-C", clone, "switch", "-q", "ours"]);
        assert.equal((await tryGit(["-C", clone, "merge", "-q", "theirs"])).ok, false, "the merge stops at libs/lib");
        // Everything but the submodule's own registration, which the helper writes first.
        const settings = async () => (await git(["-C", clone, "config", "--local", "--list"])).split("\n")
            .filter((line) => !line.startsWith("submodule.lib."));
        const before = { credential: credentialOf(clone), settings: await settings() };

        const result = await runSubmodule(clone, ["init", "libs/lib"]);
        assert.deepEqual({ credential: credentialOf(clone), settings: await settings() }, before, "the parent's credential and settings");
        assert.deepEqual(fs.readdirSync(path.join(clone, ".git", "repo-service")), ["credential"], "no child credential is left behind");
        assert.equal((await tokenAsk(svc, "git/app.git", credentialOf(clone))).status, 200, "the parent's credential still works");
        assert.equal(result.ok, false);
        assert.match(result.stderr, /git did not check out libs\/lib/);
        assert.equal((await svc.call("DELETE", "/v1/clones", { rootSessionId: "tree-m", repo: "app" })).body.deleted, true);
    });

    it("the submodule later fetches and pushes with its own configuration only, and opens a pull request to its default branch", async () => {
        const sub = path.join(parent, "libs", "lib");
        const fetched = await tryGit(["-C", sub, "fetch", "origin"], { env: svc.env });
        assert.equal(fetched.ok, true, fetched.stderr);
        // The rewrites send any of the repository's own URL forms to the gateway's by-url route.
        const listed = await tryGit(["-C", sub, "ls-remote", "https://contoso@dev.azure.com/contoso/project/_git/lib", "refs/heads/main"], { env: svc.env });
        assert.equal(listed.ok, true, listed.stderr);
        assert.equal(listed.stdout.split(/\s+/)[0], libMain);
        await git(["-C", sub, "switch", "-q", "-c", "agent/sub"]);
        const change = await commitIn(sub, "sub.txt");
        const pushed = await tryGit(["-C", sub, "push", "origin", "HEAD:refs/heads/agent/sub"], { env: svc.env });
        assert.equal(pushed.ok, true, pushed.stderr);
        assert.equal(await git(["-C", path.join(ado, "lib"), "rev-parse", "refs/heads/agent/sub"]), change);
        const subGitDir = await git(["-C", sub, "rev-parse", "--absolute-git-dir"]);
        const childSecret = fs.readFileSync(path.join(subGitDir, "repo-service", "credential"), "utf8");
        const pr = await svc.call("POST", "/v1/pull-requests", { cloneCredential: childSecret, sourceRef: "agent/sub", title: "Change lib" });
        assert.equal(pr.status, 200, JSON.stringify(pr.body));
        assert.deepEqual([pullRequests[0].repo, pullRequests[0].url, pullRequests[0].targetRef, pullRequests[0].cloneId],
            ["lib", `${ADO}lib`, "refs/heads/main", "sessions/tree-s/app/libs/lib"]);
    });

    it("refuses other credentials and paths, binds the child credential to its repo, and drops it with its parent clone", async () => {
        const ask = (body) => svc.call("POST", "/v1/clones/submodules", body);
        const parentSecret = credentialOf(parent);
        const subGitDir = await git(["-C", path.join(parent, "libs", "lib"), "rev-parse", "--absolute-git-dir"]);
        const childSecret = fs.readFileSync(path.join(subGitDir, "repo-service", "credential"), "utf8");
        assert.equal((await ask({ cloneCredential: "not-a-credential", path: "libs/lib" })).status, 403);
        for (const bad of ["../x", "/libs/lib", "libs/../lib", "libs\\lib", ".git/x", "libs//lib", ""]) {
            assert.equal((await ask({ cloneCredential: parentSecret, path: bad })).status, 400, bad);
        }
        const unknown = await ask({ cloneCredential: parentSecret, path: "libs/other" });
        assert.deepEqual([unknown.status, unknown.body.error.code], [404, "SUBMODULE_UNKNOWN"]);
        assert.equal((await tokenAsk(svc, "git/app.git", childSecret)).status, 403, "a child credential opens its own repo only");
        const byUrl = "git/by-url/dev.azure.com/contoso/project/_git/lib";
        assert.equal((await tokenAsk(svc, byUrl, childSecret)).status, 200);
        assert.equal((await svc.call("DELETE", "/v1/clones", { rootSessionId: "tree-s", repo: "app" })).body.deleted, true);
        assert.deepEqual(svc.service.state().childClones, {});
        assert.equal((await tokenAsk(svc, byUrl, childSecret)).status, 403, "gone with its parent");
    });

    it("moves submodules back with their parent clone when their repo leaves the gateway, and drops their records", async () => {
        const fresh = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-f", repo: "app" })).body.path;
        const victim = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-v", repo: "app" })).body.path;
        for (const sub of ["libs/lib", "libs/rel"]) {
            const result = await runSubmodule(fresh, ["init", sub]);
            assert.equal(result.ok, true, result.stderr);
        }
        // The session then names one submodule so that its git directory would be another tree's clone.
        fs.writeFileSync(path.join(fresh, ".gitmodules"), [
            `[submodule "lib"]\n\tpath = libs/lib\n\turl = https://contoso@dev.azure.com/contoso/project/_git/lib\n`,
            `[submodule "../../../../tree-v/app/.git"]\n\tpath = libs/rel\n\turl = ../lib\n`,
        ].join(""));
        await git(["-C", fresh, "add", ".gitmodules"]);
        await git(["-C", fresh, "commit", "-q", "-m", "rename a submodule"]);
        const sub = path.join(fresh, "libs", "lib");
        const childSecret = fs.readFileSync(path.join(await git(["-C", sub, "rev-parse", "--absolute-git-dir"]), "repo-service", "credential"), "utf8");
        await svc.service.beginGatewayChange("lib", { gateway: false });
        await svc.service.commitGatewayChange("lib", { gateway: false });

        // A submodule's own git finds out first: its token request moves every child of lib in the clone.
        const asked = await tokenAsk(svc, "git/lib.git", childSecret);
        assert.deepEqual([asked.status, asked.body.error.code], [403, "GATEWAY_LEFT"]);
        assert.match(asked.body.error.message, /Run the command again/);
        assert.equal(await git(["-C", sub, "remote", "get-url", "origin"]), `${ADO}lib`);
        assert.equal(await git(["-C", fresh, "config", "submodule.lib.url"]), `${ADO}lib`);
        assert.equal((await tryGit(["-C", sub, "config", "--get-regexp", "^url\\..*\\.insteadof$"])).stdout, "", "no rewrite to the gateway is left");
        assert.deepEqual(svc.service.state().childClones, {}, "their records, and so their credentials, are gone");
        assert.ok(svc.service.state().clones["sessions/tree-f/app"].credentialHash, "the parent, still a gateway clone, keeps its own");
        assert.equal(await git(["-C", victim, "remote", "get-url", "origin"]), `${svc.base}/git/app.git`, "nothing was written through the odd name");
        assert.equal(await git(["-C", path.join(fresh, "libs", "rel"), "remote", "get-url", "origin"]), `${svc.base}/git/lib.git`,
            "a submodule whose git directory the service cannot find keeps its configuration");
        // The submodule now fetches from the repository itself (here a local copy, by the test's own rewrite).
        const local = { ...adoRewrite(ado), GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_1: "protocol.file.allow", GIT_CONFIG_VALUE_1: "always" };
        const fetched = await tryGit(["-C", sub, "fetch", "origin"], { env: { ...svc.env, ...local } });
        assert.equal(fetched.ok, true, fetched.stderr);
    });
});

describe("push gateway: a submodule's own submodule (4.6)", () => {
    let svc;
    const runSubmodule = (cwd, args) => new Promise((resolve) => {
        execFile(process.execPath, [SUBMODULE, ...args], { cwd, env: gitEnv(svc.env) }, (error, stdout, stderr) => {
            resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr) });
        });
    });
    /** Commits a .gitmodules naming each [name, path, url, commit] to the main branch of `upstream`; returns the commit. */
    const withSubmodules = async (upstream, submodules) => {
        const work = path.join(scratch("ps-gw-nest-work-"), "work");
        await git(["clone", "-q", upstream, work]);
        fs.writeFileSync(path.join(work, ".gitmodules"), submodules.map(([name, at, url]) => `[submodule "${name}"]\n\tpath = ${at}\n\turl = ${url}\n`).join(""));
        await git(["-C", work, "add", ".gitmodules"]);
        for (const [, at, , commit] of submodules) await git(["-C", work, "update-index", "--add", "--cacheinfo", `160000,${commit},${at}`]);
        await git(["-C", work, "commit", "-q", "-m", "submodules"]);
        await git(["-C", work, "push", "-q", "origin", "HEAD:refs/heads/main"]);
        return git(["-C", work, "rev-parse", "HEAD"]);
    };
    before(async () => {
        const fx = await fixture();
        const ado = scratch("ps-gw-nest-ado-");
        const util = await upstreamRepo(fx, ado, "util");
        const lib = await upstreamRepo(fx, ado, "lib");
        const app = await upstreamRepo(fx, ado, "app");
        // app has lib as a submodule, and lib has util.
        const libMain = await withSubmodules(lib, [["util", "deps/util", `${ADO}util`, await git(["-C", util, "rev-parse", "refs/heads/main"])]]);
        await withSubmodules(app, [["lib", "libs/lib", `${ADO}lib`, libMain]]);
        const rewrite = adoRewrite(ado);
        svc = await startService({
            root: scratch("ps-gw-nest-"),
            stateFile: path.join(scratch("ps-gw-nest-state-"), "state.json"),
            repos: Object.fromEntries(["app", "lib", "util"].map((name) => [name, { remote: `${ADO}${name}`, upstream: path.join(ado, name), gateway: true }])),
            runGit: (args) => git(args, { env: rewrite }),
        });
    });

    it("moves a submodule's own submodule back when its repo leaves the gateway, and leaves the submodule between", async () => {
        const top = (await svc.call("POST", "/v1/clones", { rootSessionId: "tree-n", repo: "app" })).body.path;
        const lib = path.join(top, "libs", "lib");
        const util = path.join(lib, "deps", "util");
        const first = await runSubmodule(top, ["init", "libs/lib"]);
        assert.equal(first.ok, true, first.stderr);
        // Registered with lib's own credential.
        const nested = await runSubmodule(lib, ["init", "deps/util"]);
        assert.equal(nested.ok, true, nested.stderr);
        assert.deepEqual(Object.keys(svc.service.state().childClones).sort(),
            ["sessions/tree-n/app/libs/lib", "sessions/tree-n/app/libs/lib/deps/util"]);
        const utilSecret = fs.readFileSync(path.join(await git(["-C", util, "rev-parse", "--absolute-git-dir"]), "repo-service", "credential"), "utf8");
        await svc.service.beginGatewayChange("util", { gateway: false });
        await svc.service.commitGatewayChange("util", { gateway: false });

        const asked = await tokenAsk(svc, "git/util.git", utilSecret);
        assert.deepEqual([asked.status, asked.body.error.code], [403, "GATEWAY_LEFT"]);
        assert.match(asked.body.error.message, /Run the command again/);
        assert.equal(await git(["-C", util, "remote", "get-url", "origin"]), `${ADO}util`);
        assert.equal(await git(["-C", lib, "config", "submodule.util.url"]), `${ADO}util`, "the submodule between names the repository");
        assert.equal((await tryGit(["-C", util, "config", "--get-regexp", "^url\\..*\\.insteadof$"])).stdout, "", "no rewrite to the gateway is left");
        assert.deepEqual(Object.keys(svc.service.state().childClones), ["sessions/tree-n/app/libs/lib"], "lib, still a gateway repo, keeps its record");
        assert.equal(await git(["-C", lib, "remote", "get-url", "origin"]), `${svc.base}/git/lib.git`);
    });
});

describe("push gateway: first-use mirroring in gateway mode (4.6)", () => {
    let svc;
    let root;
    let stateFile;
    let used = 10;
    let gate = null;
    const events = [];
    const rewrite = {};
    const runGit = async (args) => {
        if (gate && args.includes("fetch") && args.some((arg) => String(arg).endsWith("newrepo.git"))) await gate;
        return git(args, { env: rewrite });
    };
    const options = (extra = {}) => ({
        root,
        stateFile,
        repos: {},
        registerPrefixes: "https://dev.azure.com/contoso/project/",
        registerCredentialKey: "shared-key",
        registerMax: 1,
        statfs: () => ({ blocks: 100, bfree: 100 - used, bavail: 100 - used }),
        runGit,
        log: (entry) => events.push(entry),
        ...extra,
    });
    const advertise = async (name, project = "project") => {
        const response = await fetch(`${svc.base}/git/by-url/dev.azure.com/contoso/${project}/_git/${name}/info/refs?service=git-upload-pack`);
        return { status: response.status, body: await response.text() };
    };
    before(async () => {
        const fx = await fixture();
        const ado = scratch("ps-gw-first-ado-");
        await upstreamRepo(fx, ado, "newrepo");
        await upstreamRepo(fx, ado, "second");
        Object.assign(rewrite, adoRewrite(ado));
        root = scratch("ps-gw-first-");
        stateFile = path.join(scratch("ps-gw-first-state-"), "state.json");
        svc = await startService(options({ gateway: true }));
    });

    it("refuses an add near a full volume, reports \"being mirrored\" while the first mirror runs, then serves a gateway repo", async () => {
        used = 90;
        assert.match((await advertise("newrepo")).body, /ERR the repo volume is 90% full; repos are not added from 80%/);
        assert.equal(fs.existsSync(path.join(root, "repos", "newrepo.git")), false);
        used = 10;
        let release;
        gate = new Promise((resolve) => { release = resolve; });
        const preparing = await advertise("newrepo");
        assert.equal(preparing.status, 200);
        assert.match(preparing.body, /ERR being mirrored; retry shortly/);
        assert.deepEqual(svc.service.getAddedRepositories(), [], "a repo being mirrored is not served yet");
        const listed = await tryGit(["ls-remote", `${svc.base}/git/by-url/dev.azure.com/contoso/project/_git/newrepo`], { env: svc.env });
        assert.equal(listed.ok, false);
        assert.match(listed.stderr, /remote error: being mirrored; retry shortly/);
        gate = null;
        release();
        await waitFor(() => events.some((entry) => entry.event === "repo.added" && entry.repo === "newrepo"));
        assert.deepEqual((await svc.call("GET", "/v1/repos")).body.repos.map((repo) => [repo.repo, repo.gateway, repo.added, repo.sandbox]),
            [["newrepo", true, true, false]]);
        assert.deepEqual(svc.service.getAddedRepositories(), ["newrepo"]);
        assert.deepEqual(svc.service.getRepositoryConfig("newrepo"), {
            remote: `${ADO}newrepo`, upstream: `${ADO}newrepo`, sandbox: false, credentialKey: "shared-key",
            adopt: { agents: false, skills: false, instructions: false }, gateway: true,
        });
        assert.equal((await advertise("newrepo")).status, 401, "served now: a push token is needed");
    });

    it("refuses URLs outside the prefixes and adds past the limit", async () => {
        const outside = await advertise("x", "other");
        assert.equal(outside.status, 404);
        assert.match((await advertise("second")).body, /ERR 1 repos have been added already/);
        assert.equal(fs.existsSync(path.join(root, "repos", "second.git")), false);
    });

    it("keeps a gateway-mode add across a restart, also with the gateway and adding switched off", async () => {
        await svc.service.close();
        svc = await startService(options({ registerPrefixes: undefined }));
        assert.equal(svc.service.getRepositoryConfig("newrepo").gateway, true);
        assert.deepEqual(svc.service.getAddedRepositories(), ["newrepo"], "a restored add is still one added at run time");
        const saved = JSON.parse(fs.readFileSync(stateFile, "utf8")).registeredRepos.newrepo;
        assert.deepEqual({ ...saved, registeredAt: 0 }, {
            upstream: `${ADO}newrepo`, registeredAt: 0, gateway: true, credentialKey: "shared-key",
        });
        const made = await svc.call("POST", "/v1/clones", { rootSessionId: "tree-f", repo: "newrepo" });
        assert.equal(made.status, 200, JSON.stringify(made.body));
        assert.equal(await git(["-C", made.body.path, "remote", "get-url", "origin"]), `${svc.base}/git/newrepo.git`);
        assert.ok(fs.existsSync(path.join(made.body.path, ".git", "repo-service", "credential")));
    });

    it("keeps a committed credential rebind of a repo added at run time across a restart", async () => {
        assert.deepEqual(await svc.service.beginCredentialRebind("newrepo", { credentialKey: "other-key", expectedCredentialKey: "shared-key" }),
            { repo: "newrepo", from: "shared-key", to: "other-key", pending: true });
        assert.deepEqual(await svc.service.commitCredentialRebind("newrepo", { credentialKey: "other-key" }),
            { repo: "newrepo", credentialKey: "other-key", changed: true });
        assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).registeredRepos.newrepo.credentialKey, "other-key");
        await svc.service.close();
        svc = await startService(options({ registerPrefixes: undefined }));
        assert.equal(svc.service.getRepositoryConfig("newrepo").credentialKey, "other-key");
    });
});

describe("push gateway: setting a gateway repository up", () => {
    it("makes a missing gateway repository with its refs packed: every branch and tag the mirror has, none a file of its own", async () => {
        const fx = await fixture();
        const upstream = await upstreamRepo(fx, scratch("ps-gw-packed-up-"), "app.git");
        const main = await git(["-C", upstream, "rev-parse", "refs/heads/main"]);
        for (const ref of ["refs/heads/feature/a", "refs/heads/team/x/topic", "refs/tags/v1"]) await git(["-C", upstream, "update-ref", ref, main]);
        const root = scratch("ps-gw-packed-");
        await startService({ root, stateFile: path.join(scratch("ps-gw-packed-state-"), "state.json"), repos: { app: { remote: upstream, gateway: true } } });
        const gateways = path.join(root, "gateways");
        const gateway = path.join(gateways, "app.git");
        const mirror = path.join(root, "repos", "app.git");
        const refs = (repo) => git(["-C", repo, "for-each-ref", "--format=%(refname) %(objectname)"]);
        assert.equal(await refs(gateway), await refs(mirror));
        const loose = [];
        const walk = (dir) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                if (entry.isDirectory()) walk(path.join(dir, entry.name));
                else loose.push(entry.name);
            }
        };
        walk(path.join(gateway, "refs"));
        assert.deepEqual(loose, [], "no ref is a file of its own");
        assert.match(fs.readFileSync(path.join(gateway, "packed-refs"), "utf8"), /^[0-9a-f]+ refs\/heads\/team\/x\/topic$/m);
        assert.equal(await git(["-C", gateway, "symbolic-ref", "HEAD"]), await git(["-C", mirror, "symbolic-ref", "HEAD"]));
        // As one made before: no remote, the mirror as a relative alternate, the settings and the hook.
        assert.equal((await tryGit(["-C", gateway, "config", "--get-regexp", "^remote\\."])).stdout, "", "no remote");
        const objects = path.join(gateway, "objects");
        assert.equal(fs.readFileSync(path.join(objects, "info", "alternates"), "utf8"), `${path.relative(objects, path.join(mirror, "objects"))}\n`);
        assert.deepEqual([await git(["-C", gateway, "config", "http.receivepack"]), await git(["-C", gateway, "config", "receive.denyDeletes"])],
            ["true", "true"]);
        assert.equal(path.resolve(await git(["-C", gateway, "config", "core.hooksPath"])), path.join(gateway, "hooks"));
        assert.ok(fs.existsSync(path.join(gateway, "hooks", "pre-receive")));
        assert.deepEqual(fs.readdirSync(gateways), ["app.git"], "nothing is left beside it");
    });

    it("takes requests while a slow gateway repository is set up at start; each use of that repo waits for it, then works", { timeout: 120_000 }, async () => {
        const fx = await fixture();
        const upstream = await upstreamRepo(fx, scratch("ps-gw-slow-up-"), "app.git");
        const root = scratch("ps-gw-slow-");
        const stateFile = path.join(scratch("ps-gw-slow-state-"), "state.json");
        const repos = { app: { remote: upstream, gateway: true } };
        const forwardPush = (request) => request.run(request.args, ISOLATED);
        // A first run makes the gateway repository, and a clone with its credential.
        const first = await startService({ root, stateFile, repos, forwardPush });
        const clone = (await first.call("POST", "/v1/clones", { rootSessionId: "tree-slow", repo: "app" })).body.path;
        await first.service.close();
        // A push reached the upstream while the service was down: its intent is left.
        await git(["-C", clone, "switch", "-q", "-c", "agent/landed"]);
        const landed = await commitIn(clone, "landed.txt");
        await git(["-C", clone, "push", "-q", upstream, "HEAD:refs/heads/agent/landed"]);
        const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        saved.gatewayIntents = { left: {
            opId: "left", cloneId: "sessions/tree-slow/app", rootSessionId: "tree-slow", repo: "app", ref: "refs/heads/agent/landed",
            old: "0".repeat(40), new: landed, startedAt: 1,
        } };
        fs.writeFileSync(stateFile, JSON.stringify(saved));

        // The restart: the gateway repository's sync from the mirror, minutes for a large repository, is held.
        const gateway = path.join(root, "gateways", "app.git");
        let open;
        const held = new Promise((resolve) => { open = resolve; });
        let syncs = 0;
        let syncing = 0;
        let most = 0;
        const runGit = async (args) => {
            if (args[0] !== "-C" || path.resolve(args[1]) !== gateway || !args.includes("fetch")) return git(args);
            syncs += 1;
            syncing += 1;
            most = Math.max(most, syncing);
            try {
                await held;
                return await git(args);
            } finally {
                syncing -= 1;
            }
        };
        const port = await freePort();
        const base = `http://127.0.0.1:${port}`;
        const events = [];
        const service = createRepoService({
            root, rootName: "a", stateFile, repos, publicUrl: base, credentialHelper: CREDENTIAL_HELPER, runGit, forwardPush,
            log: (entry) => events.push(entry),
        });
        const listening = (async () => {
            await service.prepare();
            await service.listen(port);
            return "listening";
        })();
        track(async () => {
            open();
            await listening.catch(() => undefined);
            await service.close();
        });
        const call = async (method, pathname, body) => {
            const response = await fetch(new URL(pathname, base), {
                method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
            });
            return { status: response.status, body: await response.json().catch(() => null) };
        };
        const within = (promise, ms) => {
            let timer;
            return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve("waiting"), ms); })])
                .finally(() => clearTimeout(timer));
        };
        await waitFor(() => syncs === 1);
        assert.equal(await within(listening, 5_000), "listening", "the start does not wait for the gateway repository");
        assert.equal((await call("GET", "/v1/repos")).status, 200, "other requests are answered meanwhile");
        // A push token, a fetch through the gateway (its token, then git's smart HTTP), a new clone and a refresh wait for it.
        const asking = call("POST", "/v1/token", { protocol: "http", host: new URL(base).host, path: "git/app.git", cloneCredential: credentialOf(clone) });
        const fetching = tryGit(["-C", clone, "fetch", "-q", `${base}/git/app.git`], { env: { REPO_SERVICE_URL: base } });
        const making = call("POST", "/v1/clones", { rootSessionId: "tree-new", repo: "app" });
        const refreshing = service.refresh();
        const ended = Promise.race([asking.then(() => "token"), fetching.then(() => "fetched"), making.then(() => "made"), refreshing.then(() => "refreshed")]);
        assert.equal(await within(ended, 1_500), "waiting", "none of them ends while the set-up runs");
        assert.equal(service.state().gatewayIntents.length, 1, "the intents a restart left wait for the gateway repositories too");

        open();
        const token = await asking;
        assert.deepEqual([token.status, token.body.username, typeof token.body.password], [200, "x-clone", "string"]);
        const fetched = await fetching;
        assert.equal(fetched.ok, true, fetched.stderr);
        const made = await making;
        assert.equal(made.status, 200, JSON.stringify(made.body));
        assert.equal(await git(["-C", made.body.path, "remote", "get-url", "origin"]), `${base}/git/app.git`);
        await refreshing;
        await service.prepared();
        assert.deepEqual([syncs, most], [2, 1], "the refresh synced the gateway repository after its set-up, never at once");
        assert.deepEqual(service.state().gatewayIntents, []);
        assert.deepEqual(service.state().gatewayForwards.map((record) => [record.ref, record.sha]), [["refs/heads/agent/landed", landed]]);
        assert.ok(events.some((entry) => entry.event === "gateway.intent_reconciled" && entry.outcome === "landed"));
        assert.ok(events.some((entry) => entry.event === "gateway.ready" && entry.repo === "app" && entry.made === false));
    });
});
