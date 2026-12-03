/**
 * Moving a served repository to another credential reference without a
 * restart (repo-service.mjs beginCredentialRebind, commitCredentialRebind and
 * abortCredentialRebind), its refusals, and settling a rebind that a restart
 * cut short.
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
        return { stateFile, events, start, mirror, readState, writeState, token };
    }

    it("moves an adopted repository: begin records, commit writes the trusted definition and goes live", async (t) => {
        const h = await setup(t);
        await h.mirror();
        const service = h.start();
        await service.adoptPreparedRepository("app", definition());
        const begun = await service.beginCredentialRebind("app", { credentialKey: "shared", expectedCredentialKey: "credential-one" });
        assert.deepEqual(begun, { repo: "app", from: "credential-one", to: "shared", pending: true });
        assert.deepEqual(h.readState().credentialRebinds, { app: { from: "credential-one", to: "shared" } });
        assert.equal(h.readState().trustedRepositories.app.definition.credentialKey, "credential-one");
        assert.equal(await h.token(service), "token-for-credential-one", "nothing is live before the commit");
        const recorded = fs.readFileSync(h.stateFile, "utf8");
        assert.deepEqual(await service.beginCredentialRebind("app", { credentialKey: "shared" }), begun, "an exact retry joins");
        assert.equal(fs.readFileSync(h.stateFile, "utf8"), recorded);

        assert.deepEqual(await service.commitCredentialRebind("app", { credentialKey: "shared" }),
            { repo: "app", credentialKey: "shared", changed: true });
        assert.equal(service.getRepositoryConfig("app").credentialKey, "shared");
        assert.equal(await h.token(service), "token-for-shared");
        const saved = h.readState();
        assert.equal(saved.trustedRepositories.app.definition.credentialKey, "shared");
        assert.equal(saved.credentialRebinds, undefined, "the commit removes the record in the same snapshot");
        const committed = fs.readFileSync(h.stateFile, "utf8");
        assert.deepEqual(await service.commitCredentialRebind("app", { credentialKey: "shared" }),
            { repo: "app", credentialKey: "shared", changed: false });
        assert.deepEqual(await service.beginCredentialRebind("app", { credentialKey: "shared" }),
            { repo: "app", from: "shared", to: "shared", pending: false });
        assert.equal(fs.readFileSync(h.stateFile, "utf8"), committed, "retries write nothing");
        assert.deepEqual(h.events.filter((entry) => entry.repo === "app" && entry.event.startsWith("repo.credential_")).map((entry) => entry.event),
            ["repo.credential_rebind_begun", "repo.credential_rebound"]);
        assert.equal(h.start().getRepositoryConfig("app").credentialKey, "shared", "a restart keeps the trusted reference");
        assert.equal(h.start({ repos: { app: definition("shared") } }).getRepositoryConfig("app").credentialKey, "shared");
        assert.throws(() => h.start({ repos: { app: definition("credential-one") } }), { code: "REPO_EXISTS" },
            "a configuration naming the old reference cannot overwrite the trusted one");
    });

    it("moves a configured repository; its startup configuration stays the caller's to update", async (t) => {
        const h = await setup(t);
        const service = h.start({ repos: { app: definition() } });
        await service.beginCredentialRebind("app", { credentialKey: "shared" });
        await service.commitCredentialRebind("app", { credentialKey: "shared" });
        assert.equal(await h.token(service), "token-for-shared");
        const saved = h.readState();
        assert.deepEqual(saved.trustedRepositories, {}, "a configured repository gains no trusted record");
        assert.equal(saved.credentialRebinds, undefined);
        assert.equal(h.start({ repos: { app: definition("shared") } }).getRepositoryConfig("app").credentialKey, "shared");
        assert.equal(h.start({ repos: { app: definition() } }).getRepositoryConfig("app").credentialKey, "credential-one",
            "without an updated configuration the next start uses the old reference");
    });

    it("aborts, and refuses invalid, stale, mismatched and overlapping rebinds without changing anything", async (t) => {
        const h = await setup(t);
        await h.mirror();
        const service = h.start({ publicUrl: "http://example.test", repos: {
            plain: { remote: "https://example.test/team/plain.git" }, box: { upstream: fixture.remote, sandbox: true },
            odd: { remote: "https://example.test/team/odd.git", credentialKey: "vault/app-token" },
        } });
        await service.adoptPreparedRepository("app", definition());
        const operations = [service.beginCredentialRebind, service.commitCredentialRebind, service.abortCredentialRebind];
        for (const operation of operations) {
            for (const name of ["../app", "__proto__", "CON", "", 42]) {
                await assert.rejects(operation(name, { credentialKey: "shared" }), { code: "BAD_REQUEST" });
            }
            for (const request of [
                null, [], undefined, {}, Object.create({ credentialKey: "shared" }),
                { credentialKey: "shared", extra: true }, { credentialKey: "" }, { credentialKey: "has space" }, { credentialKey: 7 },
                { get credentialKey() { throw new Error("accessors must not run"); } },
            ]) await assert.rejects(operation("app", request), { code: "BAD_REQUEST" });
            await assert.rejects(operation("missing", { credentialKey: "shared" }), { code: "REPO_UNKNOWN" });
            // "odd" is configured with a reference the state file can't record, so a restart could never settle it.
            for (const name of ["plain", "box", "odd"]) {
                await assert.rejects(operation(name, { credentialKey: "shared" }), { code: "REPO_NO_CREDENTIAL" });
            }
        }
        assert.equal(h.readState().credentialRebinds, undefined);
        for (const expectedCredentialKey of ["", 7, "has space"]) {
            await assert.rejects(service.beginCredentialRebind("app", { credentialKey: "shared", expectedCredentialKey }), { code: "BAD_REQUEST" });
        }
        await assert.rejects(service.commitCredentialRebind("app", { credentialKey: "shared", expectedCredentialKey: "credential-one" }),
            { code: "BAD_REQUEST" }, "commit takes only the target");
        await assert.rejects(h.start({ stateFile: undefined, repos: { app: definition() } })
            .beginCredentialRebind("app", { credentialKey: "shared" }), { code: "STATE_REQUIRED" });
        await assert.rejects(service.beginCredentialRebind("app", { credentialKey: "shared", expectedCredentialKey: "other" }),
            { code: "REPO_CHANGED" });
        await assert.rejects(service.commitCredentialRebind("app", { credentialKey: "shared" }), { code: "REBIND_NOT_PENDING" });
        assert.deepEqual(await service.abortCredentialRebind("app", { credentialKey: "shared" }), { repo: "app", aborted: false });
        const untouched = fs.readFileSync(h.stateFile, "utf8");

        await service.beginCredentialRebind("app", { credentialKey: "shared" });
        await assert.rejects(service.beginCredentialRebind("app", { credentialKey: "other" }), { code: "REPO_BUSY" });
        await assert.rejects(service.beginCredentialRebind("app", { credentialKey: "shared", expectedCredentialKey: "other" }), { code: "REPO_BUSY" });
        await assert.rejects(service.commitCredentialRebind("app", { credentialKey: "other" }), { code: "REBIND_NOT_PENDING" });
        await assert.rejects(service.abortCredentialRebind("app", { credentialKey: "other" }), { code: "REBIND_NOT_PENDING" });
        await assert.rejects(service.adoptPreparedRepository("app", definition()), { code: "REPO_EXISTS" },
            "an adoption can't overlap a pending rebind");
        assert.deepEqual(await service.abortCredentialRebind("app", { credentialKey: "shared" }), { repo: "app", aborted: true });
        assert.equal(fs.readFileSync(h.stateFile, "utf8"), untouched, "an abort restores the snapshot");
        assert.equal(service.getRepositoryConfig("app").credentialKey, "credential-one");
        assert.equal(await h.token(service), "token-for-credential-one");
        assert.ok(h.events.some((entry) => entry.event === "repo.credential_rebind_aborted" && entry.repo === "app"));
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
