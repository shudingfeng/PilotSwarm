/**
 * Moving a served repository to another credential reference without a
 * restart (repo-service.mjs rebindRepositoryCredential), its refusals, and
 * settling a rebind that a restart cut short.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";
import { createGitFixture, git } from "../helpers/git-fixture.mjs";

describe("moving a repository to another credential reference", () => {
    let fixture;
    before(async () => { fixture = await createGitFixture(); });
    after(async () => { await fixture?.cleanup(); });

    const definition = (credentialKey = "credential-one", name = "app") => ({
        remote: `https://example.test/team/${name}.git`,
        sandbox: false,
        credentialKey,
    });
    const gate = () => {
        let resolve;
        const promise = new Promise((done) => { resolve = done; });
        return { promise, resolve };
    };
    async function setup(t) {
        const dir = fs.mkdtempSync(path.join(process.cwd(), ".repo-rebind-"));
        const root = path.join(dir, "root");
        const stateFile = path.join(dir, "state.json");
        const services = [];
        const events = [];
        const start = (extra = {}) => {
            const service = createRepoService({
                root, stateFile, runGit: git, log: (entry) => events.push(entry),
                mintToken: ({ config }) => `token-for-${config.credentialKey}`, ...extra,
            });
            services.push(service);
            return service;
        };
        t.after(async () => {
            for (const service of services) await service.close();
            fs.rmSync(dir, { recursive: true, force: true });
        });
        const mirror = async (config = definition()) => {
            const target = path.join(root, "repos", "app.git");
            const preparer = createRepoService({ root, repos: { app: { remote: fixture.remote } }, runGit: (args) => git(args), log: () => {} });
            try { await preparer.prepare(); } finally { await preparer.close(); }
            await git(["-C", target, "remote", "set-url", "origin", config.upstream ?? config.remote]);
            return target;
        };
        const readState = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
        const writeState = (state) => fs.writeFileSync(stateFile, JSON.stringify(state));
        const bases = new WeakMap();
        const token = async (service) => {
            if (!bases.has(service)) bases.set(service, await service.listen(0));
            const response = await fetch(new URL("/v1/token", bases.get(service)), {
                method: "POST", headers: { "content-type": "application/json" },
                body: JSON.stringify({ protocol: "https", host: "example.test", path: "team/app.git" }),
            });
            return (await response.json()).password;
        };
        return { dir, stateFile, events, start, mirror, readState, writeState, token };
    }

    it("moves an adopted repository: verify, record, configuration, then live tokens and trusted state", async (t) => {
        const h = await setup(t);
        await h.mirror();
        const service = h.start();
        await service.adoptPreparedRepository("app", definition());
        assert.equal(await h.token(service), "token-for-credential-one");
        const steps = [];
        const result = await service.rebindRepositoryCredential("app", {
            credentialKey: "shared",
            expectedCredentialKey: "credential-one",
            verify: async ({ repo, definition: next }) => {
                steps.push(["verify", repo, next.credentialKey, h.readState().credentialRebinds]);
                return true;
            },
            persistConfiguration: async ({ repo, definition: next, previous }) => {
                steps.push(["configuration", repo, next.credentialKey, previous.credentialKey, h.readState().credentialRebinds]);
                assert.equal(service.getRepositoryConfig("app").credentialKey, "credential-one", "not live before it is written");
            },
        });
        assert.deepEqual(result, { repo: "app", credentialKey: "shared", changed: true });
        assert.deepEqual(steps, [
            ["verify", "app", "shared", undefined],
            ["configuration", "app", "shared", "credential-one", { app: { from: "credential-one", to: "shared" } }],
        ]);
        assert.equal(service.getRepositoryConfig("app").credentialKey, "shared");
        assert.equal(await h.token(service), "token-for-shared");
        const saved = h.readState();
        assert.equal(saved.trustedRepositories.app.definition.credentialKey, "shared");
        assert.equal(saved.credentialRebinds, undefined);
        const text = fs.readFileSync(h.stateFile, "utf8");
        assert.deepEqual(await service.rebindRepositoryCredential("app", { credentialKey: "shared" }),
            { repo: "app", credentialKey: "shared", changed: false });
        assert.equal(fs.readFileSync(h.stateFile, "utf8"), text, "the same reference again writes nothing");
        assert.ok(h.events.some((entry) => entry.event === "repo.credential_rebound" && entry.repo === "app"));
        assert.equal(h.start().getRepositoryConfig("app").credentialKey, "shared", "a restart keeps the trusted reference");
        assert.equal(h.start({ repos: { app: definition("shared") } }).getRepositoryConfig("app").credentialKey, "shared");
        assert.throws(() => h.start({ repos: { app: definition("credential-one") } }), { code: "REPO_EXISTS" },
            "a configuration naming the old reference cannot overwrite the trusted one");
    });

    it("moves a configured repository; its startup configuration stays the caller's to update", async (t) => {
        const h = await setup(t);
        const service = h.start({ repos: { app: definition() } });
        const configured = [];
        await service.rebindRepositoryCredential("app", {
            credentialKey: "shared",
            persistConfiguration: ({ definition: next }) => { configured.push(next); },
        });
        assert.deepEqual(configured, [{ ...definition("shared"), upstream: definition().remote, adopt: { agents: false, skills: false, instructions: false } }]);
        assert.equal(await h.token(service), "token-for-shared");
        const saved = h.readState();
        assert.deepEqual(saved.trustedRepositories, {});
        assert.equal(saved.credentialRebinds, undefined);
        assert.equal(h.start({ repos: { app: definition("shared") } }).getRepositoryConfig("app").credentialKey, "shared");
        assert.equal(h.start({ repos: { app: definition() } }).getRepositoryConfig("app").credentialKey, "credential-one",
            "without an updated configuration the next start uses the old reference");
    });

    it("refuses invalid, stale, busy and unverified rebinds without changing anything", async (t) => {
        const h = await setup(t);
        const service = h.start({ publicUrl: "http://example.test", repos: {
            app: definition(), plain: { remote: "https://example.test/team/plain.git" }, box: { upstream: fixture.remote, sandbox: true },
        } });
        for (const name of ["../app", "__proto__", "CON", "", 42]) {
            await assert.rejects(service.rebindRepositoryCredential(name, { credentialKey: "shared" }), { code: "BAD_REQUEST" });
        }
        for (const request of [
            null, [], undefined, Object.create({ credentialKey: "shared" }),
            { credentialKey: "shared", extra: true },
            { credentialKey: "" }, { credentialKey: "has space" }, { credentialKey: 7 }, {},
            { credentialKey: "shared", expectedCredentialKey: "" },
            { credentialKey: "shared", verify: true },
            { credentialKey: "shared", persistConfiguration: "later" },
            { get credentialKey() { throw new Error("accessors must not run"); } },
        ]) await assert.rejects(service.rebindRepositoryCredential("app", request), { code: "BAD_REQUEST" });
        await assert.rejects(service.rebindRepositoryCredential("missing", { credentialKey: "shared" }), { code: "REPO_UNKNOWN" });
        for (const name of ["plain", "box"]) {
            await assert.rejects(service.rebindRepositoryCredential(name, { credentialKey: "shared" }), { code: "REPO_NO_CREDENTIAL" });
        }
        await assert.rejects(h.start({ stateFile: undefined, repos: { app: definition() } })
            .rebindRepositoryCredential("app", { credentialKey: "shared" }), { code: "STATE_REQUIRED" });
        await assert.rejects(service.rebindRepositoryCredential("app", { credentialKey: "shared", expectedCredentialKey: "other" }),
            { code: "REPO_CHANGED" });
        for (const answer of [false, "true", undefined]) {
            await assert.rejects(service.rebindRepositoryCredential("app", { credentialKey: "shared", verify: () => answer }),
                { code: "REBIND_UNVERIFIED" });
        }
        await assert.rejects(service.rebindRepositoryCredential("app", {
            credentialKey: "shared", verify: () => { throw new Error("verification failed"); },
        }), /verification failed/);
        assert.equal(fs.existsSync(h.stateFile), false, "nothing is recorded before verification passes");
        await assert.rejects(service.rebindRepositoryCredential("app", {
            credentialKey: "shared", persistConfiguration: () => { throw new Error("configuration refused"); },
        }), /configuration refused/);
        assert.equal(h.readState().credentialRebinds, undefined, "a failed configuration update removes the record");
        assert.equal(service.getRepositoryConfig("app").credentialKey, "credential-one");

        const entered = gate();
        const release = gate();
        t.after(() => release.resolve());
        const first = service.rebindRepositoryCredential("app", {
            credentialKey: "shared", verify: async () => { entered.resolve(); await release.promise; return true; },
        });
        await entered.promise;
        await assert.rejects(service.rebindRepositoryCredential("app", { credentialKey: "other" }), { code: "REPO_BUSY" });
        await assert.rejects(service.adoptPreparedRepository("app", definition()), { code: "REPO_EXISTS" });
        release.resolve();
        assert.equal((await first).credentialKey, "shared");
    });

    it("a restart settles a recorded rebind from the startup configuration, once, before serving", async (t) => {
        const h = await setup(t);
        await h.mirror();
        await h.start().adoptPreparedRepository("app", definition());
        const adopted = h.readState();
        const recorded = (records) => h.writeState({ ...adopted, credentialRebinds: records });
        const settled = () => h.events.filter((entry) => entry.event === "repo.credential_rebind_settled").map((entry) => [entry.repo, entry.outcome]);

        recorded({ app: { from: "credential-one", to: "shared" } });
        assert.equal(h.start({ repos: { app: definition("shared") } }).getRepositoryConfig("app").credentialKey, "shared");
        assert.equal(h.readState().trustedRepositories.app.definition.credentialKey, "shared", "the trusted definition completes");
        assert.equal(h.readState().credentialRebinds, undefined);
        assert.equal(h.start({ repos: { app: definition("shared") } }).getRepositoryConfig("app").credentialKey, "shared");
        assert.deepEqual(settled(), [["app", "completed"]], "a settled record is not settled again");

        recorded({ app: { from: "credential-one", to: "shared" } });
        assert.equal(h.start({ repos: { app: definition() } }).getRepositoryConfig("app").credentialKey, "credential-one");
        assert.equal(h.readState().trustedRepositories.app.definition.credentialKey, "credential-one");
        recorded({ app: { from: "credential-one", to: "shared" } });
        assert.equal(h.start().getRepositoryConfig("app").credentialKey, "credential-one", "without configuration the trusted reference stays");
        recorded({ gone: { from: "credential-one", to: "shared" } });
        h.start();
        assert.equal(h.readState().credentialRebinds, undefined);
        assert.deepEqual(settled().slice(1), [["app", "rolled_back"], ["app", "rolled_back"], ["gone", "dropped"]]);

        h.writeState({ credentialRebinds: { app: { from: "credential-one", to: "shared" } } });
        assert.equal(h.start({ repos: { app: definition("shared") } }).getRepositoryConfig("app").credentialKey, "shared");
        assert.deepEqual(h.readState().trustedRepositories, {}, "a configured repository gains no trusted record");

        for (const records of [
            { app: { from: "credential-one", to: "credential-one" } },
            { app: { from: "", to: "shared" } },
            { app: { from: "credential-one", to: "shared", at: 1 } },
            { app: "credential-one" },
            ["app"],
        ]) {
            recorded(records);
            const before = fs.readFileSync(h.stateFile, "utf8");
            assert.throws(() => h.start({ repos: { app: definition() } }), { code: "STATE_INVALID" });
            assert.equal(fs.readFileSync(h.stateFile, "utf8"), before);
        }
        recorded({ app: { from: "credential-one", to: "shared" } });
        assert.throws(() => h.start({ repos: { app: definition("third") } }), { code: "STATE_INVALID" },
            "a configuration naming neither reference fails startup");
    });
});
