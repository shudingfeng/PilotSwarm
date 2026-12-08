/**
 * The push gateway's pieces for the repo service (repo-service.mjs), on
 * the repo pod. Opt-in: a repo pushes through the gateway only when its
 * definition says `gateway: true`, or when the service runs with the
 * gateway on for every repo with a real remote.
 *
 * A gateway repo's session clones push to the service, never to the
 * repository itself. Each gateway repo has a bare repository of its own:
 *
 *   <gateways>/<repo>.git    bare, the mirror as its alternate; refs follow the mirror
 *
 * served over git smart HTTP. Its pre-receive hook (gateway-pre-receive.mjs)
 * hands each push to the service, which checks it and forwards it to the
 * repository with the deployment's credentials, then answers the hook. The
 * hook process can read the pushed objects while they are in quarantine,
 * so the forward needs no second upload.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serveGitHttp } from "./sandbox-remote.mjs";

/** The messages a session sees (prefixed "remote:") when the gateway refuses or forwards a push. */
export const GATEWAY_PRE_RECEIVE_MESSAGES = Object.freeze({
    notThroughService: "push-gateway: this push did not come through the repo service",
    multipleRefs: "push-gateway: push one branch at a time; the upstream may not take several refs at once",
    deletion: "push-gateway: deleting a branch is not allowed",
    notBranch: "push-gateway: only a branch with a plain name can be pushed (refs/heads/<name>)",
    protectedBranch: "push-gateway: pushes to a protected branch are not allowed",
    defaultBranch: "push-gateway: pushes to the repo's default branch are not allowed",
    defaultBranchUnknown: "push-gateway: the repo's default branch cannot be read now, so no push is taken; try again shortly",
    outsidePrefix: "push-gateway: only branches under the gateway prefix can be pushed",
    upstreamRejected: "push-gateway: the upstream refused the push",
    branchMoved: "push-gateway: the branch has commits this push does not have; `git fetch origin` brings them now: merge or rebase onto them, then push again",
    notLanded: "push-gateway: the push did not reach the upstream",
    unknown: "push-gateway: the push's outcome at the upstream is not known; it is checked again later",
    notRecorded: "push-gateway: the upstream took the push, but the service could not record it",
    forwarded: "push-gateway: forwarded to the upstream",
});

/**
 * What a session is told when it cannot push to `branch` itself (the gateway
 * protects it, or the upstream refused the push): ask the person, then go
 * through a pull request. With a branch prefix, the new branch needs it too.
 */
export function branchFallback(branch, prefix = "") {
    return [
        `push-gateway: ${branch} takes no direct push from this session. Ask the person first; if they agree:`,
        `push-gateway:   1. create a new branch from ${branch}${prefix ? ` (its name starting with ${prefix})` : ""},`,
        "push-gateway:   2. commit there, and push that branch,",
        `push-gateway:   3. open a pull request from it into ${branch},`,
        `push-gateway:   4. merge it into ${branch} by asking for auto-complete; ${branch}'s policies still decide.`,
    ];
}

/** Branches sessions may push through the gateway when the deployment names no prefix: any, but the protected ones. */
export const DEFAULT_GATEWAY_BRANCH_PREFIX = "";
/** The longest a forward may take before the gateway reads the upstream ref to settle it. */
export const DEFAULT_FORWARD_TIMEOUT_MS = 10 * 60 * 1000;
/** Where a clone keeps its credential, relative to its git directory. */
export const CLONE_CREDENTIAL_PATH = "repo-service/credential";
/** The hook program receive-pack runs, through a sh wrapper. */
export const GATEWAY_HOOK_FILE = fileURLToPath(new URL("./gateway-pre-receive.mjs", import.meta.url));

const SMART_SERVICES = new Set(["git-upload-pack", "git-receive-pack"]);
const BRANCH_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._+=@-]*$/;

