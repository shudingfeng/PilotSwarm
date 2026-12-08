import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRepoService } from "../../examples/repo-workspaces/repo-service.mjs";
import { createGitFixture, git } from "./git-fixture.mjs";

/**
 * Shared setup for the push gateway tests (repo-workspaces-gateway*.test.mjs):
 * a repo service on a free port with the per-clone credential helper, local
 * bare upstreams, and the git settings that send fake Azure DevOps URLs to
 * local bare repositories. No network.
 */

export const HELPER = fileURLToPath(new URL("../../examples/repo-workspaces/credential-helper.mjs", import.meta.url));
export const SUBMODULE = fileURLToPath(new URL("../../examples/repo-workspaces/repo-submodule.mjs", import.meta.url));
export const CREDENTIAL_HELPER = `!'${process.execPath}' '${HELPER}'`;
/** A forward's git reads neither this machine's global nor its system git configuration. */
export const ISOLATED = Object.freeze({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
/** The fake Azure DevOps project the tests' URLs name. */
export const ADO = "https://dev.azure.com/contoso/project/_git/";
/** An upstream's pre-receive hook: it refuses refs/heads/agent/blocked* with a message of its own. */
export const UPSTREAM_HOOK = `#!/bin/sh
status=0
while read old new ref; do
    case "$ref" in
        refs/heads/agent/blocked*) echo "upstream-policy: $ref is not allowed" >&2; status=1 ;;
    esac
done
exit $status
`;

const cleanups = [];
/** Runs `fn` when the file's tests are done. */
export const track = (fn) => { cleanups.push(fn); };
export async function runCleanups() {
    for (const fn of cleanups.splice(0).reverse()) await fn();
}

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export async function freePort() {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));
    return port;
}

/** A fresh folder, removed after the tests. */
export function scratch(prefix) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    track(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return dir;
}

export async function fixture() {
    const fx = await createGitFixture();
    track(() => fx.cleanup());
    return fx;
}

/** A bare upstream in `dir`: a copy of the fixture's remote, with UPSTREAM_HOOK. */
export async function upstreamRepo(fx, dir, name) {
    const target = path.join(dir, name);
    await git(["clone", "-q", "--bare", fx.remote, target]);
    fs.writeFileSync(path.join(target, "hooks", "pre-receive"), UPSTREAM_HOOK, { mode: 0o755 });
    return target;
}

/** git settings (as environment) that send ADO URLs to the bare repos in `dir`, named without ".git". */
export const adoRewrite = (dir) => ({
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(dir).href}/.insteadOf`,
    GIT_CONFIG_VALUE_0: ADO,
});

/**
 * A prepared, listening repo service; `env` is what a session's git needs to reach it. It also waits for
 * what prepare() leaves running in the background (gateway repositories, then the intents a restart left).
 */
export async function startService(options) {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const events = [];
    const service = createRepoService({
        rootName: "a",
        publicUrl: base,
        credentialHelper: CREDENTIAL_HELPER,
        runGit: (args) => git(args),
        log: (entry) => events.push(entry),
        ...options,
    });
    await service.prepare();
    await service.listen(port);
    track(() => service.close());
    await service.prepared();
    const call = async (method, pathname, body) => {
        const response = await fetch(new URL(pathname, base), {
            method,
            headers: { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await response.text();
        let parsed = text;
        try { parsed = JSON.parse(text); } catch { /* git's own answers are not JSON */ }
        return { status: response.status, body: parsed };
    };
    return { service, base, call, events, env: { REPO_SERVICE_URL: base } };
}

/** The credential the service wrote into a gateway clone. */
export const credentialOf = (clone) => fs.readFileSync(path.join(clone, ".git", "repo-service", "credential"), "utf8");

/** POST /v1/token as the credential helper asks it, for a path on the service. */
export const tokenAsk = (svc, pathName, cloneCredential) => svc.call("POST", "/v1/token", {
    protocol: "http",
    host: new URL(svc.base).host,
    path: pathName,
    ...(cloneCredential !== undefined ? { cloneCredential } : {}),
});

/** Commits a new file in a clone and returns the commit. */
export async function commitIn(clone, file, content = `${file}\n`) {
    fs.mkdirSync(path.dirname(path.join(clone, file)), { recursive: true });
    fs.writeFileSync(path.join(clone, file), content);
    await git(["-C", clone, "add", file]);
    await git(["-C", clone, "commit", "-q", "-m", `add ${file}`]);
    return git(["-C", clone, "rev-parse", "HEAD"]);
}

export async function waitFor(check, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
        if (Date.now() > deadline) throw new Error("timed out waiting");
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}