function branchSegmentsOk(name) {
    return name.length > 0 && name.length <= 240 && name.split("/").every((segment) => BRANCH_SEGMENT.test(segment)
        && !segment.endsWith(".") && !segment.endsWith(".lock") && !segment.includes(".."));
}

/** A branch name from "name" or "refs/heads/name"; null when it is not a plain branch name. */
export function branchName(value) {
    if (typeof value !== "string") return null;
    const name = value.startsWith("refs/heads/") ? value.slice("refs/heads/".length) : value;
    return branchSegmentsOk(name) ? name : null;
}

/**
 * The gateway's branch prefix: "" (any branch but the protected ones), or
 * branch segments ending with "/", such as "agent/", as a deployment's limit.
 */
export function parseGatewayBranchPrefix(value = DEFAULT_GATEWAY_BRANCH_PREFIX) {
    const prefix = String(value ?? "").trim();
    if (prefix === "") return "";
    if (!prefix.endsWith("/") || !branchSegmentsOk(prefix.slice(0, -1))) {
        throw new Error(`gateway branch prefix "${value}" must be empty (any branch) or branch name segments ending with "/", for example "agent/"`);
    }
    return prefix;
}

/** A repository's pull request target allow-list: 1 to 32 branch names. Without one, any branch the repository has. */
export function parsePrTargets(value) {
    if (!Array.isArray(value) || value.length === 0 || value.length > 32) {
        throw new Error("prTargets must list 1 to 32 branch names");
    }
    const names = value.map((entry) => {
        const name = branchName(entry);
        if (!name) throw new Error(`prTargets: "${entry}" is not a branch name`);
        return name;
    });
    return [...new Set(names)];
}

const DECODED_SEGMENT_BAD = /[\u0000-\u001f\u007f/\\]/;

/**
 * A repository URL as the gateway names it, or null. Credential-free
 * https, without ".git" or a trailing "/". The Azure DevOps forms
 *
 *   https://dev.azure.com/<org>/<project>/_git/<repo>
 *   https://<user>@dev.azure.com/<org>/<project>/_git/<repo>
 *   https://<org>.visualstudio.com/[DefaultCollection/]<project>/_git/<repo>
 *
 * all become the first. `key` compares (Azure DevOps names ignore case);
 * `path` is the part after /git/by-url/.
 */
export function canonicalRepoUrl(value) {
    let url;
    try { url = new URL(String(value ?? "").trim()); } catch { return null; }
    if (url.protocol !== "https:" || url.password || url.search || url.hash) return null;
    let segments;
    try { segments = url.pathname.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment)); } catch { return null; }
    if (segments.length === 0 || segments.some((segment) => segment === "." || segment === ".." || DECODED_SEGMENT_BAD.test(segment))) return null;
    let host = url.host.toLowerCase();
    const organization = /^([a-z0-9][a-z0-9-]*)\.visualstudio\.com$/.exec(host);
    if (organization) {
        segments.unshift(organization[1]);
        host = "dev.azure.com";
    }
    const azureDevOps = host === "dev.azure.com";
    if (azureDevOps) {
        if (segments[1]?.toLowerCase() === "defaultcollection") segments.splice(1, 1);
        if (segments.length !== 4 || segments[2].toLowerCase() !== "_git") return null;
        segments[2] = "_git";
    }
    const last = segments.length - 1;
    segments[last] = segments[last].replace(/\.git$/, "");
    if (!segments[last]) return null;
    const encoded = `${host}/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`;
    return { url: `https://${encoded}`, key: azureDevOps ? `https://${encoded}`.toLowerCase() : `https://${encoded}`, path: encoded };
}

/** The Azure DevOps organization an https URL or URL prefix names; null for any other URL. */
export function azureDevOpsOrganization(value) {
    let url;
    try { url = new URL(String(value ?? "")); } catch { return null; }
    if (url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase();
    const organization = /^([a-z0-9][a-z0-9-]*)\.visualstudio\.com$/.exec(host);
    if (organization) return organization[1];
    if (host !== "dev.azure.com") return null;
    let name;
    try { name = decodeURIComponent(url.pathname.split("/").filter(Boolean)[0] ?? ""); } catch { return null; }
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ? name : null;
}

/**
 * The URL rewrites that send an organization's Azure DevOps URLs, in each
 * form, to the gateway's by-url route (git's url.<base>.insteadOf).
 */
export function azureDevOpsRewrites(publicBase, organizations) {
    return [...new Set(organizations)].sort().map((organization) => ({
        base: `${publicBase}/git/by-url/dev.azure.com/${organization}/`,
        insteadOf: [
            `https://dev.azure.com/${organization}/`,
            `https://${organization}@dev.azure.com/${organization}/`,
            `https://${organization}.visualstudio.com/DefaultCollection/`,
            `https://${organization}.visualstudio.com/`,
        ],
    }));
}

/** The status line `git push --porcelain` printed for `ref`; null when there is none. */
export function porcelainLine(stdout, ref) {
    for (const line of String(stdout ?? "").split(/\r?\n/)) {
        const match = /^(.)\t([^\t]*)\t(.*)$/.exec(line);
        if (match && match[2].slice(match[2].lastIndexOf(":") + 1) === ref) return { flag: match[1], summary: match[3].trim() };
    }
    return null;
}

/**
 * What a forward's `git push --porcelain` result says: "landed" (created,
 * updated or already there), "rejected" (the upstream or the fast-forward
 * rule refused it: nothing changed), or "unclear" (a timeout, a failure,
 * or no status for the ref).
 */
export function forwardOutcome(result, ref) {
    if (!result || result.timedOut) return { kind: "unclear", reason: "the forward timed out" };
    const line = porcelainLine(result.stdout, ref);
    if (line && [" ", "*", "=", "+"].includes(line.flag)) return { kind: "landed" };
    if (line?.flag === "!" && /^\[(?:rejected|remote rejected)\]/.test(line.summary)) return { kind: "rejected", summary: line.summary };
    return { kind: "unclear", reason: line ? line.summary : `git push ended with ${result.code ?? "a signal"} and no status for ${ref}` };
}

/** The upstream's own messages ("remote:" lines) from a forward's stderr, without credentials. */
export function upstreamMessages(stderr) {
    return String(stderr ?? "").split(/\r?\n/)
        .filter((line) => line.startsWith("remote:"))
        .map((line) => line.slice("remote:".length).trim())
        .filter((line) => line && !/authorization|bearer/i.test(line))
        .slice(0, 20);
}

/** Quotes one word for sh. */
function shellQuote(value) {
    return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/** A path as the hook's sh sees it: forward slashes on Windows. */
function shPath(value) {
    return process.platform === "win32" ? value.replace(/\\/g, "/") : value;
}

/**
 * Answers a smart HTTP request with a git error. For a ref advertisement,
 * git prints "remote error: <message>"; for anything else the status line
 * carries it.
 */
export function sendGitError(res, { service, status = 404, message }) {
    if (SMART_SERVICES.has(service)) {
        const pkt = (text) => `${(Buffer.byteLength(text) + 4).toString(16).padStart(4, "0")}${text}`;
        res.writeHead(200, { "Content-Type": `application/x-${service}-advertisement`, "Cache-Control": "no-cache" });
        res.end(`${pkt(`# service=${service}\n`)}0000${pkt(`ERR ${message}\n`)}`);
        return;
    }
    res.writeHead(status, { "Content-Type": "text/plain" });
    res.end(`${message}\n`);
}

/**
 * Splits a smart HTTP path after the repository: "info/refs" (with the
 * service in the query), "git-upload-pack" or "git-receive-pack". Null for
 * anything else, the dumb protocol's files included.
 */
export function smartHttpRequest(rest, query, method) {
    if (rest === "info/refs" && method === "GET" && SMART_SERVICES.has(query.get("service"))) {
        return { rest, service: query.get("service") };
    }
    if (SMART_SERVICES.has(rest) && method === "POST") return { rest, service: rest };
    return null;
}

/**
 * @param {object} options
 * @param {string} options.dir                    where gateway repositories live
 * @param {(args: string[]) => Promise<string>} options.runGit
 * @param {string} [options.httpBackend]
 * @param {string} [options.nodePath]             the node the hook runs on (default: this one)
 */
export function createGatewayRemotes(options) {
    const gatewaysDir = path.resolve(options.dir);
    const gatewayPath = (repo) => path.join(gatewaysDir, `${repo}.git`);
    const hookScript = () => `#!/bin/sh\nexec ${shellQuote(shPath(options.nodePath ?? process.execPath))} ${shellQuote(shPath(GATEWAY_HOOK_FILE))}\n`;

    /**
     * Makes the gateway repository when it is not there (makeFromMirror),
     * then sets its settings and hook (every time, so a change to either
     * does not stay) and brings its refs to the mirror's. Deletions are
     * refused; the fast-forward rule is the upstream's, because the
     * gateway's refs can lag the upstream's and the gateway never forces.
     */
    async function ensure(repo, mirror) {
        const target = gatewayPath(repo);
        const made = !fs.existsSync(target);
        if (made) await makeFromMirror(repo, mirror);
        const objects = path.join(target, "objects");
        fs.mkdirSync(path.join(objects, "info"), { recursive: true });
        fs.writeFileSync(path.join(objects, "info", "alternates"), `${path.relative(objects, path.join(mirror, "objects"))}\n`);
        const hooks = path.join(target, "hooks");
        for (const [key, value] of [
            ["http.receivepack", "true"],
            ["receive.denyDeletes", "true"],
            ["receive.denyNonFastForwards", "false"],
            // A global core.hooksPath must not take the hook away: without it a push would land here only.
            ["core.hooksPath", hooks],
            ["gc.auto", "0"],
        ]) await options.runGit(["-C", target, "config", key, value]);
        const hook = path.join(hooks, "pre-receive");
        fs.mkdirSync(hooks, { recursive: true });
        fs.writeFileSync(hook, hookScript(), { mode: 0o755 });
        fs.chmodSync(hook, 0o755);
        // A repository just made has the mirror's branches and tags already.
        if (made) await followMirrorHead(target, mirror);
        else await syncFromMirror(repo, mirror);
        return target;
    }

    /**
     * A new gateway repository: a bare clone of the mirror that shares its
     * objects, so every branch and tag arrives in one packed-refs file. A
     * fetch into an empty repository would write each ref as a file of its
     * own, which on a network file system takes many minutes for a
     * repository with many branches and tags. The clone is made next to its
     * place, drops its origin (a gateway repository names no remote) and is
     * renamed into place, so no gateway repository is ever there half made.
     */
    async function makeFromMirror(repo, mirror) {
        const target = gatewayPath(repo);
        // A repo's name starts with a letter or a digit, so no gateway repository is named like this.
        const temporary = path.join(gatewaysDir, `.${repo}.git.new`);
        fs.mkdirSync(gatewaysDir, { recursive: true });
        // Left by a start that stopped halfway.
        fs.rmSync(temporary, { recursive: true, force: true });
        try {
            await options.runGit(["clone", "-q", "--bare", "--shared", mirror, temporary]);
            await options.runGit(["-C", temporary, "config", "--remove-section", "remote.origin"]);
            fs.renameSync(temporary, target);
        } catch (error) {
            try { fs.rmSync(temporary, { recursive: true, force: true }); } catch { /* the next try removes it */ }
            throw error;
        }
    }

    /** Points the gateway repository's HEAD where the mirror's points. */
    async function followMirrorHead(target, mirror) {
        const head = await options.runGit(["-C", mirror, "symbolic-ref", "HEAD"]).catch(() => "");
        if (head) await options.runGit(["-C", target, "symbolic-ref", "HEAD", head]);
    }

    /** Every branch and tag as the mirror has them, pruned like the mirror; HEAD follows the mirror's. */
    async function syncFromMirror(repo, mirror) {
        const target = gatewayPath(repo);
        if (!fs.existsSync(target)) return;
        await options.runGit(["-C", target, "fetch", "-q", "--prune", mirror, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"]);
        await followMirrorHead(target, mirror);
    }

    /** One ref as the mirror has it now, ahead of the next full sync: a branch the service just fetched. */
    async function syncRef(repo, mirror, ref) {
        const target = gatewayPath(repo);
        if (!fs.existsSync(target)) throw new Error(`no gateway repository for ${repo}`);
        await options.runGit(["-C", target, "fetch", "-q", mirror, `+${ref}:${ref}`]);
    }

    /** Serves one checked smart HTTP request for a gateway repository. */
    function serve(req, res, { repo, rest, user, env, onClose }) {
        serveGitHttp(req, res, {
            projectRoot: gatewaysDir,
            pathInfo: `/${repo}.git/${rest}`,
            user,
            env,
            httpBackend: options.httpBackend,
            onClose,
        });
    }

    return { gatewaysDir, gatewayPath, ensure, syncFromMirror, syncRef, serve };
}

/** The most a hook may send: one push's ref updates and its quarantine's location. */
export const MAX_HOOK_BODY_BYTES = 256 * 1024;

/**
 * The loopback server gateway hooks call back on: started on first use,
 * on 127.0.0.1 and a free port, so worker pods never reach it. A request
 * names its push's one-time key in the x-repo-service-push header; one
 * without a key `accept` knows is refused before its body is read, and a
 * body over `maxBodyBytes` is refused unread. `handle(body, key)` gets the
 * rest and returns { ok, message }; a failure is passed to `onError` and
 * answered without its text, which reaches the session.
 */
export function createHookServer({ accept, handle, onError = () => {}, maxBodyBytes = MAX_HOOK_BODY_BYTES }) {
    let server = null;
    let started = null;
    const url = () => (started ??= new Promise((resolve, reject) => {
        server = http.createServer(async (req, res) => {
            const reply = (status, body) => {
                res.writeHead(status, { "content-type": "application/json" });
                res.end(JSON.stringify(body));
            };
            if (req.method !== "POST" || req.url !== "/receive") return reply(404, { ok: false, message: "not found" });
            const key = req.headers["x-repo-service-push"];
            if (typeof key !== "string" || !key || !accept(key)) {
                req.resume();
                return reply(403, { ok: false, message: GATEWAY_PRE_RECEIVE_MESSAGES.notThroughService });
            }
            try {
                const text = await new Promise((resolve, reject) => {
                    const chunks = [];
                    let size = 0;
                    req.on("data", (chunk) => {
                        size += chunk.length;
                        if (size <= maxBodyBytes) chunks.push(chunk);
                    });
                    req.on("end", () => resolve(size <= maxBodyBytes ? Buffer.concat(chunks).toString() : null));
                    req.on("error", reject);
                });
                if (text === null) return reply(413, { ok: false, message: `${GATEWAY_PRE_RECEIVE_MESSAGES.notThroughService}: the hook's request is too large` });
                reply(200, await handle(JSON.parse(text || "{}"), key));
            } catch (error) {
                try { onError(error); } catch { /* logging never fails a push */ }
                reply(500, { ok: false, message: "push-gateway: the push could not be checked" });
            }
        });
        server.once("error", (error) => {
            // A failed start is tried again by the next push.
            server = null;
            started = null;
            reject(error);
        });
        server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
    }));
    async function close() {
        const current = server;
        server = null;
        started = null;
        if (!current) return;
        current.closeAllConnections?.();
        await new Promise((resolve) => current.close(resolve));
    }
    return { url, close };
}
