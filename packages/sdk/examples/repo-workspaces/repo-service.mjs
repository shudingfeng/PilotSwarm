/**
 * Reference repo service for session workspaces
 * (docs/proposals/session-workspaces.md, sections 5.1 to 5.4).
 *
 * It runs on the repo pod, next to the NFS server, and is the only thing
 * that runs git on a mirror. It owns one root:
 *
 *   <root>/.pilotswarm-export            the marker the provider checks
 *   <root>/repos/<repo>.git              mirrors; sessions only read them
 *   <root>/sessions/<rootSessionId>/<repo>   session clones (clone --shared)
 *
 * Leases live here, in the service's own state file, never on the export.
 *
 *   POST   /v1/clones        { rootSessionId, repo, sessionId?, upstream? }   make a session clone; with
 *                                                        upstream, a repo not served yet is added first
 *                                                        (as POST /v1/repos), and the answer names the repo
 *   GET    /v1/clones?rootSessionId=                     list clones, and the removed ones
 *   DELETE /v1/clones        { rootSessionId, repo }     remove one (refused while a lease entry is live)
 *   POST   /v1/clones/restore { rootSessionId, repo, sessionId }  make again a clone that
 *                                                        idle cleanup removed (the provider calls it)
 *   POST   /v1/leases        { checkout, sessionId, rootSessionId, workerNodeId, turnIndex }
 *   DELETE /v1/leases        { checkout, sessionId, workerNodeId, turnIndex }   only the holder's own entry
 *   POST   /v1/mirrors/fetch { repo }                    fetch the mirror from its remote        (admin token)
 *   POST   /v1/maintenance   { repo, operation }         a named maintenance operation           (admin token)
 *   POST   /v1/token         { protocol, host, path, cloneCredential? }   a token for a served repo's remote only;
 *                                                        for a gateway repo, a push token bound to the clone
 *   GET    /v1/repos                                     the repos served here, the ones being
 *                                                        added and the ones that failed to add
 *   POST   /v1/repos         { upstream, name? }         serve one more repo (only with registerPrefixes)
 *   GET/POST /git/<repo>.git/...                         a repo's sandbox remote (git smart HTTP,
 *                                                        token in HTTP Basic auth); only for repos
 *                                                        with `sandbox: true`
 *
 * The push gateway (opt-in: a repo's `gateway: true`, or `gateway` for
 * every repo with a real remote) adds, for gateway repos only:
 *
 *   GET/POST /git/<repo>.git/...                         the repo's gateway remote: fetches come from
 *                                                        the mirror, pushes are checked and forwarded
 *   GET/POST /git/by-url/<host>/<path>/...               the same, named by the repository's URL
 *                                                        (submodules); first use may mirror it
 *   POST   /v1/clones/submodules { cloneCredential, path }   a child clone credential for a submodule
 *   POST   /v1/branches/fetch { cloneCredential, branch }    fetch one branch from the repository now
 *                                                        (for a branch someone else just pushed)
 *   POST   /v1/pull-requests { cloneCredential, sourceRef, targetRef?, title, description?,
 *                              isDraft?, autoComplete?, workItemIds?, requestedBy? }   a pull request
 *                                                        from a branch this clone pushed through the
 *                                                        gateway, into any branch the repository has
 *
 * Each gateway clone has a credential of its own (`.git/repo-service/credential`);
 * the service keeps only its SHA-256. No upstream token ever goes to a
 * gateway repo's clone, and `upstreamTokens: false` gives none for any repo.
 * A clone follows its repo onto or off the gateway at its next lease.
 *
 * Worker pods, and so agent shells, can reach this port (section 5.2). The
 * two admin endpoints therefore need the admin token, which workers never
 * get; without one configured they are off.
 *
 * Adding a repo at run time (POST /v1/repos) is off unless the deployment
 * lists the URL prefixes it may come from (`registerPrefixes`). An added repo
 * is mirrored from its URL with this service's own git credentials, and it
 * always gets a sandbox remote: pushes from its clones never reach the URL.
 * Its agents, skills and instructions are adopted only as the deployment's
 * `registerAdopt` says (a repo's files cannot turn adoption on). Added repos
 * are kept in the state file, with what they adopt and their pull request
 * targets (`registerPrTargets`), and served again after a restart; the repos
 * from the configuration win a name clash.
 *
 * Idle cleanup (section 5.3): a clone no session has used for `idleCloneMs`
 * (7 days by default) is removed. "Used" means a lease taken or released.
 * Each removal is logged and kept as a removal record: when, why, the last
 * branch and commit, and whether work was left unpushed. When a session of
 * the tree comes back, the provider asks for the clone again (restore); the
 * new clone is fresh, and every session that used the old one is told once.
 * Pushed branches live in the remote, so they outlast the clone.
 *
 * Mirror refresh (startRefresh): each mirror is fetched on its own schedule,
 * one interval after its last refresh ended, a few mirrors at once, so a slow
 * mirror never holds back the others. A mirror's full git operations (its
 * refresh, an admin fetch or maintenance, its first mirror, its gateway
 * repository's set-up) run one at a time. After a refresh, a mirror that is
 * due is maintained: a geometric repack and a commit graph, which never drop
 * an object a clone may borrow.
 *
 * Run on the pod: node repo-service.mjs (configuration from the environment,
 * see startRepoService() at the end). Tests import createRepoService().
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    CLONE_CREDENTIAL_PATH,
    DEFAULT_FORWARD_TIMEOUT_MS,
    GATEWAY_PRE_RECEIVE_MESSAGES,
    azureDevOpsOrganization,
    azureDevOpsRewrites,
    branchFallback,
    branchName,
    canonicalRepoUrl,
    createGatewayRemotes,
    createHookServer,
    forwardOutcome,
    parseGatewayBranchPrefix,
    parsePrTargets,
    sendGitError,
    smartHttpRequest,
    upstreamMessages,
} from "./push-gateway.mjs";
import { basicCredentials, createSandboxRemotes } from "./sandbox-remote.mjs";

export const MARKER_FILE = ".pilotswarm-export";
/** The hold window plus the eviction margin (section 5.3): an entry older than this is dead. */
export const DEFAULT_ENTRY_TTL_MS = 40 * 60 * 1000;
/** A clone no session has used for this long is removed (section 5.3). */
export const DEFAULT_IDLE_CLONE_MS = 7 * 24 * 60 * 60 * 1000;
/** How long a removal record is kept. */
export const DEFAULT_REMOVAL_RECORD_MS = 365 * 24 * 60 * 60 * 1000;
/** How many session ids a clone remembers, to tell them after a restore. */
const MAX_CLONE_USERS = 100;
/** Each git call that inspects a clone before its removal. */
const INSPECT_TIMEOUT_MS = 20_000;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** How many repos may be added at run time (POST /v1/repos). */
export const DEFAULT_REGISTER_MAX = 50;
/** How long POST /v1/repos waits for the first mirror before answering "mirroring". */
export const DEFAULT_REGISTER_WAIT_MS = 120 * 1000;
/** The longest one git network call of an added repo's first mirror may take. */
export const DEFAULT_REGISTER_TIMEOUT_MS = 30 * 60 * 1000;
/**
 * How many processes write a session clone's files at checkout. On a network
 * file system each file costs several round trips; on Azure Files NFS a
 * 4,700-file checkout took 110 s with one, 26 s with 16 and 24 s with 32.
 */
export const DEFAULT_CHECKOUT_WORKERS = 16;
/** How many mirrors the background refresh fetches at once. */
export const DEFAULT_REFRESH_CONCURRENCY = 2;
/** How often the background refresh looks for mirrors that are due (each interval, when that is shorter). */
const REFRESH_TICK_MS = 1000;
/** A mirror with this many packs is maintained after its next refresh. */
export const DEFAULT_MAINTENANCE_PACKS = 16;
/** A mirror is maintained after a refresh once this long has passed since its last maintenance. */
export const DEFAULT_MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REGISTER_PROTOCOLS = new Set(["https:", "http:", "file:"]);
const MIRROR_FETCH_REFS = ["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"];
/**
 * A full fetch of a mirror: every branch and tag, pruned. On a network file
 * system each file git reads or writes costs round trips. So the fetch keeps
 * what it receives as a pack, never one loose file per object
 * (fetch.unpackLimit=1); does not walk the history to tell whether a branch
 * was forced (fetch.showForcedUpdates=false); and writes no FETCH_HEAD, which
 * would list every ref and which nothing reads in a mirror. `-C <mirror>`
 * stays first and `fetch` a word of its own: a deployment's runGit may find
 * the mirror and the fetch by them.
 */
const mirrorFetchArgs = (mirror) => ["-C", mirror, "-c", "fetch.showForcedUpdates=false", "-c", "fetch.unpackLimit=1",
    "fetch", "-q", "--prune", "--no-write-fetch-head", "origin"];
/**
 * The service's own maintenance of a mirror, after a refresh when due. A
 * geometric repack writes the loose objects and the smaller packs, whole,
 * into one new pack, reachable or not, and deletes only what that pack now
 * holds; the commit graph writes files of its own. Neither drops an object,
 * so the session clones that borrow the mirror's objects stay whole. The
 * repack runs at most two threads with a 256 MiB delta window each, so the
 * first repack of a large mirror that was never maintained stays within a
 * small pod's memory.
 */
const MIRROR_MAINTENANCE = [
    ["-c", "gc.pruneExpire=never", "-c", "pack.threads=2", "-c", "pack.windowMemory=256m",
        "repack", "-d", "-q", "--geometric=2", "--write-midx"],
    ["commit-graph", "write", "--reachable", "--split", "--no-progress"],
];
const ADOPT_FIELDS = ["agents", "skills", "instructions"];
const DEFINITION_FIELDS = ["remote", "upstream", "sandbox", "credentialKey", "adopt", "gateway", "prTargets"];
const CREDENTIAL_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RESERVED_REPO = /^(?:__proto__|prototype|constructor|con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SHA_HASH = /^[a-f0-9]{64}$/;
/** Branches no gateway push may update, in any letter case; nor may one update the repo's default branch. */
const PROTECTED_BRANCH = /^(?:main|master|release\/.+)$/i;
/** Gateway adds (first use) stop once the repository volume is this full, in percent. */
export const DEFAULT_REGISTER_VOLUME_PERCENT = 80;
/**
 * How often one clone may ask for a branch fetch, and, separately, for a
 * pull request: both reach the repository with the deployment's identity.
 * One per `intervalMs`, up to `burst` at once.
 */
export const DEFAULT_CLONE_REQUEST_LIMIT = Object.freeze({ intervalMs: 10_000, burst: 3 });
/** How many branch fetches may reach the repository at once, for all clones together. */
const BRANCH_FETCH_CONCURRENCY = 4;
/** How long a branch the repository did not have is answered from memory. */
const BRANCH_MISS_TTL_MS = 30_000;
/** How many forwarded-push records the state keeps (the newest per branch). */
const MAX_GATEWAY_FORWARDS = 5_000;
/** The longest pull request description, the gateway's footer included: a common provider limit. */
const MAX_PR_DESCRIPTION = 4000;

function plainRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function dataFields(value, fields) {
    return plainRecord(value) && Reflect.ownKeys(value).every((key) => fields.includes(key)
        && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), "value"));
}

function repositoryName(name) {
    if (typeof name !== "string" || !SEGMENT.test(name) || RESERVED_REPO.test(name) || name.endsWith(".")
        || Object.getOwnPropertyNames(Object.prototype).some((key) => key.toLowerCase() === name.toLowerCase())) {
        throw new ServiceError(400, "BAD_REQUEST", "invalid repository name");
    }
}

function normalizedConfig(config) {
    return {
        remote: config.remote,
        upstream: config.upstream ?? config.remote,
        sandbox: config.sandbox === true,
        ...(config.credentialKey !== undefined ? { credentialKey: config.credentialKey } : {}),
        adopt: Object.fromEntries(ADOPT_FIELDS.map((key) => [key, config.adopt?.[key] === true])),
        // Only set gateway fields appear, so a definition without them keeps its exact shape.
        ...(config.gateway === true ? { gateway: true } : {}),
        ...(Array.isArray(config.prTargets) ? { prTargets: [...config.prTargets] } : {}),
    };
}

/** Checks a definition's gateway fields; returns the definition with its pull request targets normalized. */
function gatewayFields(config, fail) {
    if (config?.gateway !== undefined && typeof config.gateway !== "boolean") fail("gateway must be true or false");
    if (config?.gateway === true && config.sandbox === true) fail("a repo cannot have both a sandbox remote and the push gateway");
    if (config?.prTargets === undefined) return config;
    try {
        return { ...config, prTargets: parsePrTargets(config.prTargets) };
    } catch (error) {
        return fail(error.message);
    }
}

function preparedDefinition(definition) {
    const bad = (message) => { throw new ServiceError(400, "BAD_REQUEST", message); };
    if (!dataFields(definition, DEFINITION_FIELDS)) {
        bad("repository definition contains unknown fields or is not a plain object");
    }
    const remoteUrl = (value) => {
        if (typeof value !== "string" || !value.startsWith("https://") || /[\s\\]/.test(value)) bad("repository URLs must be credential-free HTTPS URLs");
        let url;
        try { url = new URL(value); } catch { bad("invalid repository URL"); }
        if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash) {
            bad("repository URLs must be credential-free HTTPS URLs without query or fragment");
        }
        return url.href;
    };
    const remote = remoteUrl(definition.remote);
    const upstream = definition.upstream === undefined ? remote : remoteUrl(definition.upstream);
    if (definition.sandbox !== false) bad("prepared repositories require sandbox: false");
    if (typeof definition.credentialKey !== "string" || !CREDENTIAL_KEY.test(definition.credentialKey)) {
        bad("credentialKey must be an opaque credential reference, not a credential");
    }
    if (definition.adopt !== undefined && (!dataFields(definition.adopt, ADOPT_FIELDS)
        || Reflect.ownKeys(definition.adopt).some((key) => !ADOPT_FIELDS.includes(key) || typeof definition.adopt[key] !== "boolean"))) {
        bad("adopt may contain only boolean agents, skills and instructions");
    }
    return normalizedConfig(gatewayFields({ ...definition, remote, upstream }, bad));
}

function sameConfig(left, right) {
    return JSON.stringify(normalizedConfig(left)) === JSON.stringify(normalizedConfig(right));
}

/** A definition's own gateway settings: its gateway flag and its pull request targets. */
function gatewaySettings(config) {
    return { gateway: config?.gateway === true, ...(Array.isArray(config?.prTargets) ? { prTargets: [...config.prTargets] } : {}) };
}

function sameSettings(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}

/** A definition with other gateway settings. */
function withGatewaySettings(config, settings) {
    return normalizedConfig({ ...config, gateway: settings.gateway, prTargets: settings.prTargets });
}

/** A repo added at run time with other gateway settings: still its upstream, its time of adding and what it adopts. */
function addedWithGatewaySettings(config, settings) {
    const { gateway: _gateway, prTargets: _prTargets, ...rest } = config;
    return { ...rest, ...(settings.gateway ? { gateway: true } : {}), ...(settings.prTargets ? { prTargets: [...settings.prTargets] } : {}) };
}

/** What an added repo adopts as a state record keeps it, or null: boolean agents, skills and instructions and nothing else. */
function adoptRecord(value) {
    if (!dataFields(value, ADOPT_FIELDS) || Object.values(value).some((flag) => typeof flag !== "boolean")) return null;
    return Object.fromEntries(ADOPT_FIELDS.map((field) => [field, value[field] === true]));
}

/** Gateway settings as a state record keeps them, or null: { gateway, prTargets? } and nothing else. */
function gatewaySettingsRecord(value) {
    if (!dataFields(value, ["gateway", "prTargets"]) || typeof value.gateway !== "boolean") return null;
    if (value.prTargets === undefined) return { gateway: value.gateway };
    try {
        return { gateway: value.gateway, prTargets: parsePrTargets(value.prTargets) };
    } catch {
        return null;
    }
}

/**
 * The URL prefixes repos may be added from: a comma list or an array. Each
 * becomes a URL that ends with "/", so "https://github.com/acme" does not let
 * "https://github.com/acme-other" through.
 */
export function parseRegisterPrefixes(value) {
    const list = Array.isArray(value) ? value : String(value ?? "").split(",");
    return list.map((entry) => String(entry).trim()).filter(Boolean).map((entry) => {
        let url;
        try { url = new URL(entry); } catch { throw new Error(`repo URL prefix "${entry}" is not a URL`); }
        if (!REGISTER_PROTOCOLS.has(url.protocol) || url.username || url.password || url.search || url.hash) {
            throw new Error(`repo URL prefix "${entry}" must be a plain https, http or file URL`);
        }
        return url.href.endsWith("/") ? url.href : `${url.href}/`;
    });
}

/**
 * What repos added at run time adopt (REPO_SERVICE_REGISTER_ADOPT): a comma
 * list or an array of agents, skills and instructions, in any letter case.
 * Returns the ones listed, each once; none means they adopt nothing.
 */
export function parseRegisterAdopt(value, setting = "registerAdopt") {
    const list = Array.isArray(value) ? value : String(value ?? "").split(",");
    const named = list.map((entry) => String(entry).trim().toLowerCase()).filter(Boolean);
    const unknown = named.find((entry) => !ADOPT_FIELDS.includes(entry));
    if (unknown !== undefined) throw new Error(`${setting} may list only agents, skills and instructions, not "${unknown}"`);
    return ADOPT_FIELDS.filter((field) => named.includes(field));
}

/**
 * The pull request targets of repos added at run time in gateway mode
 * (REPO_SERVICE_REGISTER_PR_TARGETS): only "default-branch", the mirror's
 * default branch once its first mirror is ready. Returns it, or null when
 * unset: their pull requests may then target any branch.
 */
export function parseRegisterPrTargets(value, setting = "registerPrTargets") {
    const text = String(value ?? "").trim();
    if (text === "") return null;
    if (text.toLowerCase() !== "default-branch") throw new Error(`${setting} must be default-branch (the added repo's own default branch), not "${value}"`);
    return "default-branch";
}

/** A repo URL as compared: without user name, trailing "/" or ".git". */
function repoUrlKey(value) {
    let text = String(value ?? "").trim();
    try {
        const url = new URL(text);
        url.username = "";
        url.password = "";
        text = url.href;
    } catch { /* a plain path */ }
    return text.replace(/\/+$/, "").replace(/\.git$/, "");
}

/**
 * Whether two repo URLs name one repo: as the gateway names repositories
 * (canonicalRepoUrl) when both are https URLs, otherwise as repoUrlKey.
 */
function sameRepoUrl(left, right) {
    const canonical = [canonicalRepoUrl(left), canonicalRepoUrl(right)];
    return canonical.every(Boolean) ? canonical[0].key === canonical[1].key : repoUrlKey(left) === repoUrlKey(right);
}

/** The repo name a URL suggests: its last path segment without ".git". */
export function repoNameFromUrl(value) {
    const last = new URL(value).pathname.split("/").filter(Boolean).pop() ?? "";
    let name = last;
    try { name = decodeURIComponent(last); } catch { /* keep it encoded; SEGMENT refuses it */ }
    return name.replace(/\.git$/, "");
}

/** Git calls that reach a remote: a service never waits for a password prompt. */
function networkGitEnv() {
    return { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
}

/** How often the idle pass runs: a twelfth of the idle time, from 1 to 15 minutes. */
export function idleCheckIntervalMs(idleCloneMs) {
    return Math.min(15 * 60 * 1000, Math.max(60 * 1000, Math.floor(idleCloneMs / 12)));
}

/**
 * Runs `pass` every `intervalMs` in the background and skips a tick while the
 * last pass still runs: on network storage a pass can outlast its interval,
 * and two passes at once would fetch or clean the same tree. A pass's error
 * goes to `onError`, never to the timer.
 */
export function startPassTimer(intervalMs, pass, onError) {
    let running = false;
    const timer = setInterval(() => {
        if (running) return;
        running = true;
        Promise.resolve().then(pass).catch(onError).finally(() => { running = false; });
    }, intervalMs);
    timer.unref?.();
    return timer;
}

class ServiceError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

/** 429: asked too often or while the service is busy; the message and `retryAfterSeconds` say when to ask again. */
function tooManyRequests(code, message, retryAfterSeconds) {
    return Object.assign(new ServiceError(429, code, `${message}; try again in ${retryAfterSeconds} s`), { retryAfterSeconds });
}

/** What a caller may see of a failure: the service's own words, never a command line or a hook's text. */
const callerMessage = (error, fallback) => (error instanceof ServiceError ? error.message : fallback);

/**
 * What a failed git call said: its stderr. Never the command line, which can
 * carry a deployment's arguments.
 */
const gitSaid = (error) => String(error?.stderr ?? "").trim().slice(0, 500) || "git failed";

/**
 * Whether git arguments carry a credential, which any process in the
 * container could read on the command line: a URL with a password anywhere
 * in an argument, or a configuration value given on the command line (`-c`,
 * `--config`) that sets an HTTP header or holds an authorization. A
 * `--config-env` value comes from the environment, where a credential
 * belongs. `refspec` (a forward's, which may name any branch) is never
 * inspected.
 */
function argsCarryCredential(args, refspec) {
    const list = args.map(String);
    return list.some((arg, index) => {
        if (arg === refspec) return false;
        if (/\/\/[^/?#@\s]*:[^/?#@\s]+@/.test(arg)) return true;
        const value = index > 0 && ["-c", "--config"].includes(list[index - 1]) ? arg
            : arg.startsWith("--config=") ? arg.slice("--config=".length) : null;
        if (value === null) return false;
        return /(?:^|\.)extraheader$/i.test(value.split("=", 1)[0]) || /authorization\s*:|\b(?:bearer|basic)\s/i.test(value);
    });
}

/** The checkout folder of a session clone, relative to the root. */
export function checkoutFolder(rootSessionId, repo) {
    return `sessions/${rootSessionId}/${repo}`;
}

/** Parses `sessions/<rootSessionId>/<repo>`; null for anything else. */
export function parseCheckout(folder) {
    const parts = String(folder || "").split("/");
    if (parts.length !== 3 || parts[0] !== "sessions" || !SEGMENT.test(parts[1]) || !SEGMENT.test(parts[2])) return null;
    return { rootSessionId: parts[1], repo: parts[2] };
}

/**
 * Mirror maintenance (section 5.1), by name only. Callers never pass git
 * arguments: git accepts abbreviated long options (`--prun=now`) and options
 * that undo others (`--no-keep-unreachable`), so no argument filter is safe.
 * Every operation pins gc.pruneExpire=never, so no unreachable object that a
 * session clone may borrow is dropped.
 */
export const MAINTENANCE_OPERATIONS = Object.freeze({
    gc: ["-c", "gc.pruneExpire=never", "gc"],
    "maintenance-run": ["-c", "gc.pruneExpire=never", "maintenance", "run"],
    "repack-keep-unreachable": ["-c", "gc.pruneExpire=never", "repack", "-a", "-d", "-k"],
    "repack-cruft": ["-c", "gc.pruneExpire=never", "repack", "--cruft", "--cruft-expiration=never", "-d"],
});

/**
 * Checks every segment of a path under the root (and the clone's .git when
 * asked): each must be a real directory, never a symlink. The service acts
 * as a more privileged uid than sessions, and a session can plant links.
 */
function segmentsAreReal(root, relative, { withGit = true } = {}) {
    let current = root;
    for (const segment of [...relative.split("/"), ...(withGit ? [".git"] : [])]) {
        current = path.join(current, segment);
        let stat;
        try { stat = fs.lstatSync(current); } catch { return false; }
        if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    }
    return true;
}

/**
 * A path as the file system names it: links resolved and, on Windows, long
 * names (not 8.3 short ones) in their own letter case. The service's root
 * and the paths git reports may spell one folder differently, so both sides
 * of a comparison go through this. Throws when the path does not exist.
 */
const canonicalPath = (file) => fs.realpathSync.native(path.resolve(file));
/** Whether two canonical paths name the same file: Windows ignores letter case. */
const samePath = (left, right) => (process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right);

/**
 * Runs a command, as `uid` through setpriv when given (the deployment's
 * session uid, 1000). A service that already runs as that uid (a laptop run,
 * where setpriv may not exist) runs the command directly.
 */
function runAs(command, args, { cwd, env, uid, timeoutMs, input } = {}) {
    const [file, argv] = uid === undefined || uid === process.getuid?.()
        ? [command, args]
        : ["setpriv", [`--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", command, ...args]];
    return new Promise((resolve, reject) => {
        const limits = timeoutMs > 0 ? { timeout: timeoutMs, killSignal: "SIGKILL" } : {};
        const child = execFile(file, argv, { cwd, env: env ?? process.env, maxBuffer: 64 * 1024 * 1024, ...limits }, (error, stdout, stderr) => {
            if (error) reject(Object.assign(new Error(`${command} ${args.join(" ")} failed: ${String(stderr || error.message).trim()}`), { stderr: String(stderr) }));
            else resolve(String(stdout).trim());
        });
        if (input !== undefined) {
            child.stdin.on("error", reject);
            child.stdin.end(input);
        }
    });
}

/** Quotes one word for sh, which runs git's --upload-pack command. */
function shellQuote(value) {
    return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function defaultRunGit(args, opts = {}) {
    return runAs("git", args, opts);
}

/**
 * Runs one forward's git and resolves its exit code and output, also when
 * git fails: the caller reads the outcome from them. A timeout or an abort
 * kills git and resolves with `timedOut`.
 */
function runForwardGit(args, { cwd, env, timeoutMs, signal }) {
    return new Promise((resolve, reject) => {
        execFile("git", args, { cwd, env, maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL", signal }, (error, stdout, stderr) => {
            const stopped = Boolean(error && (error.killed || error.name === "AbortError"));
            if (error && typeof error.code !== "number" && !stopped) { reject(error); return; }
            resolve({ code: error ? (typeof error.code === "number" ? error.code : null) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), timedOut: stopped });
        });
    });
}

/** Writes a clone's credential as the clone's uid: argv is the folder and the file; the secret comes on stdin. */
const WRITE_CREDENTIAL_SCRIPT = `
const fs = require("node:fs");
const [dir, file] = process.argv.slice(1);
const secret = fs.readFileSync(0, "utf8");
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
if (!fs.lstatSync(dir).isDirectory()) throw new Error("the credential folder is not a plain folder");
const temporary = file + "." + process.pid + ".tmp";
fs.writeFileSync(temporary, secret, { mode: 0o600, flag: "wx" });
fs.renameSync(temporary, file);
`;

const MAX_LOCK_WALK_ENTRIES = 20_000;

/**
 * Removes stale git lock files in a clone's .git, never under objects/.
 * Returns the removed paths. The caller checks the checkout with
 * segmentsAreReal first; the walk never follows a symlink (Dirent types are
 * the link's own) and stops after MAX_LOCK_WALK_ENTRIES entries.
 */
export function removeStaleGitLocks(clonePath) {
    const removed = [];
    let visited = 0;
    const walk = (dir) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
            if (++visited > MAX_LOCK_WALK_ENTRIES) return;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (entry.name !== "objects") walk(full);
            } else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".lock")) {
                try { fs.unlinkSync(full); removed.push(path.relative(clonePath, full)); } catch { /* already gone */ }
            }
        }
    };
    walk(path.join(clonePath, ".git"));
    return removed;
}

/**
 * @param {object} options
 * @param {string} options.root            the export root on this pod
 * @param {string} [options.rootName]      the root's name in workspace records (default "a")
 * @param {Record<string, { remote?: string, upstream?: string, sandbox?: boolean, credentialKey?: string, adopt?: { agents?: boolean, skills?: boolean, instructions?: boolean } }>} options.repos
 *        `remote` is the clones' origin. `upstream`, when given, is where the
 *        mirror fetches from instead. `sandbox: true` makes this service host
 *        the remote itself (sandbox-remote.mjs), at `${publicUrl}/git/<repo>.git`.
 * @param {string} [options.publicUrl]     this service's URL as workers reach it; needed for sandboxes
 * @param {(workerNodeId: string) => (boolean|Promise<boolean>)} [options.isWorkerAlive]
 *        the worker registry; without it, only an entry's age decides
 * @param {number} [options.entryTtlMs]    hold window plus eviction margin
 * @param {(req: { repo: string, url: string, config: object }) => (string|null|Promise<string|null>)} [options.mintToken]
 *        a short-lived token for the repo's remote, minted with the deployment identity
 * @param {string} [options.credentialHelper]  the helper each clone sets after clearing others
 * @param {number} [options.cloneUid]      the session uid clone creation runs as (a deployment sets 1000)
 * @param {string} [options.adminToken]    required for mirror fetch and maintenance; without it they are off
 * @param {string[]|string} [options.registerPrefixes]  URL prefixes POST /v1/repos may add repos from
 *        (comma list or array); without any, adding repos is off
 * @param {number} [options.registerMax]   how many repos may be added (default 50)
 * @param {number} [options.registerWaitMs]  how long POST /v1/repos waits for the first mirror
 *        before it answers "mirroring" (default 2 minutes); the mirror goes on in the background
 * @param {number} [options.registerTimeoutMs]  the longest one git network call of that first
 *        mirror may take (default 30 minutes)
 * @param {string} [options.stateFile]     service-private state; never on the export
 * @param {string} [options.remotesDir]    optional service-private sandbox directory
 * @param {boolean} [options.operateOnClonesAsOwner]  perform all clone filesystem mutations as cloneUid
 * @param {number} [options.idleCloneMs]   remove a clone no session has used for this long
 *        (default 7 days; 0 = never)
 * @param {number} [options.removalRecordMs]  how long removal records are kept (default 1 year)
 * @param {(entry: object) => void} [options.log]  one call per clone event; by default one
 *        JSON line on stdout, which the cluster's log collector keeps
 * @param {() => number} [options.now]
 * @param {Function} [options.runGit]    the service's own git: mirrors and gateway repositories
 * @param {Function} [options.runCloneGit]  tests only: git in a session clone, which by default
 *        runs as `cloneUid` with a fixed environment and never through `runGit`.
 *        createRepoServiceFromEnv and createManagedRepoService never pass it on.
 * @param {boolean} [options.gateway]     the push gateway for every repo with a real remote (not
 *        sandboxes); a repo's own `gateway: true` turns it on for that repo only. Off by default.
 * @param {string} [options.gatewayBranchPrefix]  a deployment's limit on the branches gateway pushes
 *        may update, under refs/heads/, such as "agent/" (default "": any branch but the repo's
 *        default branch, main, master and release/*)
 * @param {string} [options.gatewaysDir]   where gateway repositories live (default: next to the
 *        sandbox remotes, in "gateways")
 * @param {number} [options.gatewayForwardTimeoutMs]  the longest one forward may take (default 10 minutes)
 * @param {(request: object) => Promise<{ code: number|null, stdout: string, stderr: string, timedOut?: boolean, identity?: string }>} [options.forwardPush]
 *        forwards one checked push to the repository with the deployment's credentials. The
 *        request has { repo, url, config, ref, oldSha, newSha, cloneId, args, cwd, env, timeoutMs,
 *        signal, run }; `run(args = request.args, extraEnv = {})` runs git in the push's
 *        quarantine and returns its result. Default: `run()`, `git push --porcelain <url> <new>:<ref>`.
 *        Credentials go in `extraEnv` only (GIT_CONFIG_COUNT, GIT_CONFIG_KEY_<n>,
 *        GIT_CONFIG_VALUE_<n>, or `--config-env`): any process in the container can read a
 *        command line, and `run` refuses a URL password in any argument and a `-c`/`--config`
 *        value that sets an HTTP header or holds an authorization (never the refspec). The
 *        gateway's own read of a remote ref and fetch into the mirror follow the same rule; a
 *        deployment's `runGit`, which reads and fetches upstreams, keeps credentials out of
 *        arguments too.
 * @param {(request: object) => Promise<{ pullRequestId: number|string, url: string, createdBy?: unknown, existing?: boolean }>} [options.createPullRequest]
 *        opens a pull request with the deployment's credentials, or returns the active one for
 *        the same source and target (existing: true). The request has { repo, url, config,
 *        sourceRef, targetRef, title, description, isDraft, autoComplete, workItemIds, cloneId,
 *        rootSessionId, requestedBy? }; with autoComplete the adapter sets the pull request to
 *        complete once the target's policies pass, which still decide. Without it,
 *        POST /v1/pull-requests is off.
 * @param {boolean} [options.upstreamTokens]  false: POST /v1/token gives out no minted upstream
 *        token for any repo (default true)
 * @param {{ intervalMs?: number, burst?: number }} [options.cloneRequestLimit]  how often one clone
 *        may ask for a branch fetch (POST /v1/branches/fetch), and for a pull request: one per
 *        intervalMs (default 10 s), up to burst at once (default 3); then 429 RATE_LIMITED
 * @param {string} [options.registerCredentialKey]  the credential reference repos added in
 *        gateway mode get
 * @param {string[]|string} [options.registerAdopt]  what repos added at run time adopt: agents,
 *        skills and instructions (comma list or array), kept with each added repo; a repo kept
 *        without it takes the current setting when it is restored. Without any, they adopt nothing
 * @param {string} [options.registerPrTargets]  "default-branch": a repo added in gateway mode gets
 *        its mirror's default branch as its pull request targets (prTargets), kept with it; a repo
 *        kept without them takes them when it is restored. Without it, any branch
 * @param {number} [options.registerVolumePercent]  gateway-mode adds are refused once the repo
 *        volume is this full (default 80; 100 = never)
 * @param {number} [options.refreshConcurrency]  how many mirrors the background refresh
 *        (startRefresh) fetches at once (default 2)
 * @param {boolean} [options.maintenance]  false: no mirror is maintained after its refresh
 *        (default true)
 * @param {number} [options.maintenancePacks]  a mirror with this many packs is maintained after
 *        its next refresh (default 16)
 * @param {number} [options.maintenanceIntervalMs]  a mirror is maintained after a refresh once
 *        this long has passed since its last maintenance (default 24 hours)
 * @param {(dir: string) => { blocks: number, bfree: number, bavail: number }} [options.statfs]
 */
export function createRepoService(options) {
    const root = path.resolve(options.root);
    if (options.operateOnClonesAsOwner && (!Number.isInteger(options.cloneUid) || options.cloneUid <= 0)) {
        throw new Error("operateOnClonesAsOwner requires a non-root cloneUid");
    }
    const cloneFsUid = options.operateOnClonesAsOwner ? options.cloneUid : undefined;
    // Worktree-configured Git filters can execute as the clone owner. Every
    // command run on a clone, in every mode, inherits neither writer
    // credentials nor the service's system/global Git configuration, and git
    // there never fetches a missing object: a session-configured promisor
    // remote names a command to run (git 2.44 or later honours GIT_NO_LAZY_FETCH).
    const cloneEnv = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: "/nonexistent",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_NO_LAZY_FETCH: "1",
        ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
    };
    const cloneCommand = (command, args, extra) =>
        runAs(command, args, { ...extra, uid: options.cloneUid, env: cloneEnv });
    // Never use service privileges to change a worker-controlled clone path.
    const removeCheckout = (target) => cloneFsUid === undefined
        ? fs.promises.rm(target, { recursive: true, force: true })
        : cloneCommand("rm", ["-rf", "--", target]);
    const rootName = options.rootName ?? "a";
    const publicBase = options.publicUrl ? String(options.publicUrl).replace(/\/+$/, "") : null;
    const gatewayAll = options.gateway === true;
    // A gateway repo pushes through this service; a sandbox repo never pushes upstream at all.
    const isGateway = (config) => Boolean(config) && !config.sandbox && (config.gateway === true || gatewayAll);
    // A sandbox repo's remote is this service; fill it in from publicUrl.
    const repos = Object.fromEntries(Object.entries(options.repos ?? {}).map(([name, raw]) => {
        const config = gatewayFields(raw, (message) => { throw new Error(`repo "${name}": ${message}`); });
        if (!config?.sandbox) return [name, normalizedConfig(config)];
        if (!publicBase) throw new Error(`repo "${name}" has a sandbox remote, which needs publicUrl`);
        return [name, normalizedConfig({ ...config, remote: `${publicBase}/git/${name}.git` })];
    }));
    if (!publicBase && (gatewayAll || Object.values(repos).some(isGateway))) {
        throw new Error("the push gateway needs publicUrl: a gateway repo's clones push to this service");
    }
    const gatewayBranchPrefix = parseGatewayBranchPrefix(options.gatewayBranchPrefix);
    const gatewayForwardTimeoutMs = options.gatewayForwardTimeoutMs ?? DEFAULT_FORWARD_TIMEOUT_MS;
    if (!(gatewayForwardTimeoutMs > 0)) throw new Error(`gatewayForwardTimeoutMs must be a positive number, not "${gatewayForwardTimeoutMs}"`);
    const upstreamTokens = options.upstreamTokens !== false;
    if (options.registerCredentialKey !== undefined && (typeof options.registerCredentialKey !== "string" || !CREDENTIAL_KEY.test(options.registerCredentialKey))) {
        throw new Error("registerCredentialKey must be an opaque credential reference, not a credential");
    }
    const registerVolumePercent = options.registerVolumePercent ?? DEFAULT_REGISTER_VOLUME_PERCENT;
    if (!(registerVolumePercent > 0 && registerVolumePercent <= 100)) {
        throw new Error(`registerVolumePercent must be a number from 1 to 100, not "${registerVolumePercent}"`);
    }
    const statfs = options.statfs ?? ((dir) => fs.statfsSync(dir));
    const registerPrefixes = parseRegisterPrefixes(options.registerPrefixes ?? []);
    if (registerPrefixes.length > 0 && !publicBase) throw new Error("adding repos (registerPrefixes) needs publicUrl: an added repo gets a sandbox remote");
    const registerMax = options.registerMax ?? DEFAULT_REGISTER_MAX;
    if (!Number.isInteger(registerMax) || registerMax < 0) throw new Error(`registerMax must be a whole number, not "${registerMax}"`);
    const registerWaitMs = options.registerWaitMs ?? DEFAULT_REGISTER_WAIT_MS;
    const registerTimeoutMs = options.registerTimeoutMs ?? DEFAULT_REGISTER_TIMEOUT_MS;
    const adoptedAtRegister = parseRegisterAdopt(options.registerAdopt);
    // What a repo added at run time adopts, or null: nothing, like a configured repo without adopt.
    const registerAdopt = adoptedAtRegister.length > 0
        ? Object.fromEntries(ADOPT_FIELDS.map((field) => [field, adoptedAtRegister.includes(field)])) : null;
    const registerPrTargets = parseRegisterPrTargets(options.registerPrTargets);
    const checkoutWorkers = options.checkoutWorkers ?? DEFAULT_CHECKOUT_WORKERS;
    if (!Number.isInteger(checkoutWorkers) || checkoutWorkers < 1) throw new Error(`checkoutWorkers must be a whole number from 1, not "${checkoutWorkers}"`);
    const refreshConcurrency = options.refreshConcurrency ?? DEFAULT_REFRESH_CONCURRENCY;
    if (!Number.isInteger(refreshConcurrency) || refreshConcurrency < 1) {
        throw new Error(`refreshConcurrency must be a whole number from 1, not "${refreshConcurrency}"`);
    }
    const maintenance = options.maintenance !== false;
    const maintenancePacks = options.maintenancePacks ?? DEFAULT_MAINTENANCE_PACKS;
    if (!Number.isInteger(maintenancePacks) || maintenancePacks < 1) {
        throw new Error(`maintenancePacks must be a whole number from 1, not "${maintenancePacks}"`);
    }
    const maintenanceIntervalMs = options.maintenanceIntervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS;
    if (!(maintenanceIntervalMs > 0)) throw new Error(`maintenanceIntervalMs must be a positive number, not "${maintenanceIntervalMs}"`);
    const cloneRequestLimit = { ...DEFAULT_CLONE_REQUEST_LIMIT, ...(options.cloneRequestLimit ?? {}) };
    if (!(cloneRequestLimit.intervalMs > 0) || !Number.isInteger(cloneRequestLimit.burst) || cloneRequestLimit.burst < 1) {
        throw new Error("cloneRequestLimit needs an intervalMs above 0 and a whole burst from 1");
    }
    // Repos being added: name -> { upstream, startedAt, done }. Failed adds: name -> { upstream, message, failedAt }.
    const registering = new Map();
    const adopting = new Map();
    const trustedRepositories = new Map();
    // Credential rebinds begun and not yet committed or aborted
    // (name -> { from, to }); a restart settles them.
    const pendingRebinds = new Map();
    // Gateway settings changes begun and not yet committed or aborted
    // (name -> { from, to }, each { gateway, prTargets? }); a restart settles them too.
    const pendingGatewayChanges = new Map();
    // Added repos restored without pull request targets while registerPrTargets is set: each takes
    // its mirror's default branch once that can be read (settlePrTargets).
    const pendingPrTargets = new Set();
    // Set when a restored added repo takes registerAdopt or registerPrTargets: prepare() then saves them with its record.
    let tookSettings = false;
    let settledAtStart = false;
    const registerFailures = new Map();
    const entryTtlMs = options.entryTtlMs ?? DEFAULT_ENTRY_TTL_MS;
    const now = options.now ?? (() => Date.now());
    const runGit = options.runGit ?? defaultRunGit;
    // Git in a clone runs as the clone's uid with cloneEnv (plus what a call
    // adds), never through the deployment's runGit, which may add credentials.
    const runCloneGit = options.runCloneGit ?? defaultRunGit;
    const cloneGit = (args, { env, ...extra } = {}) => runCloneGit(args, {
        ...extra, uid: options.cloneUid, env: { ...cloneEnv, ...env },
    });
    const isWorkerAlive = options.isWorkerAlive ?? (() => true);
    const stateFile = options.stateFile ?? null;
    // Sandbox remotes get tokens from this service: random, short-lived, in
    // memory. A deployment with real remotes passes its own mintToken.
    const sandboxTokens = new Map();
    const tokenTtlMs = options.tokenTtlMs ?? 15 * 60 * 1000;
    const mintSandboxToken = () => {
        for (const [token, expiry] of sandboxTokens) if (expiry <= now()) sandboxTokens.delete(token);
        const token = randomBytes(24).toString("base64url");
        sandboxTokens.set(token, now() + tokenTtlMs);
        return token;
    };
    // Made when the first sandbox repo is served: at start, or when a repo is added.
    let sandboxes = null;
    const sandboxRemotes = () => (sandboxes ??= createSandboxRemotes({
        root,
        remotesDir: options.remotesDir,
        runGit: (args) => runGit(args),
        isValidToken: (token) => {
            const expiry = sandboxTokens.get(token);
            return typeof expiry === "number" && expiry > now();
        },
    }));
    // The push gateway's repositories, next to the sandbox remotes unless set.
    const gatewaysDir = path.resolve(options.gatewaysDir
        ?? path.join(path.dirname(path.resolve(options.remotesDir ?? path.join(root, "remotes"))), "gateways"));
    let gatewayRemotes = null;
    const gateways = () => (gatewayRemotes ??= createGatewayRemotes({ dir: gatewaysDir, runGit: (args) => runGit(args) }));
    // Gateway push tokens: SHA-256 of the token -> { cloneId, rootSessionId, repo, expiry }; in memory only.
    const pushTokens = new Map();
    // Pushes receive-pack is running: SHA-256 of the push's one-time key -> { cloneId, rootSessionId, repo }.
    const pushContexts = new Map();
    // The forwards running now (operation ids), so a reconciliation pass leaves them alone.
    const forwardsInFlight = new Set();
    // The end of the last reconciliation pass asked for: passes run one at a time.
    let reconciliation = Promise.resolve();
    const refLocks = new Map();
    const pullRequestsInFlight = new Map();
    const branchFetches = new Map();
    let branchFetchesRunning = 0;
    // Branches the repository did not have: "<repo>\n<ref>" -> until when that is answered from memory.
    const missingBranches = new Map();
    // Each clone's request budget per kind ("fetch", "pull-request"): "<kind>\n<cloneId>" -> { tokens, at }.
    const cloneBudgets = new Map();
    const ensuredGateways = new Map();
    const hookServer = createHookServer({
        // The push's one-time key, checked before the hook's request is read.
        accept: (key) => pushContexts.has(digest(key).toString("hex")),
        handle: (body, key) => receiveGatewayPush(body, key),
        onError: (error) => emit("gateway.hook_error", { message: String(error?.message ?? error).slice(0, 500) }),
    });
    const idleCloneMs = options.idleCloneMs ?? DEFAULT_IDLE_CLONE_MS;
    const removalRecordMs = options.removalRecordMs ?? DEFAULT_REMOVAL_RECORD_MS;
    const iso = (ms) => new Date(ms).toISOString();
    const log = options.log ?? ((entry) => console.log(JSON.stringify(entry)));
    /** One clone event: a JSON line with the time, this component and the event name first. */
    const emit = (event, fields) => {
        try { log({ time: iso(now()), component: "repo-service", event, ...fields }); } catch { /* logging never fails a request */ }
    };
    /**
     * A fetch writes each ref it changes as a file of its own, and nothing else
     * packs a mirror's refs (git's automatic maintenance is off), so every clone
     * would read one file per branch and tag: seconds on a network file system.
     * pack-refs never touches objects, so shared clones stay valid. A failure
     * leaves the refs loose, which is only slower.
     */
    const packMirrorRefs = async (repo, mirror) => {
        try {
            await runGit(["-C", mirror, "pack-refs", "--all"]);
        } catch (error) {
            emit("mirror.pack_refs_failed", { repo, message: String(error?.message ?? error) });
        }
    };
    /** A full fetch of a mirror from its upstream (mirrorFetchArgs); the caller holds the mirror (withMirror). */
    const fetchMirror = (mirror, { timeoutMs } = {}) => runGit(mirrorFetchArgs(mirror), { env: networkGitEnv(), timeoutMs });
    // Each mirror's full git operations wait for one another: a refresh (its fetch, the syncs
    // and maintenance after it), an admin fetch or maintenance, the first mirror, an added
    // repo's fetch and the set-up of its gateway repository (ensureGateway). Different mirrors
    // go on at once. Lock order: a gateway branch's lock (acquireRefLock) may be held while
    // waiting for a mirror, never the reverse; nothing that holds a mirror waits for a branch
    // lock. The gateway's one-branch fetches into a mirror take no mirror lock, so a push never
    // waits out a refresh; git's ref locks keep two fetches from writing one ref at once.
    // repo -> the end of the last operation queued for its mirror.
    const mirrorLocks = new Map();
    /** Runs `fn` once every full git operation queued for the repo's mirror before it has ended. */
    function withMirror(repo, fn) {
        const run = (mirrorLocks.get(repo) ?? Promise.resolve()).then(() => fn());
        const ended = run.then(() => undefined, () => undefined);
        mirrorLocks.set(repo, ended);
        ended.then(() => { if (mirrorLocks.get(repo) === ended) mirrorLocks.delete(repo); });
        return run;
    }
    // The last maintenance of each mirror in this process: repo -> { at, failed }.
    const maintenanceRuns = new Map();
    const serviceStartedAt = now();
    /**
     * A mirror's packs, and whether it has a multi-pack index and a commit
     * graph, read from its folders: git's count-objects would also read every
     * loose object folder, 256 of them. A pack is `pack-<hash>.pack`; a
     * repack cut short can leave a temporary `.tmp-...` one, which is not.
     */
    const mirrorStore = (mirror) => {
        const objects = path.join(mirror, "objects");
        let names = [];
        try { names = fs.readdirSync(path.join(objects, "pack")); } catch { /* no pack yet */ }
        return {
            packs: names.filter((name) => /^pack-[0-9a-f]+\.pack$/.test(name)).length,
            multiPackIndex: names.includes("multi-pack-index"),
            commitGraph: [["commit-graph"], ["commit-graphs", "commit-graph-chain"]]
                .some((parts) => fs.existsSync(path.join(objects, "info", ...parts))),
        };
    };
    /**
     * Maintains a mirror after a refresh, under its lock, when it is due: it
     * has no multi-pack index or no commit graph, `maintenancePacks` packs or
     * more, or `maintenanceIntervalMs` passed since its last maintenance (or
     * since the service started). Without a multi-pack index git looks for an
     * object pack by pack, and without a commit graph it reads each commit out
     * of its pack: on a network file system a big mirror's fetch then spends
     * minutes in its connectivity check alone. MIRROR_MAINTENANCE never drops
     * an object. A failure is logged and leaves the mirror valid and the
     * refresh done; that mirror is not tried again until
     * `maintenanceIntervalMs` has passed.
     */
    async function maintainMirror(repo, mirror) {
        if (!maintenance) return;
        const last = maintenanceRuns.get(repo);
        if (last?.failed && now() - last.at < maintenanceIntervalMs) return;
        const before = mirrorStore(mirror);
        const reason = !before.multiPackIndex ? "no_multi_pack_index"
            : !before.commitGraph ? "no_commit_graph"
                : before.packs >= maintenancePacks ? "packs"
                    : now() - (last?.at ?? serviceStartedAt) >= maintenanceIntervalMs ? "interval" : null;
        if (!reason) return;
        const began = now();
        try {
            for (const args of MIRROR_MAINTENANCE) await runGit(["-C", mirror, ...args]);
        } catch (error) {
            maintenanceRuns.set(repo, { at: now(), failed: true });
            emit("mirror.maintenance_failed", {
                repo, reason, packsBefore: before.packs, durationMs: now() - began,
                message: error?.stderr ? gitSaid(error) : String(error?.message ?? error).slice(0, 500),
            });
            return;
        }
        maintenanceRuns.set(repo, { at: now(), failed: false });
        emit("mirror.maintained", { repo, reason, packsBefore: before.packs, packsAfter: mirrorStore(mirror).packs, durationMs: now() - began });
    }
    // clones: checkout -> { rootSessionId, repo, createdAt, lastUsedAt, users, previous?, credentialHash? }
    //   users     the sessions that took a lease on it, newest last
    //   previous  set when the clone was made again after a removal: the
    //             removal, the sessions still to tell, and the turn each was told in
    //   credentialHash  a gateway clone's credential, as SHA-256 hex
    // leases: checkout -> Map(sessionId -> { sessionId, rootSessionId, workerNodeId, turnIndex, time })
    // removals: removal records, oldest first
    // childClones: a gateway clone's submodule -> { rootSessionId, repo, parent, path, credentialHash, createdAt },
    //   by its folder (the parent's folder, "/", the submodule's path)
    // gatewayIntents: forwards begun and not yet settled -> { opId, cloneId, rootSessionId, repo, ref, old, new, startedAt }
    // gatewayForwards: settled forwards, the newest per repo and branch last
    const clones = new Map();
    const leases = new Map();
    let removals = [];
    let childClones = new Map();
    let gatewayIntents = new Map();
    let gatewayForwards = [];
    // Checkouts being made, made again or removed: one operation at a time each.
    const busy = new Map();
    // Managed mode's unprivileged lock cleanup awaits a child. Do not let a
    // competing attach or clone removal pass it before the new lease commits.
    const recoveringLocks = new Set();
    // Clones being moved onto or off the gateway at a lease: checkout -> the move.
    const migrations = new Map();

    let stateVersion = null;
    if (stateFile && fs.existsSync(stateFile)) {
        stateVersion = fs.readFileSync(stateFile, "utf8");
        let saved;
        try { saved = JSON.parse(stateVersion); } catch {
            throw new ServiceError(500, "STATE_INVALID", "repository service state is not valid JSON");
        }
        if (!plainRecord(saved)
            || ["clones", "leases", "registeredRepos", "trustedRepositories", "credentialRebinds", "gatewayChanges", "childClones", "gatewayIntents"]
                .some((key) => saved[key] !== undefined && !plainRecord(saved[key]))
            || ["removals", "gatewayForwards"].some((key) => saved[key] !== undefined && !Array.isArray(saved[key]))) {
            throw new ServiceError(500, "STATE_INVALID", "invalid repository service state");
        }
        const interrupted = new Map();
        for (const [name, intent] of Object.entries(saved.credentialRebinds ?? {})) {
            repositoryName(name);
            if (!dataFields(intent, ["from", "to"]) || typeof intent.from !== "string" || typeof intent.to !== "string"
                || !CREDENTIAL_KEY.test(intent.from) || !CREDENTIAL_KEY.test(intent.to) || intent.from === intent.to) {
                throw new ServiceError(500, "STATE_INVALID", "invalid credential rebind record");
            }
            interrupted.set(name, intent);
        }
        const interruptedChanges = new Map();
        for (const [name, change] of Object.entries(saved.gatewayChanges ?? {})) {
            repositoryName(name);
            const from = dataFields(change, ["from", "to"]) ? gatewaySettingsRecord(change.from) : null;
            const to = from ? gatewaySettingsRecord(change.to) : null;
            // One change of a repository at a time, as at run time.
            if (!to || sameSettings(from, to) || interrupted.has(name)) {
                throw new ServiceError(500, "STATE_INVALID", "invalid gateway settings change record");
            }
            interruptedChanges.set(name, { from, to });
        }
        // A rebind cut short by a restart: the startup configuration decides
        // whether it completed (it names the new reference) or not (the old one).
        const settle = (name, intent, savedKey) => {
            const decided = Object.hasOwn(repos, name) ? repos[name].credentialKey : savedKey;
            if (![intent.from, intent.to].includes(decided) || ![intent.from, intent.to, undefined].includes(savedKey)) {
                throw new ServiceError(500, "STATE_INVALID", `the recorded credential rebind of "${name}" conflicts with its configuration`);
            }
            emit("repo.credential_rebind_settled", { repo: name, outcome: decided === intent.to ? "completed" : "rolled_back" });
            return decided;
        };
        // A gateway settings change cut short by a restart, settled the same way.
        const settleChange = (name, change, savedSettings) => {
            const decided = Object.hasOwn(repos, name) ? gatewaySettings(repos[name]) : savedSettings;
            const known = (settings) => [change.from, change.to].some((side) => sameSettings(side, settings));
            if (!known(decided) || (savedSettings !== undefined && !known(savedSettings))) {
                throw new ServiceError(500, "STATE_INVALID", `the recorded gateway settings change of "${name}" conflicts with its configuration`);
            }
            emit("repo.gateway_change_settled", { repo: name, outcome: sameSettings(decided, change.to) ? "completed" : "rolled_back" });
            return decided;
        };
        for (const [name, record] of Object.entries(saved.trustedRepositories ?? {})) {
            repositoryName(name);
            if (!plainRecord(record) || Reflect.ownKeys(record).some((key) => !["definition", "defaultBranch"].includes(key))
                || typeof record.defaultBranch !== "string" || !record.defaultBranch) {
                throw new ServiceError(500, "STATE_INVALID", "invalid trusted repository record");
            }
            let config;
            try { config = preparedDefinition(record.definition); } catch {
                throw new ServiceError(500, "STATE_INVALID", "invalid trusted repository definition");
            }
            if (interrupted.has(name)) config = { ...config, credentialKey: settle(name, interrupted.get(name), config.credentialKey) };
            if (interruptedChanges.has(name)) config = withGatewaySettings(config, settleChange(name, interruptedChanges.get(name), gatewaySettings(config)));
            if (Object.hasOwn(saved.registeredRepos ?? {}, name) || (Object.hasOwn(repos, name) && !sameConfig(repos[name], config))) {
                throw new ServiceError(409, "REPO_EXISTS", `trusted repository "${name}" conflicts with startup configuration`);
            }
            if ([...trustedRepositories.values()].some((entry) => entry.definition.remote === config.remote || entry.definition.upstream === config.upstream)) {
                throw new ServiceError(500, "STATE_INVALID", "duplicate trusted repository identity");
            }
            if (Object.entries(repos).some(([alias, entry]) => alias !== name
                && (alias.toLowerCase() === name.toLowerCase() || entry.remote === config.remote || entry.upstream === config.upstream))) {
                throw new ServiceError(409, "REPO_EXISTS", `trusted repository "${name}" conflicts with another configured alias`);
            }
            trustedRepositories.set(name, { definition: config, defaultBranch: record.defaultBranch });
            repos[name] = config;
        }
        for (const [checkout, record] of Object.entries(saved.clones ?? {})) {
            // A clone recorded before idle cleanup existed starts its idle
            // time now: nothing says when a session last used it.
            clones.set(checkout, { ...record, lastUsedAt: record.lastUsedAt ?? now(), users: Array.isArray(record.users) ? record.users : [] });
        }
        for (const [checkout, entries] of Object.entries(saved.leases ?? {})) {
            leases.set(checkout, new Map(entries.map((entry) => [entry.sessionId, entry])));
        }
        removals = Array.isArray(saved.removals) ? saved.removals : [];
        for (const [name, record] of Object.entries(saved.registeredRepos ?? {})) {
            // The configuration wins a name clash; the added repo is then forgotten at the next write.
            if (Object.hasOwn(repos, name) || !SEGMENT.test(name) || typeof record?.upstream !== "string") continue;
            // Added in gateway mode: a real upstream, on or off the gateway as it was left, never a sandbox.
            const realRemote = record.gateway === true || record.gateway === false;
            if (!publicBase && record.gateway !== false) {
                emit("repo.registered_skipped", { repo: name, message: `an added repo needs publicUrl for its ${realRemote ? "gateway" : "sandbox"} remote` });
                continue;
            }
            // What it adopts, as kept with it; a record kept without (an add from before registerAdopt was set) takes the setting.
            const adopt = record.adopt === undefined ? registerAdopt : adoptRecord(record.adopt);
            if (!adopt && record.adopt !== undefined) {
                emit("repo.registered_skipped", { repo: name, message: "invalid adopt record" });
                continue;
            }
            if (record.adopt === undefined && adopt) tookSettings = true;
            if (realRemote) {
                // On the gateway it stays a gateway repo, whatever the switch says now; off it, it uses its upstream.
                let config;
                try {
                    config = gatewayFields({ gateway: record.gateway, prTargets: record.prTargets }, (message) => { throw new Error(message); });
                    if (record.credentialKey !== undefined && (typeof record.credentialKey !== "string" || !CREDENTIAL_KEY.test(record.credentialKey))) {
                        throw new Error("invalid credential reference");
                    }
                } catch (error) {
                    emit("repo.registered_skipped", { repo: name, message: `invalid gateway record: ${error.message}` });
                    continue;
                }
                repos[name] = {
                    remote: record.upstream, upstream: record.upstream, sandbox: false, ...(record.gateway ? { gateway: true } : {}),
                    ...(record.credentialKey !== undefined ? { credentialKey: record.credentialKey } : {}),
                    ...(config.prTargets ? { prTargets: config.prTargets } : {}),
                    ...(adopt ? { adopt: { ...adopt } } : {}),
                    registeredAt: record.registeredAt ?? now(),
                };
                // Kept without pull request targets: registerPrTargets, once the mirror's default branch can be read.
                if (!config.prTargets && registerPrTargets) pendingPrTargets.add(name);
                continue;
            }
            repos[name] = {
                upstream: record.upstream, sandbox: true, remote: `${publicBase}/git/${name}.git`,
                ...(adopt ? { adopt: { ...adopt } } : {}), registeredAt: record.registeredAt ?? now(),
            };
        }
        const invalid = (what) => new ServiceError(500, "STATE_INVALID", `invalid ${what} record`);
        const text = (value) => typeof value === "string" && value.length > 0 && value.length <= 4096;
        for (const [cloneId, record] of Object.entries(saved.childClones ?? {})) {
            if (!plainRecord(record) || ![cloneId, record.rootSessionId, record.repo, record.parent, record.path].every(text)
                || !SHA_HASH.test(String(record.credentialHash)) || cloneId !== `${record.parent}/${record.path}`) throw invalid("child clone");
            childClones.set(cloneId, { ...record });
        }
        for (const [opId, intent] of Object.entries(saved.gatewayIntents ?? {})) {
            if (!plainRecord(intent) || intent.opId !== opId || ![intent.cloneId, intent.rootSessionId, intent.repo, intent.ref].every(text)
                || !SHA.test(String(intent.old)) || !SHA.test(String(intent.new))) throw invalid("gateway intent");
            gatewayIntents.set(opId, { ...intent });
        }
        for (const record of saved.gatewayForwards ?? []) {
            if (!plainRecord(record) || ![record.cloneId, record.rootSessionId, record.repo, record.ref].every(text)
                || !SHA.test(String(record.sha)) || typeof record.forwardedAt !== "number") throw invalid("gateway forward");
            gatewayForwards.push({ ...record });
        }
        for (const [name, intent] of interrupted) {
            if (trustedRepositories.has(name)) continue;
            // A configured repository keeps its startup reference; a repository no longer served drops its record.
            if (Object.hasOwn(repos, name) && !repos[name].sandbox) settle(name, intent, undefined);
            else emit("repo.credential_rebind_settled", { repo: name, outcome: "dropped" });
        }
        for (const [name, change] of interruptedChanges) {
            if (trustedRepositories.has(name)) continue;
            // Likewise for a configured repository's gateway settings. An added repo settles from its restored
            // record: a commit writes that record and drops the change at once, so a change left behind rolls back.
            const config = Object.hasOwn(repos, name) ? repos[name] : null;
            if (config && !config.sandbox) settleChange(name, change, undefined);
            else emit("repo.gateway_change_settled", { repo: name, outcome: "dropped" });
        }
        settledAtStart = interrupted.size > 0 || interruptedChanges.size > 0;
    }
    if (Object.values(repos).some((config) => config?.sandbox)) sandboxRemotes();
    /** An added repo as the state file keeps it. */
    const registeredRecord = (config) => ({
        upstream: config.upstream,
        registeredAt: config.registeredAt,
        // What it adopts (registerAdopt); a record kept without it takes the setting at the next start.
        ...(config.adopt ? { adopt: { ...config.adopt } } : {}),
        // Added in gateway mode (a real upstream, never a sandbox): on the gateway or, after a settings change, off it.
        ...(!config.sandbox ? {
            gateway: config.gateway === true,
            ...(config.credentialKey !== undefined ? { credentialKey: config.credentialKey } : {}),
            ...(config.prTargets ? { prTargets: config.prTargets } : {}),
        } : {}),
    });
    const persist = ({
        trusted = trustedRepositories, registered, rebinds = pendingRebinds, changes = pendingGatewayChanges,
        children = childClones, intents = gatewayIntents, forwards = gatewayForwards,
    } = {}) => {
        if (!stateFile) return;
        const data = {
            clones: Object.fromEntries(clones),
            leases: Object.fromEntries([...leases].map(([checkout, entries]) => [checkout, [...entries.values()]])),
            removals,
            trustedRepositories: Object.fromEntries(trusted),
            ...(rebinds.size > 0 ? { credentialRebinds: Object.fromEntries(rebinds) } : {}),
            ...(changes.size > 0 ? { gatewayChanges: Object.fromEntries(changes) } : {}),
            registeredRepos: Object.fromEntries([...Object.entries(repos), ...(registered ? [registered] : [])]
                .filter(([, config]) => config?.registeredAt !== undefined)
                .map(([name, config]) => [name, registeredRecord(config)])),
            // The gateway's records appear only once there are any: a service without the gateway writes what it always wrote.
            ...(children.size > 0 ? { childClones: Object.fromEntries(children) } : {}),
            ...(intents.size > 0 ? { gatewayIntents: Object.fromEntries(intents) } : {}),
            ...(forwards.length > 0 ? { gatewayForwards: forwards } : {}),
        };
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        // Synchronous commits snapshot the current clone/lease maps after any
        // awaited git work. A short lock plus content fence rejects a second
        // writer rather than letting it overwrite a newer service snapshot.
        const temporary = `${stateFile}.${randomBytes(12).toString("hex")}.tmp`;
        let lock;
        try {
            try { lock = fs.openSync(`${stateFile}.lock`, "wx"); } catch (error) {
                if (error.code === "EEXIST") throw new ServiceError(409, "STATE_CONFLICT", "repository state is being written by another writer");
                throw error;
            }
            const current = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : null;
            if (current !== stateVersion) throw new ServiceError(409, "STATE_CONFLICT", "repository state changed outside this service; restart with the current state");
            const text = JSON.stringify(data);
            const fd = fs.openSync(temporary, "wx", 0o600);
            try {
                fs.writeFileSync(fd, text);
                fs.fsyncSync(fd);
            } finally { fs.closeSync(fd); }
            fs.renameSync(temporary, stateFile);
            stateVersion = text;
        } finally {
            if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
            if (lock !== undefined) {
                fs.closeSync(lock);
                fs.unlinkSync(`${stateFile}.lock`);
            }
        }
    };
    // Write the settled rebinds and settings changes before serving, so the records are not settled again.
    if (settledAtStart) persist();
    /** A removal record as the API shows it: times as ISO strings, without the session list. */
    const publicRemoval = (removal) => {
        const { users: _users, removedAt, createdAt, lastUsedAt, recreatedAt, ...rest } = removal;
        return {
            ...rest,
            workspace: { root: rootName, folder: removal.checkout },
            removedAt: iso(removedAt),
            ...(createdAt !== undefined ? { createdAt: iso(createdAt) } : {}),
            ...(lastUsedAt !== undefined ? { lastUsedAt: iso(lastUsedAt) } : {}),
            ...(recreatedAt !== undefined ? { recreatedAt: iso(recreatedAt) } : {}),
        };
    };
    const latestRemoval = (checkout) => {
        for (let i = removals.length - 1; i >= 0; i -= 1) if (removals[i].checkout === checkout) return removals[i];
        return null;
    };
    const idleHours = (ms) => Math.round((ms / (60 * 60 * 1000)) * 10) / 10;

    const repoConfig = (repo) => {
        if (SEGMENT.test(String(repo || "")) && Object.hasOwn(repos, repo)) return repos[repo];
        if (registering.has(repo)) {
            throw new ServiceError(409, "REPO_PREPARING", `repo "${repo}" is still being mirrored; ask again shortly`);
        }
        throw new ServiceError(404, "REPO_UNKNOWN", `repo "${repo}" is not served here`);
    };
    const mirrorPath = (repo) => path.join(root, "repos", `${repo}.git`);

    /** Mirror fetch and maintenance: only with the admin token, which workers never get. */
    const requireAdmin = (req) => {
        if (!options.adminToken) throw new ServiceError(403, "ADMIN_DISABLED", "mirror fetch and maintenance are off: no admin token is configured");
        const presented = Buffer.from(String(req?.headers?.authorization ?? "").replace(/^Bearer\s+/i, ""));
        const expected = Buffer.from(options.adminToken);
        if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
            throw new ServiceError(403, "ADMIN_REQUIRED", "this endpoint needs the repo service admin token");
        }
    };

    // The push gateway. Everything below is used only for gateway repos.
    const digest = (value) => createHash("sha256").update(String(value)).digest();
    const gatewayActive = () => gatewayAll || Object.values(repos).some(isGateway);
    const gatewayUrl = (repo) => `${publicBase}/git/${repo}.git`;

    /**
     * Makes the mirror and the gateway repository once; a failed attempt is tried again by the next caller.
     * Setting the gateway repository up (its settings and hook, its refs brought to the mirror's) is one of the
     * mirror's full git operations (withMirror): a refresh, which syncs those refs too, waits for it.
     */
    function ensureGateway(repo) {
        let pending = ensuredGateways.get(repo);
        if (!pending) {
            pending = ensureMirror(repo).then((mirror) => withMirror(repo, () => gateways().ensure(repo, mirror)));
            pending.catch(() => { if (ensuredGateways.get(repo) === pending) ensuredGateways.delete(repo); });
            ensuredGateways.set(repo, pending);
        }
        return pending;
    }

    /** ensureGateway for a request: what git said goes to the log, the caller gets the service's own words. */
    async function readyGateway(repo) {
        try {
            return await ensureGateway(repo);
        } catch (error) {
            emit("gateway.not_ready", { repo, message: error instanceof ServiceError ? error.message : gitSaid(error) });
            throw new ServiceError(502, "GATEWAY_NOT_READY", "the gateway repository is not ready; try again shortly");
        }
    }

    // What prepare() left running: the gateway repositories it sets up, then the settling of intents.
    const backgroundWork = new Set();
    /** Lets `promise` run on in the background; prepared() and close() wait for it. Its failure is logged already. */
    const inBackground = (promise) => {
        const ended = promise.then(() => undefined, () => undefined);
        backgroundWork.add(ended);
        ended.then(() => backgroundWork.delete(ended));
        return ended;
    };

    /**
     * Sets a gateway repository up again, as each start does: its settings and hook rewritten, so a change to
     * either does not stay, and its refs brought to the mirror's, which takes minutes for a large repository on
     * a network file system. It runs in the background, and each use of the repo waits for it (readyGateway).
     * A failure is logged (gateway.not_ready), and the repo's next use tries again.
     */
    function setUpGateway(repo) {
        const began = now();
        const made = !fs.existsSync(gateways().gatewayPath(repo));
        ensuredGateways.delete(repo);
        return inBackground(readyGateway(repo).then(() => emit("gateway.ready", { repo, made, durationMs: now() - began })));
    }

    const mintPushToken = (binding) => {
        for (const [key, entry] of pushTokens) if (entry.expiry <= now()) pushTokens.delete(key);
        const token = randomBytes(32).toString("base64url");
        pushTokens.set(digest(token).toString("hex"), { ...binding, expiry: now() + tokenTtlMs });
        return token;
    };
    const livePushToken = (token) => {
        if (typeof token !== "string" || token.length === 0) return null;
        const entry = pushTokens.get(digest(token).toString("hex"));
        return entry && entry.expiry > now() ? entry : null;
    };
    /** Drops the push tokens of a clone and its submodules: its credential changed, or it is gone. */
    const revokePushTokens = (cloneId) => {
        for (const [key, entry] of pushTokens) {
            if (entry.cloneId === cloneId || entry.cloneId.startsWith(`${cloneId}/`)) pushTokens.delete(key);
        }
    };

    /**
     * The clone a credential belongs to (of `repo`, when given): a session
     * clone or a submodule's child clone. The SHA-256 of the presented value
     * is compared with every stored one in constant time, whatever its length.
     */
    function cloneByCredential(presented, repo) {
        if (typeof presented !== "string" || presented.length === 0 || presented.length > 512) return null;
        const hash = digest(presented);
        let found = null;
        const check = (cloneId, record) => {
            if (typeof record?.credentialHash !== "string" || (repo !== undefined && record.repo !== repo)) return;
            const stored = Buffer.from(record.credentialHash, "hex");
            if (stored.length === hash.length && timingSafeEqual(stored, hash) && !found) found = { cloneId, record };
        };
        for (const [checkout, record] of clones) check(checkout, record);
        for (const [cloneId, record] of childClones) check(cloneId, record);
        return found;
    }

    /**
     * Gives a new gateway clone its credential: 32 random bytes in
     * .git/repo-service/credential, mode 0600, owned by the clone's uid.
     * The service keeps only the SHA-256.
     */
    async function writeCloneCredential(checkout) {
        const secret = randomBytes(32).toString("base64url");
        const folder = `${checkout}/.git/${path.posix.dirname(CLONE_CREDENTIAL_PATH)}`;
        const dir = path.join(root, folder);
        const file = path.join(root, checkout, ".git", CLONE_CREDENTIAL_PATH);
        if (options.cloneUid === undefined) {
            if (!segmentsAreReal(root, checkout)) throw new ServiceError(409, "CHECKOUT_UNSAFE", `${checkout} or its .git is not a plain folder`);
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            if (!segmentsAreReal(root, folder, { withGit: false })) throw new ServiceError(409, "CHECKOUT_UNSAFE", `${folder} is not a plain folder`);
            const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
            fs.writeFileSync(temporary, secret, { mode: 0o600, flag: "wx" });
            fs.renameSync(temporary, file);
        } else {
            // As the clone's uid: the service's own privileges never write into a session's folder.
            await cloneCommand(process.execPath, ["-e", WRITE_CREDENTIAL_SCRIPT, dir, file], { input: secret });
        }
        return secret;
    }

    /** The rewrites that send each Azure DevOps organization the gateway knows to its by-url route. */
    const gatewayRewrites = () => azureDevOpsRewrites(publicBase, [
        ...Object.values(repos).filter(isGateway).flatMap((config) => [config.remote, config.upstream]),
        ...registerPrefixes,
    ].map(azureDevOpsOrganization).filter(Boolean));

    /**
     * The repo a repository URL names: a served repo; a repo being added
     * ({ preparing }); with `start`, in gateway mode and under an allowed
     * prefix, one added now (first use); null for anything else.
     */
    function resolveRepository(identity, { start = false } = {}) {
        for (const [name, config] of Object.entries(repos)) {
            if ([config.remote, config.upstream].some((value) => canonicalRepoUrl(value)?.key === identity.key)) return { repo: name };
        }
        for (const [name, entry] of registering) {
            if (canonicalRepoUrl(entry.upstream)?.key === identity.key) return { preparing: name, done: entry.done };
        }
        if (!start || !gatewayAll || registerPrefixes.length === 0) return null;
        let started;
        try {
            started = registerRepo({ upstream: identity.url }, { firstUse: true });
        } catch (error) {
            if (error?.code === "REGISTER_NOT_ALLOWED") return null;
            throw error;
        }
        return started.answer ? { repo: started.answer.repo } : { preparing: started.repo, done: started.done };
    }

    /** What follows `<public URL>/git/` in a URL a credential helper asks about; null for any other URL. */
    function gatewayPathAsked(asked) {
        let base;
        try {
            const url = new URL(publicBase);
            base = `${url.protocol.replace(/:$/, "")}://${url.host}${url.pathname.replace(/\/+$/, "")}/git/`;
        } catch { return null; }
        return asked.startsWith(base) ? asked.slice(base.length) : null;
    }

    /** The repo a credential helper asks about through the gateway: /git/<repo>.git or /git/by-url/...; null otherwise. */
    function gatewayRepoAsked(asked) {
        const rest = gatewayPathAsked(asked);
        if (rest === null) return null;
        if (!rest.startsWith("by-url/")) {
            return Object.hasOwn(repos, rest) && isGateway(repos[rest]) ? { repo: rest } : null;
        }
        const identity = canonicalRepoUrl(`https://${rest.slice("by-url/".length)}`);
        const resolved = identity ? resolveRepository(identity) : null;
        if (resolved?.preparing) throw new ServiceError(409, "REPO_PREPARING", `"${resolved.preparing}" is being mirrored; retry shortly`);
        if (!resolved || !isGateway(repos[resolved.repo])) throw new ServiceError(404, "REPO_UNKNOWN", "no gateway repo is served at that URL");
        return resolved;
    }

    /** A served repo with a real remote that is not a gateway repo (any more): its old gateway remote's name. */
    const leftGateway = (repo) => Object.hasOwn(repos, repo) && !repos[repo].sandbox && !isGateway(repos[repo]);

    /**
     * A clone, or a submodule's child clone, of a repo that left the gateway
     * asks for a token at its old gateway remote: it moves back to the
     * repository now, as at a lease, and git is told to run again. Not while
     * the clone is made, removed or recovering locks: git is told to retry
     * (a removal waits for a move that started first). Any other credential
     * gets nothing.
     */
    async function moveLeftClone(repo, cloneCredential) {
        const clone = cloneByCredential(cloneCredential, repo);
        if (!clone) return {};
        // A child clone's id, at any depth, starts with its session clone's checkout.
        const checkout = clone.cloneId.split("/").slice(0, 3).join("/");
        if (busy.has(checkout) || recoveringLocks.has(checkout)) {
            throw new ServiceError(409, "CLONE_BUSY", `"${repo}" left the repo service gateway, and this clone is busy now; run the command again shortly`);
        }
        const record = clones.get(checkout);
        if (record) await migrateClone(checkout, record);
        const moved = clone.record.parent ? !childClones.has(clone.cloneId) : clones.get(checkout) === record && !record?.credentialHash;
        throw new ServiceError(403, "GATEWAY_LEFT", moved
            ? `"${repo}" left the repo service gateway; this clone now names the repository itself. Run the command again.`
            : `"${repo}" left the repo service gateway, and this clone could not be moved back to the repository: restore or recreate the session clone.`);
    }

    /**
     * A push token for a gateway repo, for the holder of a clone credential of that repo, once the repo's
     * gateway repository is set up: after a start that can take minutes (setUpGateway). The credential is
     * checked before the wait, and again after it: the clone may have been removed or made again meanwhile.
     */
    async function issuePushToken(repo, cloneCredential) {
        const holder = () => {
            if (cloneCredential === undefined || cloneCredential === null || cloneCredential === "") {
                throw new ServiceError(403, "CLONE_CREDENTIAL_REQUIRED",
                    `"${repo}" pushes through the repo service gateway, which needs the clone's credential: restore or recreate the session clone`);
            }
            const clone = cloneByCredential(cloneCredential, repo);
            if (!clone) {
                throw new ServiceError(403, "CLONE_CREDENTIAL_INVALID", `the clone credential is not valid for "${repo}": restore or recreate the session clone`);
            }
            return clone;
        };
        holder();
        await readyGateway(repo);
        const clone = holder();
        return { username: "x-clone", password: mintPushToken({ cloneId: clone.cloneId, rootSessionId: clone.record.rootSessionId, repo }) };
    }

    /**
     * Waits for the lock of one repo and branch (a forward, or a branch fetch
     * writing the gateway's ref); resolves a function that releases it, once.
     */
    async function acquireRefLock(key) {
        let open;
        const gate = new Promise((resolve) => { open = resolve; });
        const previous = refLocks.get(key) ?? Promise.resolve();
        const current = previous.then(() => gate);
        refLocks.set(key, current);
        await previous;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            open();
            if (refLocks.get(key) === current) refLocks.delete(key);
        };
    }

    /** Runs `fn` with no other forward of the same repo and branch running. */
    async function withRefLock(key, fn) {
        const release = await acquireRefLock(key);
        try {
            return await fn();
        } finally {
            release();
        }
    }

    /**
     * Spends one of a clone's requests of `kind`: a budget of `burst` that
     * refills one per `intervalMs`. Refuses with 429 RATE_LIMITED, saying
     * when to ask again, once it is spent.
     */
    function spendCloneRequest(kind, cloneId) {
        const { intervalMs, burst } = cloneRequestLimit;
        const at = now();
        const key = `${kind}\n${cloneId}`;
        const budget = cloneBudgets.get(key);
        const tokens = budget ? Math.min(burst, budget.tokens + Math.max(0, at - budget.at) / intervalMs) : burst;
        if (tokens < 1) {
            cloneBudgets.set(key, { tokens, at });
            throw tooManyRequests("RATE_LIMITED", `this clone asked for too many ${kind === "fetch" ? "branch fetches" : "pull requests"}`,
                Math.max(1, Math.ceil(((1 - tokens) * intervalMs) / 1000)));
        }
        cloneBudgets.set(key, { tokens: tokens - 1, at });
        if (cloneBudgets.size > 1_000) {
            // Full budgets carry nothing a fresh one would not.
            for (const [entry, value] of cloneBudgets) {
                if (value.tokens + Math.max(0, at - value.at) / intervalMs >= burst) cloneBudgets.delete(entry);
            }
        }
    }

    /**
     * The environment that lets a forward read a push's objects: receive-pack's
     * quarantine, a new folder right inside the gateway repository's objects,
     * itself a directory and not a link. Null when the hook names anything
     * else. git reports the folder as the file system names it, so both sides
     * are compared in canonical form (a root given by an 8.3 short name names
     * the same folders as git's long ones).
     */
    function quarantineEnv(repo, quarantine) {
        const objectDirectory = typeof quarantine?.objectDirectory === "string" ? quarantine.objectDirectory : "";
        const quarantinePath = typeof quarantine?.quarantinePath === "string" ? quarantine.quarantinePath : "";
        if (!objectDirectory || !quarantinePath) return null;
        let objects;
        let folder;
        try {
            objects = canonicalPath(path.join(gateways().gatewayPath(repo), "objects"));
            // Both names git gives are the folder itself, never a link to it.
            if (![objectDirectory, quarantinePath].every((name) => fs.lstatSync(path.resolve(name)).isDirectory())) return null;
            folder = canonicalPath(objectDirectory);
            if (!samePath(folder, canonicalPath(quarantinePath))) return null;
        } catch { return null; }
        if (!samePath(path.dirname(folder), objects) || /^(?:info|pack|[0-9a-f]{2})$/i.test(path.basename(folder))) return null;
        return { GIT_OBJECT_DIRECTORY: folder, GIT_QUARANTINE_PATH: folder, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
    }

    /**
     * The service's own git against the repository, for the gateway: the
     * same rule as a forward's, no credential on the command line.
     */
    const upstreamGit = (args, opts) => (argsCarryCredential(args)
        ? Promise.reject(Object.assign(new Error("refused: a credential on git's command line"), {
            stderr: "the repository's URL carries a credential, which git's command line must not",
        }))
        : runGit(args, opts));

    /**
     * The commits the repository's `refs` name now, read with the service's
     * git in one ls-remote; a ref the repository lacks is not in the map.
     */
    async function readUpstreamRefs(repo, config, refs) {
        const out = await upstreamGit(["-C", mirrorPath(repo), "ls-remote", config.remote, ...refs], { env: networkGitEnv(), timeoutMs: gatewayForwardTimeoutMs });
        const tips = new Map();
        for (const line of String(out).split("\n")) {
            const [sha, name] = line.trim().split(/\s+/);
            if (refs.includes(name) && SHA.test(sha ?? "")) tips.set(name, sha);
        }
        return tips;
    }

    /** The commit the repository's `ref` names now, read with the service's git; null when it has none. */
    async function readUpstreamRef(repo, config, ref) {
        return (await readUpstreamRefs(repo, config, [ref])).get(ref) ?? null;
    }

    /** Brings a forwarded branch into the mirror, so the gateway's refs, which follow the mirror, keep it. True when fetched. */
    async function fetchIntoMirror(repo, ref) {
        try {
            await upstreamGit(["-C", mirrorPath(repo), "fetch", "-q", "origin", `+${ref}:${ref}`], { env: networkGitEnv(), timeoutMs: gatewayForwardTimeoutMs });
            return true;
        } catch (error) {
            emit("gateway.mirror_fetch_failed", { repo, ref, message: gitSaid(error) });
            return false;
        }
    }

    /**
     * Fetches one branch from the repository into the mirror, then into the
     * gateway repository, where a session's next fetch finds it. True when
     * both have it now.
     */
    async function refetchBranch(repo, ref) {
        if (!await fetchIntoMirror(repo, ref)) return false;
        try {
            await gateways().syncRef(repo, mirrorPath(repo), ref);
            return true;
        } catch (error) {
            emit("gateway.ref_sync_failed", { repo, ref, message: gitSaid(error) });
            return false;
        }
    }

    /**
     * The repo's default branch as its mirror's HEAD names it. Throws unless
     * HEAD names a branch the mirror has: a HEAD left naming a branch the
     * repository deleted is not a default branch.
     */
    async function defaultBranchName(repo) {
        const mirror = mirrorPath(repo);
        const ref = await runGit(["-C", mirror, "symbolic-ref", "-q", "HEAD"], { timeoutMs: INSPECT_TIMEOUT_MS });
        if (!ref.startsWith("refs/heads/") || ref.length === "refs/heads/".length) throw new Error("the mirror's HEAD names no branch");
        await runGit(["-C", mirror, "rev-parse", "--verify", "-q", `${ref}^{commit}`], { timeoutMs: INSPECT_TIMEOUT_MS });
        return ref.slice("refs/heads/".length);
    }

    /** The newest forward of a repo's branch. */
    const latestForward = (repo, ref) => {
        for (let i = gatewayForwards.length - 1; i >= 0; i -= 1) {
            if (gatewayForwards[i].repo === repo && gatewayForwards[i].ref === ref) return gatewayForwards[i];
        }
        return null;
    };

    /** Drops a settled intent. A failed write leaves it for the next reconciliation, which settles it the same way. */
    function dropIntent(opId) {
        const intents = new Map(gatewayIntents);
        intents.delete(opId);
        try {
            persist({ intents });
            gatewayIntents = intents;
        } catch (error) {
            emit("gateway.intent_write_failed", { opId, message: String(error?.message ?? error) });
        }
    }

    /** Records a forward that landed and drops its intent, in one write; only then is it a gateway push. */
    function recordForward(intent, identity) {
        const record = {
            cloneId: intent.cloneId, rootSessionId: intent.rootSessionId, repo: intent.repo,
            ref: intent.ref, sha: intent.new, identity: identity ?? null, forwardedAt: now(),
        };
        const forwards = [...gatewayForwards.filter((entry) => entry.repo !== record.repo || entry.ref !== record.ref), record]
            .filter((entry) => now() - entry.forwardedAt <= removalRecordMs)
            .slice(-MAX_GATEWAY_FORWARDS);
        const intents = new Map(gatewayIntents);
        intents.delete(intent.opId);
        persist({ intents, forwards });
        gatewayIntents = intents;
        gatewayForwards = forwards;
        // The branch exists now, whatever a branch fetch found before.
        missingBranches.delete(`${record.repo}\n${record.ref}`);
        emit("gateway.push_forwarded", {
            repo: record.repo, ref: record.ref, sha: record.sha, cloneId: record.cloneId,
            rootSessionId: record.rootSessionId, ...(identity ? { identity } : {}),
        });
        return record;
    }

    /**
     * Forwards one push to the repository: `git push --porcelain <remote>
     * <new>:<ref>`, never forced and never --atomic, through the injected
     * forwardPush. It pushes to the URL, not a named remote: git updates no
     * ref while the objects are in quarantine, and a URL push updates none.
     * A credential reaches git through `run`'s environment only: `run`
     * refuses arguments that carry one, since any process in the container
     * can read a command line.
     */
    async function forward(repo, config, intent, quarantine) {
        const cwd = gateways().gatewayPath(repo);
        const refspec = `${intent.new}:${intent.ref}`;
        const args = ["push", "--porcelain", config.remote, refspec];
        const env = { ...networkGitEnv(), ...quarantine, GIT_DIR: cwd };
        const controller = new AbortController();
        const run = (runArgs = args, extraEnv = {}) => {
            if (argsCarryCredential(runArgs, refspec)) {
                return Promise.reject(new Error("forwardPush must pass credentials in run()'s extraEnv "
                    + "(GIT_CONFIG_COUNT, GIT_CONFIG_KEY_<n>, GIT_CONFIG_VALUE_<n>), never in git's arguments"));
            }
            return runForwardGit(runArgs, { cwd, env: { ...env, ...extraEnv }, timeoutMs: gatewayForwardTimeoutMs, signal: controller.signal });
        };
        const forwardPush = options.forwardPush ?? ((request) => request.run());
        let timer;
        let result;
        try {
            result = await Promise.race([
                Promise.resolve().then(() => forwardPush({
                    repo, url: config.remote, config: normalizedConfig(config), ref: intent.ref, oldSha: intent.old,
                    newSha: intent.new, cloneId: intent.cloneId, args, cwd, env, timeoutMs: gatewayForwardTimeoutMs,
                    signal: controller.signal, run,
                })),
                new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), gatewayForwardTimeoutMs); timer.unref?.(); }),
            ]);
        } catch (error) {
            // The hook's own words go to the log only; the session hears that the forward failed.
            emit("gateway.forward_error", { repo, ref: intent.ref, cloneId: intent.cloneId, message: String(error?.message ?? error).slice(0, 500) });
            return { kind: "unclear", reason: "the forward failed", messages: [], identity: null };
        } finally {
            clearTimeout(timer);
            // Whatever is still running is stopped before anyone reads the upstream.
            controller.abort();
        }
        return {
            ...forwardOutcome(result, intent.ref),
            messages: upstreamMessages(result?.stderr),
            identity: typeof result?.identity === "string" ? result.identity : null,
        };
    }

    /**
     * Checks a push the gateway's hook hands over, and forwards it: one
     * branch, no deletion, not the repo's default branch nor main, master or
     * release/* (in any letter case), under the deployment's prefix when it
     * names one. Any other branch is the session's to name, also one someone
     * else made; the upstream takes fast-forwards only. Answers the hook with
     * { ok, message }.
     */
    async function receiveGatewayPush(body, key) {
        const messages = GATEWAY_PRE_RECEIVE_MESSAGES;
        const context = typeof key === "string" ? pushContexts.get(digest(key).toString("hex")) : undefined;
        if (!context) return { ok: false, message: messages.notThroughService };
        const config = repos[context.repo];
        if (!isGateway(config)) return { ok: false, message: `${messages.notThroughService}: "${context.repo}" is not a gateway repo` };
        const updates = Array.isArray(body.updates) ? body.updates : [];
        if (updates.length !== 1) return { ok: false, message: `${messages.multipleRefs} (this push updates ${updates.length})` };
        const { old: oldSha, new: newSha, ref } = updates[0] ?? {};
        if (typeof ref !== "string" || !SHA.test(String(oldSha)) || !SHA.test(String(newSha))) {
            return { ok: false, message: `${messages.notThroughService}: malformed ref update` };
        }
        if (/^0+$/.test(newSha)) return { ok: false, message: `${messages.deletion}: ${ref}` };
        const branch = ref.startsWith("refs/heads/") ? branchName(ref) : null;
        if (branch === null) return { ok: false, message: `${messages.notBranch}: ${ref}` };
        // A branch this session may not push to takes changes through a pull request, with the person's consent.
        const refused = (message) => ({ ok: false, message: [`${message}: ${ref}`, ...branchFallback(branch, gatewayBranchPrefix)].join("\n") });
        if (PROTECTED_BRANCH.test(branch)) return refused(messages.protectedBranch);
        if (!branch.startsWith(gatewayBranchPrefix)) return refused(`${messages.outsidePrefix} (${gatewayBranchPrefix}...)`);
        // Read at each push: a mirror whose HEAD names no branch lets no push through.
        let head;
        try {
            head = await defaultBranchName(context.repo);
        } catch (error) {
            emit("gateway.default_branch_unknown", { repo: context.repo, ref, message: error?.stderr ? gitSaid(error) : String(error?.message ?? error) });
            return { ok: false, message: `${messages.defaultBranchUnknown}: ${ref}` };
        }
        if (head.toLowerCase() === branch.toLowerCase()) return refused(messages.defaultBranch);
        const quarantine = quarantineEnv(context.repo, body.quarantine);
        if (!quarantine) return { ok: false, message: `${messages.notThroughService}: the pushed objects are not in this repo's quarantine` };
        const release = await acquireRefLock(`${context.repo}\n${ref}`);
        let answer;
        try {
            answer = await forwardGatewayPush(context, config, { ref, old: oldSha, new: newSha }, quarantine);
        } catch (error) {
            release();
            throw error;
        }
        // receive-pack updates the gateway's ref only after the hook answers: a push it takes holds the
        // lock until its request ends, so nothing (a branch fetch) moves that ref in between.
        if (answer.ok && !context.closed) context.held.push(release);
        else release();
        return answer;
    }

    async function forwardGatewayPush(context, config, update, quarantine) {
        const messages = GATEWAY_PRE_RECEIVE_MESSAGES;
        const { repo, cloneId, rootSessionId } = context;
        const intent = { opId: randomBytes(12).toString("hex"), cloneId, rootSessionId, repo, ref: update.ref, old: update.old, new: update.new, startedAt: now() };
        // The intent is on disk before anything leaves: a restart settles it from the upstream.
        try {
            persist({ intents: new Map(gatewayIntents).set(intent.opId, intent) });
        } catch (error) {
            return { ok: false, message: `${messages.notLanded}: ${callerMessage(error, "the push could not be recorded")}` };
        }
        gatewayIntents.set(intent.opId, intent);
        forwardsInFlight.add(intent.opId);
        const fields = { repo, ref: intent.ref, sha: intent.new, cloneId, rootSessionId };
        try {
            const outcome = await forward(repo, config, intent, quarantine);
            if (outcome.kind === "rejected") {
                dropIntent(intent.opId);
                emit("gateway.push_rejected", { ...fields, summary: outcome.summary });
                const lines = [`${messages.upstreamRejected}: ${intent.ref} ${outcome.summary}`, ...outcome.messages.map((line) => `upstream: ${line}`)];
                if (/^\[rejected\]/.test(outcome.summary)) {
                    // Not a fast-forward: the branch has commits the session lacks, which its next fetch then gets.
                    if (await refetchBranch(repo, intent.ref)) lines.push(messages.branchMoved);
                } else {
                    // The upstream's own refusal (a branch policy or a permission): the way on is a pull request.
                    lines.push(...branchFallback(branchName(intent.ref), gatewayBranchPrefix));
                }
                return { ok: false, message: lines.join("\n") };
            }
            if (outcome.kind !== "landed") {
                // Unclear: the upstream's ref decides.
                let tip;
                try {
                    tip = await readUpstreamRef(repo, config, intent.ref);
                } catch (error) {
                    emit("gateway.push_unknown", { ...fields, reason: outcome.reason, message: gitSaid(error) });
                    return { ok: false, message: `${messages.unknown} (${outcome.reason}); fetch, then push again` };
                }
                if (tip !== intent.new) {
                    dropIntent(intent.opId);
                    emit("gateway.push_failed", { ...fields, reason: outcome.reason });
                    return { ok: false, message: `${messages.notLanded}: ${outcome.reason}` };
                }
            }
            try {
                recordForward(intent, outcome.identity);
            } catch (error) {
                emit("gateway.push_unrecorded", { ...fields, message: callerMessage(error, "the state could not be written") });
                return { ok: false, message: `${messages.notRecorded} (${callerMessage(error, "the state could not be written")}); push again` };
            }
            await fetchIntoMirror(repo, intent.ref);
            return { ok: true, message: `${messages.forwarded}: ${intent.ref}` };
        } finally {
            forwardsInFlight.delete(intent.opId);
        }
    }

    /**
     * Settles every intent left by a forward that did not finish (a restart,
     * or an upstream that could not be read): landed when the upstream's ref
     * holds the pushed commit, else dropped. Running forwards are left alone.
     * One pass at a time: a pass asked for while one runs (the refresh timer's,
     * refresh()'s, prepare()'s) starts when it ends.
     */
    function reconcileGatewayIntents() {
        const pass = reconciliation.then(settleGatewayIntents);
        reconciliation = pass.catch(() => undefined);
        return pass;
    }

    async function settleGatewayIntents() {
        for (const intent of [...gatewayIntents.values()]) {
            if (forwardsInFlight.has(intent.opId)) continue;
            const config = repos[intent.repo];
            const fields = { repo: intent.repo, ref: intent.ref, sha: intent.new, cloneId: intent.cloneId };
            if (!isGateway(config)) {
                dropIntent(intent.opId);
                emit("gateway.intent_reconciled", { ...fields, outcome: "dropped" });
                continue;
            }
            let tip;
            try {
                tip = await readUpstreamRef(intent.repo, config, intent.ref);
            } catch (error) {
                emit("gateway.intent_reconcile_failed", { ...fields, message: gitSaid(error) });
                continue;
            }
            if (forwardsInFlight.has(intent.opId) || !gatewayIntents.has(intent.opId)) continue;
            if (tip !== intent.new) {
                dropIntent(intent.opId);
                emit("gateway.intent_reconciled", { ...fields, outcome: "not_landed" });
                continue;
            }
            try {
                recordForward(intent, null);
            } catch (error) {
                emit("gateway.intent_reconcile_failed", { ...fields, message: callerMessage(error, "the state could not be written") });
                continue;
            }
            emit("gateway.intent_reconciled", { ...fields, outcome: "landed" });
            await fetchIntoMirror(intent.repo, intent.ref);
        }
    }

    /**
     * git's smart HTTP at the old gateway remote of a repo that left the
     * gateway, while clones made through the gateway are left: 401, so git
     * asks the credential helper, whose token request moves the clone back
     * (moveLeftClone). False for anything else.
     */
    function leftGatewayHttp(req, res) {
        if (!publicBase) return false;
        const url = new URL(req.url, "http://repo-service");
        const match = /^\/git\/([^/]+)\.git\/(.+)$/.exec(url.pathname);
        if (!match || !leftGateway(match[1]) || !smartHttpRequest(match[2], url.searchParams, req.method)) return false;
        const repo = match[1];
        if (![...clones.values(), ...childClones.values()].some((record) => record.repo === repo && record.credentialHash)) return false;
        req.resume();
        res.writeHead(401, { "WWW-Authenticate": 'Basic realm="pilotswarm-gateway"', "Content-Type": "text/plain" });
        res.end("authentication required\n");
        return true;
    }

    /**
     * Serves a gateway repo's git smart HTTP: /git/<repo>.git/... and
     * /git/by-url/<host>/<path>/.... Each request needs a push token for
     * that repo. Returns false for any other path, which the sandboxes or
     * the API answer as before.
     */
    async function gatewayHttp(req, res) {
        const url = new URL(req.url, "http://repo-service");
        if (!url.pathname.startsWith("/git/")) return false;
        const raw = url.pathname.slice("/git/".length);
        const refuse = (status, message, { advertise } = {}) => {
            req.resume();
            sendGitError(res, { service: advertise, status, message });
            return true;
        };
        let repo;
        let request;
        if (raw.startsWith("by-url/")) {
            const match = /^by-url\/(.+)\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(raw);
            request = match ? smartHttpRequest(match[2], url.searchParams, req.method) : null;
            const identity = match ? canonicalRepoUrl(`https://${match[1]}`) : null;
            if (!request || !identity) return refuse(404, "not a repository the gateway serves");
            const advertise = request.rest === "info/refs" ? request.service : undefined;
            let resolved;
            try {
                resolved = resolveRepository(identity, { start: request.service === "git-upload-pack" });
            } catch (error) {
                return refuse(error?.status ?? 500, callerMessage(error, "the gateway cannot resolve that repository now"), { advertise });
            }
            if (resolved?.preparing) return refuse(503, "being mirrored; retry shortly", { advertise });
            if (!resolved || !isGateway(repos[resolved.repo])) return refuse(404, "not a repository the gateway serves");
            repo = resolved.repo;
        } else {
            const match = /^([^/]+)\.git\/(.+)$/.exec(raw);
            if (!match || !Object.hasOwn(repos, match[1]) || !isGateway(repos[match[1]])) return false;
            repo = match[1];
            request = smartHttpRequest(match[2], url.searchParams, req.method);
            if (!request) return refuse(404, "only git's smart HTTP is served here");
        }
        const credentials = basicCredentials(req.headers.authorization);
        const token = credentials ? livePushToken(credentials.password) : null;
        // A push token works for the repo it was given for, and no other.
        if (!token || token.repo !== repo) {
            req.resume();
            res.writeHead(401, { "WWW-Authenticate": 'Basic realm="pilotswarm-gateway"', "Content-Type": "text/plain" });
            res.end("authentication required\n");
            return true;
        }
        try {
            await readyGateway(repo);
        } catch (error) {
            return refuse(502, error.message);
        }
        let env = {};
        let onClose;
        if (request.rest === "git-receive-pack") {
            // The hook proves it runs for this push with a one-time key, bound to the pushing clone.
            const push = randomBytes(32).toString("base64url");
            const key = digest(push).toString("hex");
            // `held`: the branch lock a push the hook took keeps until receive-pack has updated the ref and exited.
            const context = { cloneId: token.cloneId, rootSessionId: token.rootSessionId, repo, held: [], closed: false };
            pushContexts.set(key, context);
            onClose = () => {
                context.closed = true;
                pushContexts.delete(key);
                for (const release of context.held.splice(0)) release();
            };
            try {
                env = {
                    REPO_SERVICE_GATEWAY_HOOK_URL: await hookServer.url(),
                    REPO_SERVICE_GATEWAY_PUSH: push,
                    // The hook's node needs it on Windows.
                    ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
                };
            } catch (error) {
                onClose();
                emit("gateway.hook_server_failed", { repo, message: String(error?.message ?? error).slice(0, 500) });
                return refuse(502, "the gateway cannot take pushes now; try again shortly");
            }
        }
        gateways().serve(req, res, { repo, rest: request.rest, user: credentials.user, env, onClose });
        return true;
    }

    /**
     * A gateway clone's submodules, from .gitmodules at its HEAD, read as the
     * clone's uid: [{ name, path, url }]. `folder` is a work tree under the
     * root; with `gitDir` (relative to the root), the git directory instead.
     */
    async function submodulesAt(folder, { gitDir } = {}) {
        let out;
        try {
            const where = gitDir ? ["--git-dir", path.join(root, ...gitDir.split("/"))] : ["-C", path.join(root, folder)];
            out = await cloneGit([...where, "-c", "core.fsmonitor=false", "config", "--blob", "HEAD:.gitmodules",
                "--null", "--get-regexp", "^submodule\\..*\\.(path|url)$"], { timeoutMs: INSPECT_TIMEOUT_MS });
        } catch {
            return [];
        }
        const entries = new Map();
        for (const item of String(out).split("\0")) {
            const newline = item.indexOf("\n");
            const match = newline > 0 ? /^submodule\.(.+)\.(path|url)$/.exec(item.slice(0, newline)) : null;
            if (!match) continue;
            const entry = entries.get(match[1]) ?? { name: match[1] };
            entry[match[2]] = item.slice(newline + 1);
            entries.set(match[1], entry);
        }
        return [...entries.values()];
    }

    async function isLive(entry) {
        if (now() - entry.time > entryTtlMs) return false;
        try { return Boolean(await isWorkerAlive(entry.workerNodeId)); } catch { return true; }
    }

    async function liveEntries(checkout) {
        const entries = leases.get(checkout);
        if (!entries) return [];
        const live = [];
        for (const entry of entries.values()) if (await isLive(entry)) live.push(entry);
        return live;
    }

    async function ensureMirror(repo, config = repoConfig(repo), { timeoutMs } = {}) {
        const mirror = mirrorPath(repo);
        if (trustedRepositories.has(repo)) {
            await verifyPreparedMirror(repo, config);
            return mirror;
        }
        if (fs.existsSync(mirror)) return mirror;
        return withMirror(repo, async () => {
            // Made by a call that held the mirror first.
            if (fs.existsSync(mirror)) return mirror;
            fs.mkdirSync(path.dirname(mirror), { recursive: true });
            await runGit(["init", "-q", "--bare", mirror]);
            for (const [key, value] of [
                ["remote.origin.url", config.upstream ?? config.remote],
                ["remote.origin.fetch", MIRROR_FETCH_REFS[0]],
                ["gc.auto", "0"],
                ["maintenance.auto", "false"],
                ["gc.pruneExpire", "never"],
            ]) await runGit(["-C", mirror, "config", key, value]);
            await runGit(["-C", mirror, "config", "--add", "remote.origin.fetch", MIRROR_FETCH_REFS[1]]);
            await fetchMirror(mirror, { timeoutMs });
            await packMirrorRefs(repo, mirror);
            await followUpstreamHead(mirror, { timeoutMs });
            return mirror;
        });
    }

    /**
     * Points the mirror's HEAD at the upstream's default branch. `git init`
     * names its own default (often master); a clone of a mirror whose HEAD
     * names a missing branch checks out nothing.
     */
    async function followUpstreamHead(mirror, { timeoutMs } = {}) {
        const symref = await runGit(["-C", mirror, "ls-remote", "--symref", "origin", "HEAD"], { env: networkGitEnv(), timeoutMs }).catch(() => "");
        const match = /^ref:\s+(refs\/heads\/\S+)\s+HEAD/m.exec(symref);
        if (match) await runGit(["-C", mirror, "symbolic-ref", "HEAD", match[1]]);
    }

    async function defaultBranch(repo) {
        const mirror = mirrorPath(repo);
        const ref = await runGit(["-C", mirror, "symbolic-ref", "-q", "HEAD"], { timeoutMs: INSPECT_TIMEOUT_MS });
        if (!ref.startsWith("refs/heads/")) throw new Error("mirror HEAD is not a branch");
        const commit = await runGit(["-C", mirror, "rev-parse", "--verify", `${ref}^{commit}`], { timeoutMs: INSPECT_TIMEOUT_MS });
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit)) throw new Error("mirror HEAD has no commit");
        return ref.slice("refs/heads/".length);
    }

    async function verifyPreparedMirror(repo, config) {
        if (!segmentsAreReal(root, `repos/${repo}.git`, { withGit: false })) {
            throw new ServiceError(409, "REPO_NOT_PREPARED", "prepared mirror must exist as a plain directory");
        }
        try {
            const mirror = mirrorPath(repo);
            const git = (args) => runGit(["-C", mirror, ...args], { timeoutMs: INSPECT_TIMEOUT_MS });
            if (await git(["rev-parse", "--is-bare-repository"]) !== "true") throw new Error("not bare");
            if (await git(["config", "--get-all", "remote.origin.url"]) !== config.upstream) throw new Error("origin mismatch");
            // Including the key keeps a runner's stdout.trim() from hiding
            // leading whitespace in the first refspec.
            const fetchValues = await git(["config", "--null", "--get-regexp", "^remote\\.origin\\.fetch$"]);
            const fetchRefs = new Set(fetchValues.split("\0").slice(0, -1)
                .map((entry) => entry.startsWith("remote.origin.fetch\n") ? entry.slice("remote.origin.fetch\n".length) : ""));
            if (!fetchValues.endsWith("\0") || fetchRefs.size !== MIRROR_FETCH_REFS.length
                || MIRROR_FETCH_REFS.some((ref) => !fetchRefs.has(ref))) throw new Error("fetch refspec mismatch");
            return await defaultBranch(repo);
        } catch {
            throw new ServiceError(409, "REPO_NOT_PREPARED", "mirror must be bare, have the exact upstream origin, ordinary heads/tags fetch refspecs and a symbolic HEAD resolving to a commit");
        }
    }

    const runtimeRepoCount = () => new Set([
        ...Object.entries(repos).filter(([, config]) => config.registeredAt !== undefined).map(([name]) => name),
        ...trustedRepositories.keys(), ...registering.keys(), ...adopting.keys(),
    ]).size;

    function adoptPreparedRepository(name, definition) {
        try {
            repositoryName(name);
            const config = preparedDefinition(definition);
            if (!stateFile) throw new ServiceError(409, "STATE_REQUIRED", "prepared repository adoption requires stateFile");
            if (isGateway(config) && !publicBase) throw new ServiceError(400, "BAD_REQUEST", "a gateway repository needs publicUrl: its clones push to this service");
            const conflict = () => new ServiceError(409, "REPO_EXISTS", `repository "${name}" conflicts with an existing or pending definition`);
            const pending = adopting.get(name);
            if (pending) {
                if (!sameConfig(pending.config, config)) throw conflict();
                return pending.done;
            }
            const existing = repos[name];
            if (registering.has(name) || pendingRebinds.has(name) || pendingGatewayChanges.has(name)
                || (Object.hasOwn(repos, name) && !sameConfig(existing, config))) throw conflict();
            const identities = [
                ...Object.entries(repos),
                ...[...adopting].map(([alias, entry]) => [alias, entry.config]),
                ...[...registering].map(([alias, entry]) => [alias, { upstream: entry.upstream }]),
            ];
            if (identities.some(([alias, entry]) => alias !== name
                && (alias.toLowerCase() === name.toLowerCase() || entry.remote === config.remote
                    || (entry.upstream ?? entry.remote) === config.upstream))) throw conflict();
            const saved = trustedRepositories.get(name);
            if (saved) return Promise.resolve({ repo: name, defaultBranch: saved.defaultBranch });
            if (runtimeRepoCount() >= registerMax) throw new ServiceError(409, "REGISTER_FULL", "runtime repository catalog is full");
            const done = Promise.resolve().then(async () => {
                const branch = await verifyPreparedMirror(name, config);
                const next = new Map(trustedRepositories);
                next.set(name, { definition: config, defaultBranch: branch });
                persist({ trusted: next });
                trustedRepositories.set(name, next.get(name));
                repos[name] = config;
                return { repo: name, defaultBranch: branch };
            }).finally(() => adopting.delete(name));
            adopting.set(name, { config, done });
            return done;
        } catch (error) {
            return Promise.reject(error);
        }
    }

    /**
     * Credential rebind, in two phases around the embedding application's own
     * configuration update: begin records the rebind in the state file, the
     * caller then changes its configuration, and commit writes the new
     * definition and switches the live configuration (or abort drops the
     * record). A restart in between settles the record from the startup
     * configuration.
     */
    function rebindTarget(name, request, fields) {
        repositoryName(name);
        const bad = (message) => new ServiceError(400, "BAD_REQUEST", message);
        if (!dataFields(request, fields)) throw bad("rebind request contains unknown fields or is not a plain object");
        for (const field of fields) {
            const value = request[field];
            if ((value !== undefined || field === "credentialKey") && (typeof value !== "string" || !CREDENTIAL_KEY.test(value))) {
                throw bad(`${field} must be an opaque credential reference, not a credential`);
            }
        }
        if (!Object.hasOwn(repos, name)) throw new ServiceError(404, "REPO_UNKNOWN", `repo "${name}" is not served here`);
        // Startup configuration doesn't validate credentialKey; a record the next start can't load must never be written.
        if (repos[name].sandbox || typeof repos[name].credentialKey !== "string" || !CREDENTIAL_KEY.test(repos[name].credentialKey)) {
            throw new ServiceError(409, "REPO_NO_CREDENTIAL", `repository "${name}" has no opaque credential reference to rebind`);
        }
        if (!stateFile) throw new ServiceError(409, "STATE_REQUIRED", "a credential rebind requires stateFile");
        return request.credentialKey;
    }
    const withoutRebind = (name) => {
        const rest = new Map(pendingRebinds);
        rest.delete(name);
        return rest;
    };
    const notPending = (name) => new ServiceError(409, "REBIND_NOT_PENDING", `repository "${name}" has no matching credential rebind in progress`);

    async function beginCredentialRebind(name, request) {
        const credentialKey = rebindTarget(name, request, ["credentialKey", "expectedCredentialKey"]);
        const current = repos[name].credentialKey;
        const pending = pendingRebinds.get(name);
        if (pending) {
            // An exact retry joins the recorded rebind; another target waits for it.
            if (pending.to === credentialKey && [undefined, pending.from].includes(request.expectedCredentialKey)) {
                return { repo: name, from: pending.from, to: pending.to, pending: true };
            }
            throw new ServiceError(409, "REPO_BUSY", `repository "${name}" has another credential rebind in progress`);
        }
        if (adopting.has(name) || registering.has(name) || pendingGatewayChanges.has(name)) {
            throw new ServiceError(409, "REPO_BUSY", `repository "${name}" is being changed; ask again shortly`);
        }
        if (request.expectedCredentialKey !== undefined && current !== request.expectedCredentialKey) {
            throw new ServiceError(409, "REPO_CHANGED", `repository "${name}" no longer uses the expected credential reference`);
        }
        if (current === credentialKey) return { repo: name, from: current, to: credentialKey, pending: false };
        const intent = { from: current, to: credentialKey };
        persist({ rebinds: new Map(pendingRebinds).set(name, intent) });
        pendingRebinds.set(name, intent);
        emit("repo.credential_rebind_begun", { repo: name });
        return { repo: name, ...intent, pending: true };
    }

    async function commitCredentialRebind(name, request) {
        const credentialKey = rebindTarget(name, request, ["credentialKey"]);
        const current = repos[name];
        const pending = pendingRebinds.get(name);
        if (!pending) {
            if (current.credentialKey === credentialKey) return { repo: name, credentialKey, changed: false };
            throw notPending(name);
        }
        if (pending.to !== credentialKey) throw notPending(name);
        const saved = trustedRepositories.get(name);
        const next = { ...current, credentialKey };
        const trusted = saved ? new Map(trustedRepositories).set(name, { ...saved, definition: normalizedConfig(next) }) : trustedRepositories;
        // A repo added at run time is restored from its state record: that record must name the new reference.
        persist({ trusted, rebinds: withoutRebind(name), ...(current.registeredAt !== undefined ? { registered: [name, next] } : {}) });
        if (saved) trustedRepositories.set(name, trusted.get(name));
        pendingRebinds.delete(name);
        repos[name] = next;
        emit("repo.credential_rebound", { repo: name });
        return { repo: name, credentialKey, changed: true };
    }

    async function abortCredentialRebind(name, request) {
        const credentialKey = rebindTarget(name, request, ["credentialKey"]);
        const pending = pendingRebinds.get(name);
        if (!pending) return { repo: name, aborted: false };
        if (pending.to !== credentialKey) throw notPending(name);
        persist({ rebinds: withoutRebind(name) });
        pendingRebinds.delete(name);
        emit("repo.credential_rebind_aborted", { repo: name });
        return { repo: name, aborted: true };
    }

    /**
     * Gateway settings change (the entry's `gateway` flag and `prTargets`), in
     * the same two phases as a credential rebind around the embedding
     * application's own configuration update; a restart in between settles
     * the record from the startup configuration, or from its own record for
     * a repo added at run time. The request is the target settings:
     * { gateway, prTargets? }.
     */
    function gatewayChangeTarget(name, request) {
        repositoryName(name);
        const bad = (message) => new ServiceError(400, "BAD_REQUEST", message);
        if (!dataFields(request, ["gateway", "prTargets"])) throw bad("gateway settings request contains unknown fields or is not a plain object");
        if (typeof request.gateway !== "boolean") throw bad("gateway must be true or false");
        let prTargets;
        if (request.prTargets !== undefined) {
            try { prTargets = parsePrTargets(request.prTargets); } catch (error) { throw bad(error.message); }
        }
        if (!Object.hasOwn(repos, name)) throw new ServiceError(404, "REPO_UNKNOWN", `repo "${name}" is not served here`);
        // A repo added without the gateway has a sandbox remote too; one added in gateway mode has a real upstream.
        if (repos[name].sandbox) throw new ServiceError(409, "REPO_SANDBOX", `repository "${name}" has a sandbox remote, which never pushes upstream`);
        if (request.gateway && !publicBase) throw bad("a gateway repository needs publicUrl: its clones push to this service");
        if (!request.gateway && gatewayAll) {
            throw new ServiceError(409, "GATEWAY_FOR_ALL", "the push gateway is on for every repository (REPO_SERVICE_GATEWAY=on); an entry cannot leave it");
        }
        // Off the gateway a repo's clones push with upstream tokens, which this service then gives none of.
        if (!request.gateway && !upstreamTokens) {
            throw new ServiceError(409, "UPSTREAM_TOKENS_OFF",
                `turn repository tokens on first (REPO_SERVICE_UPSTREAM_TOKENS): off the gateway, the clones of "${name}" would get no token to push with`);
        }
        if (!stateFile) throw new ServiceError(409, "STATE_REQUIRED", "a gateway settings change requires stateFile");
        return { gateway: request.gateway, ...(prTargets ? { prTargets } : {}) };
    }
    const withoutGatewayChange = (name) => {
        const rest = new Map(pendingGatewayChanges);
        rest.delete(name);
        return rest;
    };
    const changeNotPending = (name) => new ServiceError(409, "CHANGE_NOT_PENDING", `repository "${name}" has no matching gateway settings change in progress`);

    async function beginGatewayChange(name, request) {
        const to = gatewayChangeTarget(name, request);
        const from = gatewaySettings(repos[name]);
        const pending = pendingGatewayChanges.get(name);
        if (pending) {
            // An exact retry joins the recorded change; another target waits for it.
            if (sameSettings(pending.to, to)) return { repo: name, from: pending.from, to: pending.to, pending: true };
            throw new ServiceError(409, "REPO_BUSY", `repository "${name}" has another gateway settings change in progress`);
        }
        if (adopting.has(name) || registering.has(name) || pendingRebinds.has(name)) {
            throw new ServiceError(409, "REPO_BUSY", `repository "${name}" is being changed; ask again shortly`);
        }
        if (sameSettings(from, to)) return { repo: name, from, to, pending: false };
        const change = { from, to };
        persist({ changes: new Map(pendingGatewayChanges).set(name, change) });
        pendingGatewayChanges.set(name, change);
        emit("repo.gateway_change_begun", { repo: name, gateway: to.gateway });
        return { repo: name, from, to, pending: true };
    }

    async function commitGatewayChange(name, request) {
        const to = gatewayChangeTarget(name, request);
        const current = repos[name];
        const pending = pendingGatewayChanges.get(name);
        if (!pending) {
            if (sameSettings(gatewaySettings(current), to)) return { repo: name, ...to, changed: false };
            throw changeNotPending(name);
        }
        if (!sameSettings(pending.to, to)) throw changeNotPending(name);
        const saved = trustedRepositories.get(name);
        const added = current.registeredAt !== undefined;
        const next = added ? addedWithGatewaySettings(current, to) : withGatewaySettings(current, to);
        const trusted = saved ? new Map(trustedRepositories).set(name, { ...saved, definition: next }) : trustedRepositories;
        // A repo added at run time is restored from its state record: the same snapshot names its new settings.
        persist({ trusted, changes: withoutGatewayChange(name), ...(added ? { registered: [name, next] } : {}) });
        if (saved) trustedRepositories.set(name, trusted.get(name));
        pendingGatewayChanges.delete(name);
        repos[name] = next;
        // The change names the targets now; a default branch still to be read for them (settlePrTargets) is not.
        pendingPrTargets.delete(name);
        // The gateway repository is set up again at its next use; a repo leaving
        // the gateway takes its push tokens with it.
        ensuredGateways.delete(name);
        if (!isGateway(next)) {
            for (const [key, entry] of pushTokens) if (entry.repo === name) pushTokens.delete(key);
        }
        emit("repo.gateway_changed", { repo: name, gateway: to.gateway });
        return { repo: name, ...to, changed: true };
    }

    async function abortGatewayChange(name, request) {
        const to = gatewayChangeTarget(name, request);
        const pending = pendingGatewayChanges.get(name);
        if (!pending) return { repo: name, aborted: false };
        if (!sameSettings(pending.to, to)) throw changeNotPending(name);
        persist({ changes: withoutGatewayChange(name) });
        pendingGatewayChanges.delete(name);
        emit("repo.gateway_change_aborted", { repo: name });
        return { repo: name, aborted: true };
    }

    /**
     * One operation per checkout at a time. Two makes of one clone share the
     * work: the second waits, then finds the clone. Anything else while a
     * checkout is busy is refused with CLONE_BUSY.
     */
    async function exclusive(checkout, kind, fn) {
        const current = busy.get(checkout);
        if (current) {
            if (kind === "make" && current.kind === "make") {
                await current.done;
                return exclusive(checkout, kind, fn);
            }
            throw new ServiceError(409, "CLONE_BUSY", `${checkout} is being ${current.kind === "remove" ? "removed" : "made"}; ask again shortly`);
        }
        let finish;
        busy.set(checkout, { kind, done: new Promise((resolve) => { finish = resolve; }) });
        try {
            return await fn();
        } finally {
            busy.delete(checkout);
            finish();
        }
    }

    /** Clones the mirror into the checkout, as the session uid. The caller keeps the record. */
    async function makeClone(repo, checkout) {
        const config = repoConfig(repo);
        const gateway = isGateway(config);
        const target = path.join(root, checkout);
        if (fs.existsSync(target)) throw new ServiceError(409, "CHECKOUT_EXISTS", `${checkout} exists but is not a clone this service made`);
        const mirror = await ensureMirror(repo);
        if (gateway) await readyGateway(repo);
        // sessions/<tree> belongs to the session uid, so the clone step (as that uid) can write in it.
        if (options.cloneUid === undefined) fs.mkdirSync(path.dirname(target), { recursive: true });
        else await cloneCommand("mkdir", ["-p", path.dirname(target)]);
        // A symlinked sessions/ or sessions/<tree> would put the clone somewhere else.
        if (!segmentsAreReal(root, path.posix.dirname(checkout), { withGit: false })) {
            throw new ServiceError(409, "CHECKOUT_UNSAFE", `${path.posix.dirname(checkout)} is not a plain folder`);
        }
        try {
            // The clone runs as the session uid, but the mirror belongs to the
            // service. Git refuses to read a repository another uid owns
            // ("dubious ownership"), and a -c before `clone` does not reach
            // the upload-pack that reads the mirror. So the exception is given
            // to that upload-pack only, and names only this mirror.
            const uploadPack = `git -c ${shellQuote(`safe.directory=${mirror}`)} upload-pack`;
            // --config applies before the checkout and stays in the clone, so the
            // agent's own switches and status use it too.
            await cloneGit([
                "clone", "-q", "--shared",
                "--config", `checkout.workers=${checkoutWorkers}`,
                "--config", "core.untrackedCache=true",
                `--upload-pack=${uploadPack}`, mirror, target,
            ]);
            // Relative alternates keep the clone valid at the same path on every pod.
            const objectsDir = path.join(target, ".git", "objects");
            const alternatesFile = path.join(objectsDir, "info", "alternates");
            const alternates = `${path.relative(objectsDir, path.join(mirror, "objects"))}\n`;
            if (cloneFsUid === undefined) fs.writeFileSync(alternatesFile, alternates);
            else await cloneCommand("tee", ["--", alternatesFile], { input: alternates });
            // A gateway clone's origin, for fetch and push, is this service.
            await cloneGit(["-C", target, "remote", "set-url", "origin", gateway ? gatewayUrl(repo) : config.remote]);
            if (options.credentialHelper) {
                // An empty helper first clears every inherited one, URL-scoped
                // ones from a shared HOME included; then only this clone's helper.
                await cloneGit(["-C", target, "config", "credential.helper", ""]);
                await cloneGit(["-C", target, "config", "--add", "credential.helper", options.credentialHelper]);
                await cloneGit(["-C", target, "config", "credential.useHttpPath", "true"]);
            }
            const credentialHash = gateway ? digest(await writeCloneCredential(checkout)).toString("hex") : undefined;
            return { target, credentialHash };
        } catch (error) {
            // A half-made clone would refuse every later try (CHECKOUT_EXISTS),
            // and a restore runs without anyone to clean up. The tree folder
            // was checked above, so this removes no link's target.
            await removeCheckout(target).catch(() => undefined);
            throw error;
        }
    }

    /**
     * Points a clone's origin (or, with `gitDir`, a submodule's) at `url`, as
     * the clone's uid. The session may have renamed or removed origin, so the
     * remote is written whole rather than changed.
     */
    async function setOrigin(checkout, url, { gitDir } = {}) {
        const where = gitDir ? ["--git-dir", gitDir] : ["-C", path.join(root, checkout)];
        await cloneGit([...where, "config", "--replace-all", "remote.origin.url", url]);
        await cloneGit([...where, "config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    }

    /** A .gitmodules URL as git resolves it in a clone of `parentConfig`'s repo: a relative one names a repository next to the parent's. */
    function submoduleUrl(url, parentConfig) {
        if (!/^\.\.?\//.test(url)) return url;
        try { return new URL(url, `${parentConfig.remote.replace(/\/+$/, "")}/`).href; } catch { return null; }
    }

    /** The child clones under `checkout`, at any depth, whose repo is no longer a gateway repo, or no longer served. */
    const childrenToMove = (checkout) => [...childClones].filter(([cloneId, child]) => cloneId.startsWith(`${checkout}/`)
        && !(Object.hasOwn(repos, child.repo) && isGateway(repos[child.repo])));

    /**
     * Moves a clone's submodule child clones whose repo left the gateway back
     * to the repository, as the clone's uid: the submodule's origin, its
     * by-url rewrites (they sent its own submodules' URLs to the gateway), and
     * its parent's submodule.<name>.url. A submodule of a submodule (a child
     * registered with a child's credential) moves the same way. Then the
     * child's record goes, and its credential with it. A child whose git
     * directory the service cannot use (none, or a link) loses its record
     * only; one whose configuration cannot be written keeps it for the next
     * try.
     */
    async function moveChildren(checkout, record, children) {
        // Each clone's git directory, relative to the root: the session clone's .git, then
        // .git/modules/<name> inside its parent's, the name from the parent's .gitmodules at its HEAD.
        const records = new Map(childClones);
        const located = new Map([[checkout, { gitDir: `${checkout}/.git`, repo: record.repo }]]);
        const gitmodules = new Map();
        const locate = async (cloneId) => {
            if (located.has(cloneId)) return located.get(cloneId);
            const child = records.get(cloneId);
            const parent = child ? await locate(child.parent) : null;
            let found = child ? { gitDir: null, parent, repo: child.repo } : null;
            if (child && parent?.gitDir) {
                if (!gitmodules.has(parent.gitDir)) gitmodules.set(parent.gitDir, await submodulesAt(null, { gitDir: parent.gitDir }));
                const entry = gitmodules.get(parent.gitDir).find((candidate) => candidate.path === child.path);
                const name = entry?.name;
                const usable = typeof name === "string" && !/[\\\u0000-\u001f]/.test(name)
                    && name.split("/").every((segment) => segment && segment !== "." && segment !== "..")
                    && segmentsAreReal(root, `${parent.gitDir}/modules/${name}`, { withGit: false });
                found = { gitDir: usable ? `${parent.gitDir}/modules/${name}` : null, name, entry, parent, repo: child.repo };
            }
            located.set(cloneId, found);
            return found;
        };
        const absolute = (relative) => path.join(root, ...relative.split("/"));
        for (const [cloneId, child] of children) {
            const at = await locate(cloneId);
            const served = Object.hasOwn(repos, child.repo) && !repos[child.repo].sandbox ? repos[child.repo] : null;
            const parentRepo = at?.parent?.repo;
            const url = served?.remote
                ?? (at?.entry?.url && Object.hasOwn(repos, parentRepo) ? submoduleUrl(at.entry.url, repos[parentRepo]) : null);
            const configured = Boolean(url && at?.gitDir);
            try {
                if (configured) {
                    const gitDir = absolute(at.gitDir);
                    await setOrigin(checkout, url, { gitDir });
                    const rewrites = await cloneGit(["--git-dir", gitDir, "config", "--null", "--name-only", "--get-regexp", "^url\\..*\\.insteadof$"]).catch(() => "");
                    for (const key of new Set(String(rewrites).split("\0").filter((key) => key.startsWith(`url.${publicBase}/git/by-url/`)))) {
                        await cloneGit(["--git-dir", gitDir, "config", "--unset-all", key]);
                    }
                    await cloneGit(["--git-dir", absolute(at.parent.gitDir), "config", `submodule.${at.name}.url`, url]);
                }
                const next = new Map(childClones);
                next.delete(cloneId);
                persist({ children: next });
                childClones = next;
                revokePushTokens(cloneId);
                emit("clone.migrated", { checkout: cloneId, repo: child.repo, gateway: false, ...(configured ? {} : { configured: false }) });
            } catch (error) {
                emit("clone.migrate_failed", { checkout: cloneId, repo: child.repo, gateway: false, message: error instanceof ServiceError ? error.message : gitSaid(error) });
            }
        }
    }

    /**
     * Brings a clone in line with its repo's gateway setting, at a lease, as
     * the clone's uid. A gateway repo's clone made before the repo moved to
     * the gateway gets a credential and the gateway as origin; a clone of a
     * repo that left the gateway gets the repository back as origin and
     * loses its credential; so do its submodules' child clones whose repo
     * left (moveChildren). Concurrent leases share one move; a failed move
     * is logged and tried again at the next lease. Null when there is nothing
     * to do.
     */
    function migrateClone(checkout, record) {
        const config = Object.hasOwn(repos, record.repo) ? repos[record.repo] : null;
        const onGateway = isGateway(config);
        const moveClone = Boolean(config) && !config.sandbox && onGateway !== Boolean(record.credentialHash);
        const children = childrenToMove(checkout);
        if (!moveClone && children.length === 0) return null;
        let pending = migrations.get(checkout);
        if (pending) return pending;
        pending = (async () => {
            if (!segmentsAreReal(root, checkout)) throw new ServiceError(409, "CHECKOUT_UNSAFE", `${checkout} or its .git is not a plain folder`);
            if (children.length > 0) await moveChildren(checkout, record, children);
            if (!moveClone) return;
            let credentialHash;
            if (onGateway) {
                await readyGateway(record.repo);
                credentialHash = digest(await writeCloneCredential(checkout)).toString("hex");
            }
            await setOrigin(checkout, onGateway ? gatewayUrl(record.repo) : config.remote);
            // The clone may have gone, been made again or been swapped for a link meanwhile.
            if (clones.get(checkout) !== record || !segmentsAreReal(root, checkout)) {
                throw new ServiceError(409, "CLONE_CHANGED", `${checkout} changed while it moved`);
            }
            if (credentialHash) record.credentialHash = credentialHash;
            else delete record.credentialHash;
            persist();
            emit("clone.migrated", { checkout, repo: record.repo, gateway: onGateway });
        })().catch((error) => {
            emit("clone.migrate_failed", { checkout, repo: record.repo, gateway: onGateway, message: error instanceof ServiceError ? error.message : gitSaid(error) });
        }).finally(() => migrations.delete(checkout));
        migrations.set(checkout, pending);
        return pending;
    }

    /**
     * The record of a clone just made. After a removal it remembers who used
     * the old clone, so each of them is told once (tellAboutPrevious).
     * `tell` picks those sessions: all of them after a restore; all but the
     * caller when a session made the clone itself and saw the answer.
     */
    function recordNewClone(rootSessionId, repo, checkout, removal, tell, credentialHash) {
        const record = { rootSessionId, repo, createdAt: now(), lastUsedAt: now(), users: [], ...(credentialHash ? { credentialHash } : {}) };
        if (removal && !removal.recreatedAt) {
            removal.recreatedAt = now();
            record.previous = { removal: publicRemoval(removal), pending: (removal.users ?? []).filter(tell), told: {} };
        }
        clones.set(checkout, record);
        // A new credential: tokens given for an earlier one stop working.
        revokePushTokens(checkout);
        persist();
        return record;
    }

    /**
     * The removal a session has to hear about: on its first attach for a
     * turn after the clone was made again, and again only for a retry of that
     * same turn. A check (set_session_workspace, spawn_agent) tells no one:
     * the turn after it does.
     */
    function tellAboutPrevious(record, sessionId, turnIndex, purpose) {
        const previous = record.previous;
        if (!previous || purpose === "check") return null;
        const turn = Number.isInteger(turnIndex) ? turnIndex : null;
        if (previous.pending.includes(sessionId)) {
            previous.pending = previous.pending.filter((id) => id !== sessionId);
            previous.told[sessionId] = turn;
            return previous.removal;
        }
        if (turn !== null && Object.hasOwn(previous.told, sessionId) && previous.told[sessionId] === turn) return previous.removal;
        return null;
    }

    /**
     * The settings a git directory for a status of a clone of `repo` needs,
     * from the repo's mirror (the service's own, made on the same volume): what
     * git found the file system can do, and the object format.
     */
    async function statusConfig(repo) {
        let out = "";
        try {
            out = await runGit(["config", "--file", path.join(mirrorPath(repo), "config"), "--null", "--get-regexp",
                "^core\\.(filemode|symlinks|ignorecase|precomposeunicode)$|^extensions\\.objectformat$"], { timeoutMs: INSPECT_TIMEOUT_MS });
        } catch { /* git's defaults */ }
        const core = [];
        let objectFormat = null;
        for (const item of String(out).split("\0")) {
            const [key, value] = [item.slice(0, item.indexOf("\n")), item.slice(item.indexOf("\n") + 1)];
            if (key === "extensions.objectformat" && /^sha(?:1|256)$/.test(value)) objectFormat = value;
            else if (key.startsWith("core.") && /^(?:true|false)$/.test(value)) core.push(`\t${key.slice("core.".length)} = ${value}\n`);
        }
        // An object format needs repository format 1.
        return `[core]\n\trepositoryformatversion = ${objectFormat ? 1 : 0}\n\tbare = false\n${core.join("")}`
            + (objectFormat ? `[extensions]\n\tobjectformat = ${objectFormat}\n` : "");
    }

    /**
     * Whether a clone holds changes no commit has: git status of the clone's
     * work tree, index and objects against a git directory the service makes
     * for it, outside the exports. The clone's own git directory has the
     * session's configuration and info/attributes, which can name commands
     * (a filter, a file system monitor) and change while git reads them; this
     * one has a HEAD at `head` and a configuration of the service's own.
     */
    async function cloneIsDirty(target, repo, head) {
        const config = await statusConfig(repo);
        const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-service-status-"));
        try {
            for (const dir of ["objects", "refs"]) fs.mkdirSync(path.join(gitDir, dir));
            fs.writeFileSync(path.join(gitDir, "HEAD"), head ? `${head}\n` : "ref: refs/heads/unborn\n");
            fs.writeFileSync(path.join(gitDir, "config"), config);
            // The clone's uid reads it; only the service writes it.
            for (const dir of ["", "objects", "refs"]) fs.chmodSync(path.join(gitDir, dir), 0o755);
            for (const file of ["HEAD", "config"]) fs.chmodSync(path.join(gitDir, file), 0o644);
            // --no-optional-locks: looking must not rewrite the index. Submodules are not looked into.
            const out = await cloneGit(["-c", "safe.directory=*", "-c", "core.fsmonitor=false", "--no-optional-locks",
                "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=all"], {
                timeoutMs: INSPECT_TIMEOUT_MS,
                env: {
                    GIT_DIR: gitDir,
                    GIT_WORK_TREE: target,
                    GIT_INDEX_FILE: path.join(target, ".git", "index"),
                    GIT_OBJECT_DIRECTORY: path.join(target, ".git", "objects"),
                    GIT_ATTR_NOSYSTEM: "1",
                },
            });
            return out.length > 0;
        } finally {
            fs.rmSync(gitDir, { recursive: true, force: true });
        }
    }

    /**
     * What a clone held when it was removed: its branch, its commit, and work
     * that no remote has. Git runs as the session uid, never as root, and the
     * status that finds uncommitted work reads none of the clone's own
     * configuration (cloneIsDirty). Each fact that cannot be read is left out
     * and noted in inspectError; the removal goes ahead.
     */
    async function inspectClone(target, repo) {
        const git = (args) => cloneGit(["-C", target, ...args], { timeoutMs: INSPECT_TIMEOUT_MS });
        const facts = { branch: null, head: null };
        const errors = [];
        facts.branch = (await git(["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => "")) || null;
        facts.head = (await git(["rev-parse", "-q", "--verify", "HEAD^{commit}"]).catch(() => "")) || null;
        try {
            facts.dirty = await cloneIsDirty(target, repo, facts.head);
        } catch (error) { errors.push(`status: ${String(error?.stderr || error?.message || error).trim().slice(0, 200)}`); }
        try {
            facts.unpushedCommits = Number(await git(["rev-list", "--count", "--branches", "--not", "--remotes"]));
        } catch (error) { errors.push(`unpushed: ${String(error?.message ?? error).slice(0, 200)}`); }
        return errors.length > 0 ? { ...facts, inspectError: errors.join("; ") } : facts;
    }

    function pruneRemovals() {
        const kept = removals.filter((removal) => now() - removal.removedAt <= removalRecordMs).slice(-10_000);
        const changed = kept.length !== removals.length;
        removals = kept;
        return changed;
    }

    /**
     * Removes a clone: refused while a lease entry is live or through a link.
     * Leaves a removal record and a `clone.removed` log line.
     * `reason`: "idle" (idle cleanup; a session of the tree gets it back by
     * attaching) or "request" (DELETE /v1/clones; it stays removed).
     */
    function removeClone(checkout, { reason, idleFor }) {
        if (recoveringLocks.has(checkout)) throw new ServiceError(409, "CLONE_BUSY", `${checkout} is recovering stale Git locks`);
        return exclusive(checkout, "remove", async () => {
            // A move that started first (at a token request, which holds no lease) finishes before anything goes.
            await migrations.get(checkout);
            const record = clones.get(checkout);
            if (!record) throw new ServiceError(404, "CLONE_UNKNOWN", `no clone ${checkout}`);
            const live = await liveEntries(checkout);
            if (live.length > 0) {
                throw new ServiceError(409, "CHECKOUT_IN_USE", `${checkout} has ${live.length} live lease entr${live.length === 1 ? "y" : "ies"}`);
            }
            const target = path.join(root, checkout);
            const exists = fs.existsSync(target);
            if (exists && !segmentsAreReal(root, checkout)) {
                throw new ServiceError(409, "CHECKOUT_UNSAFE", `${checkout} or its .git is not a plain folder; refusing to delete through a link`);
            }
            const facts = exists ? await inspectClone(target, record.repo) : { inspectError: "the folder was already gone" };
            await removeCheckout(target);
            // The tree's folder goes with its last clone. rmdir removes only an
            // empty folder, and segmentsAreReal above checked it is no link.
            if (cloneFsUid === undefined) {
                try {
                    fs.rmdirSync(path.dirname(target));
                } catch (error) {
                    if (error?.code !== "ENOTEMPTY" && error?.code !== "EEXIST" && error?.code !== "ENOENT") throw error;
                }
            } else {
                await cloneCommand("rmdir", ["--", path.dirname(target)]).catch(() => undefined);
            }
            const removal = {
                checkout,
                rootSessionId: record.rootSessionId,
                repo: record.repo,
                reason,
                createdAt: record.createdAt,
                lastUsedAt: record.lastUsedAt,
                removedAt: now(),
                ...(idleFor !== undefined ? { idleHours: idleHours(idleFor) } : {}),
                ...facts,
                users: record.users ?? [],
            };
            clones.delete(checkout);
            leases.delete(checkout);
            // Its submodules' child clones went with it, and so do the push tokens given to any of them.
            for (const cloneId of [...childClones.keys()]) if (cloneId.startsWith(`${checkout}/`)) childClones.delete(cloneId);
            revokePushTokens(checkout);
            removals.push(removal);
            pruneRemovals();
            persist();
            emit("clone.removed", publicRemoval(removal));
            return removal;
        });
    }

    /** One idle pass: removes every clone that no session has used for idleCloneMs. */
    async function removeIdleClones() {
        const removed = [];
        if (!(idleCloneMs > 0)) return removed;
        for (const [checkout, record] of [...clones]) {
            if (busy.has(checkout)) continue;
            const idleFor = now() - (record.lastUsedAt ?? record.createdAt ?? now());
            if (idleFor < idleCloneMs) continue;
            if ((await liveEntries(checkout)).length > 0) continue;
            try {
                removed.push(publicRemoval(await removeClone(checkout, { reason: "idle", idleFor })));
            } catch (error) {
                emit("clone.remove_failed", {
                    checkout, rootSessionId: record.rootSessionId, repo: record.repo, reason: "idle",
                    code: error?.code ?? "INTERNAL", message: String(error?.message ?? error),
                });
            }
        }
        if (pruneRemovals()) persist();
        return removed;
    }

    /** A served repo as GET /v1/repos shows it. */
    const describeRepo = (name, config) => ({
        repo: name,
        upstream: config?.upstream ?? config?.remote ?? null,
        sandbox: Boolean(config?.sandbox),
        defaultBranch: null,
        added: config?.registeredAt !== undefined,
        ...(config?.registeredAt !== undefined ? { addedAt: iso(config.registeredAt) } : {}),
        ...(isGateway(config) ? { gateway: true } : {}),
    });

    /** Gateway-mode adds stop once the repo volume is registerVolumePercent full. */
    function checkVolume() {
        if (registerVolumePercent >= 100) return;
        let stats;
        try { stats = statfs(root); } catch (error) {
            emit("repo.volume_unknown", { message: String(error?.message ?? error) });
            return;
        }
        const used = Number(stats.blocks) - Number(stats.bfree);
        const total = used + Number(stats.bavail);
        const percent = total > 0 ? (used / total) * 100 : 0;
        if (percent >= registerVolumePercent) {
            throw new ServiceError(409, "REGISTER_VOLUME_FULL",
                `the repo volume is ${Math.floor(percent)}% full; repos are not added from ${registerVolumePercent}%`);
        }
    }

    /** A first-use repo's name: the URL's last segment made safe, with a short hash of the URL when that name is taken. */
    function firstUseName(href) {
        const base = repoNameFromUrl(href).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").replace(/[.-]+$/, "").slice(0, 100) || "repo";
        const taken = [...Object.keys(repos), ...registering.keys(), ...adopting.keys()].map((name) => name.toLowerCase());
        if (SEGMENT.test(base) && !RESERVED_REPO.test(base) && !taken.includes(base.toLowerCase())) return base;
        return `${base}-${createHash("sha256").update(canonicalRepoUrl(href)?.key ?? href).digest("hex").slice(0, 8)}`;
    }

    /** A URL a repo may be added from, as the service keeps it: no password, query or fragment, and no user name. */
    function registerUrl(upstream) {
        let url;
        try { url = new URL(String(upstream ?? "").trim()); } catch {
            throw new ServiceError(400, "BAD_REQUEST", "upstream must be the repo's clone URL, for example https://github.com/<owner>/<repo>.git");
        }
        if (url.password) throw new ServiceError(400, "BAD_REQUEST", "the URL must not carry a password or token; the service uses its own git credentials");
        if (url.search || url.hash) throw new ServiceError(400, "BAD_REQUEST", "the URL must not have a query or a fragment");
        // Azure DevOps clone URLs carry the organization as user name; it is not a credential.
        url.username = "";
        return url.href;
    }

    /**
     * Adds a repo (POST /v1/repos, a clone of a repo not served yet, or a
     * gateway's first use). Returns { answer } when the repo is already
     * served, else { repo, upstream, done }: `done` settles when the mirror
     * and the repo's remote are ready and the repo is served. With the
     * gateway on, the repo pushes through the gateway; otherwise it gets a
     * sandbox remote. It adopts what registerAdopt lists, and in gateway mode
     * registerPrTargets gives it its pull request targets.
     */
    function registerRepo({ upstream, name }, { firstUse = false } = {}) {
        if (registerPrefixes.length === 0) {
            throw new ServiceError(403, "REGISTER_DISABLED", "adding repos is off here: only the deployment's repos are served");
        }
        const href = registerUrl(upstream);
        // Azure DevOps names ignore case; a submodule's URL may spell them differently.
        const allowed = (prefix) => href.startsWith(prefix)
            || (firstUse && href.toLowerCase().startsWith("https://dev.azure.com/") && href.toLowerCase().startsWith(prefix.toLowerCase()));
        if (!registerPrefixes.some(allowed)) {
            throw new ServiceError(403, "REGISTER_NOT_ALLOWED", `repos can be added only from ${registerPrefixes.join(", ")}`);
        }
        const repo = name === undefined || name === null || name === "" ? (firstUse ? firstUseName(href) : repoNameFromUrl(href)) : String(name);
        if (!SEGMENT.test(repo) || RESERVED_REPO.test(repo) || repo.endsWith(".")) {
            throw new ServiceError(400, "BAD_REQUEST", `"${repo}" cannot be a repo name: use letters, digits, ".", "_" and "-"; pass name`);
        }
        const served = Object.entries(repos).find(([, config]) => repoUrlKey(config?.upstream ?? config?.remote) === repoUrlKey(href));
        if (served) return { answer: { ...describeRepo(...served), status: "served" } };
        if (Object.hasOwn(repos, repo)) {
            throw new ServiceError(409, "REPO_EXISTS", `repo "${repo}" is already served from ${describeRepo(repo, repos[repo]).upstream}; pass another name`);
        }
        if (adopting.has(repo) || [...adopting.values()].some((entry) => entry.config.upstream === href || entry.config.remote === href)) {
            throw new ServiceError(409, "REPO_EXISTS", "repository conflicts with a pending prepared repository");
        }
        const pending = registering.get(repo);
        if (pending) {
            if (repoUrlKey(pending.upstream) !== repoUrlKey(href)) {
                throw new ServiceError(409, "REPO_EXISTS", `repo "${repo}" is being added from ${pending.upstream}; pass another name`);
            }
            return { repo, upstream: pending.upstream, done: pending.done };
        }
        if (runtimeRepoCount() >= registerMax) {
            throw new ServiceError(409, "REGISTER_FULL", `${registerMax} repos have been added already; an operator must remove one first`);
        }
        // Gateway mode: the repo's clones push through the gateway, with the deployment's credential reference.
        const gatewayAdd = gatewayAll;
        if (gatewayAdd) checkVolume();
        const config = gatewayAdd
            ? {
                remote: href, upstream: href, sandbox: false, gateway: true,
                ...(options.registerCredentialKey !== undefined ? { credentialKey: options.registerCredentialKey } : {}),
                ...(registerAdopt ? { adopt: { ...registerAdopt } } : {}),
                registeredAt: now(),
            }
            : {
                upstream: href, sandbox: true, remote: `${publicBase}/git/${repo}.git`,
                ...(registerAdopt ? { adopt: { ...registerAdopt } } : {}), registeredAt: now(),
            };
        const done = (async () => {
            const mirror = mirrorPath(repo);
            const remoteDir = gatewayAdd ? gateways().gatewayPath(repo) : sandboxRemotes().sandboxPath(repo);
            let madeMirror = false;
            let madeRemote = false;
            try {
                if (fs.existsSync(mirror)) {
                    // Left from an earlier run: reused only when it mirrors the same URL.
                    const origin = await runGit(["-C", mirror, "config", "--get", "remote.origin.url"]).catch(() => "");
                    if (repoUrlKey(origin) !== repoUrlKey(href)) {
                        throw new ServiceError(409, "REPO_EXISTS", `${path.relative(root, mirror)} exists and mirrors another URL; pass another name`);
                    }
                    await withMirror(repo, async () => {
                        await fetchMirror(mirror, { timeoutMs: registerTimeoutMs });
                        await packMirrorRefs(repo, mirror);
                        await followUpstreamHead(mirror, { timeoutMs: registerTimeoutMs });
                    });
                } else {
                    madeMirror = true;
                    await ensureMirror(repo, config, { timeoutMs: registerTimeoutMs });
                }
                if (gatewayAdd && registerPrTargets) {
                    const branch = await defaultBranch(repo).catch(() => null);
                    if (!branch) throw new ServiceError(409, "REPO_NO_DEFAULT_BRANCH", `${href} has no default branch for its pull requests to target`);
                    config.prTargets = [branch];
                }
                madeRemote = !fs.existsSync(remoteDir);
                if (gatewayAdd) {
                    await gateways().ensure(repo, mirror);
                } else {
                    await sandboxRemotes().ensure(repo, mirror);
                    await sandboxRemotes().syncFromMirror(repo, mirror);
                }
            } catch (error) {
                // A half-made mirror would be taken as ready by the next try.
                if (madeMirror) await fs.promises.rm(mirror, { recursive: true, force: true }).catch(() => undefined);
                if (madeRemote) await fs.promises.rm(remoteDir, { recursive: true, force: true }).catch(() => undefined);
                if (error instanceof ServiceError) throw error;
                throw new ServiceError(502, "REPO_FETCH_FAILED", `could not mirror ${href}: ${gitSaid(error)}`);
            }
            persist({ registered: [repo, config] });
            repos[repo] = config;
            if (gatewayAdd) ensuredGateways.set(repo, Promise.resolve(remoteDir));
            return describeRepo(repo, config);
        })();
        registering.set(repo, { upstream: href, startedAt: now(), done });
        registerFailures.delete(repo);
        emit("repo.add_started", { repo, upstream: href });
        done.then(
            () => emit("repo.added", { repo, upstream: href }),
            (error) => {
                registerFailures.set(repo, { upstream: href, code: error?.code ?? "INTERNAL", message: String(error?.message ?? error), failedAt: now() });
                emit("repo.add_failed", { repo, upstream: href, code: error?.code ?? "INTERNAL", message: String(error?.message ?? error) });
            },
        ).finally(() => registering.delete(repo));
        return { repo, upstream: href, done };
    }

    /**
     * Waits up to registerWaitMs for the add of `repo` (`done`) and returns
     * the name; a failed add rejects. A first mirror that takes longer is
     * REPO_PREPARING, and asking again joins the same add.
     */
    async function addedInTime(repo, done) {
        let timer;
        const settled = await Promise.race([
            done.then(() => true),
            new Promise((resolve) => { timer = setTimeout(() => resolve(false), registerWaitMs); timer.unref?.(); }),
        ]).finally(() => clearTimeout(timer));
        if (!settled) throw new ServiceError(409, "REPO_PREPARING", `"${repo}" is being mirrored; retry shortly`);
        return repo;
    }

    /**
     * The repo POST /v1/clones clones when it names an upstream: `repo` when
     * that serves the URL; the repo that serves the URL under another name;
     * else `repo` added from the URL as POST /v1/repos adds it (registerRepo:
     * its prefixes, cap and joining of an add in progress), once its first
     * mirror is ready. A `repo` served or being added from another URL is a
     * conflict, and nothing is added.
     */
    async function repoToClone(repo, upstream) {
        if (typeof repo !== "string" || !SEGMENT.test(repo)) {
            throw new ServiceError(400, "BAD_REQUEST", "repo must be a repo name: letters, digits, \".\", \"_\" and \"-\"");
        }
        const href = registerUrl(upstream);
        const servesUrl = (config) => [config?.remote, config?.upstream].some((value) => value !== undefined && sameRepoUrl(value, href));
        const conflict = (message) => new ServiceError(409, "REPO_CONFLICT", `${message}, not ${href}; pass another name`);
        if (Object.hasOwn(repos, repo)) {
            if (servesUrl(repos[repo])) return repo;
            throw conflict(`repo "${repo}" is served from ${describeRepo(repo, repos[repo]).upstream}`);
        }
        const served = Object.entries(repos).find(([, config]) => servesUrl(config));
        if (served) return served[0];
        const pending = registering.get(repo);
        if (pending && !sameRepoUrl(pending.upstream, href)) throw conflict(`repo "${repo}" is being added from ${pending.upstream}`);
        const adding = pending ? [repo, pending] : [...registering].find(([, entry]) => sameRepoUrl(entry.upstream, href));
        if (adding) return addedInTime(adding[0], adding[1].done);
        const started = registerRepo({ upstream, name: repo });
        return started.answer ? started.answer.repo : addedInTime(started.repo, started.done);
    }

    /**
     * An added repo restored without pull request targets while
     * registerPrTargets is set takes its mirror's default branch: at
     * prepare(), or at its next pull request when it could not be read then.
     * A gateway settings change committed meanwhile wins. Returns whether it
     * took them; the caller saves them.
     */
    async function settlePrTargets(repo) {
        const branch = await defaultBranch(repo);
        if (!pendingPrTargets.delete(repo)) return false;
        repos[repo] = { ...repos[repo], prTargets: [branch] };
        return true;
    }

    const handlers = {
        async "GET /v1/repos"() {
            return {
                repos: await Promise.all(Object.entries(repos).map(async ([name, config]) => ({
                    ...describeRepo(name, config),
                    defaultBranch: await defaultBranch(name).catch(() => null),
                }))),
                adding: [...registering].map(([name, entry]) => ({ repo: name, upstream: entry.upstream, startedAt: iso(entry.startedAt) })),
                failed: [...registerFailures].map(([name, entry]) => ({ repo: name, upstream: entry.upstream, code: entry.code, message: entry.message, failedAt: iso(entry.failedAt) })),
                add: registerPrefixes.length > 0
                    ? { allowed: true, prefixes: registerPrefixes, max: registerMax }
                    : { allowed: false },
            };
        },

        async "POST /v1/repos"({ upstream, name }) {
            const started = registerRepo({ upstream, name });
            if (started.answer) return started.answer;
            let timer;
            const outcome = await Promise.race([
                started.done.then((value) => ({ value }), (error) => ({ error })),
                new Promise((resolve) => { timer = setTimeout(() => resolve(null), registerWaitMs); timer.unref?.(); }),
            ]);
            clearTimeout(timer);
            if (!outcome) {
                return {
                    repo: started.repo, upstream: started.upstream, status: "mirroring",
                    message: "the first mirror is still being made; ask again with the same URL to wait for it",
                };
            }
            if (outcome.error) throw outcome.error;
            return { ...outcome.value, status: "added" };
        },

        async "POST /v1/clones"({ rootSessionId, repo, sessionId, upstream }) {
            if (!SEGMENT.test(String(rootSessionId || ""))) throw new ServiceError(400, "BAD_REQUEST", "rootSessionId is required");
            const withUpstream = upstream !== undefined && upstream !== null && upstream !== "";
            // A repo not served yet is added from upstream first; the answer then names the repo cloned.
            if (withUpstream) repo = await repoToClone(repo, upstream);
            repoConfig(repo);
            const checkout = checkoutFolder(rootSessionId, repo);
            const made = await exclusive(checkout, "make", async () => {
                if (clones.has(checkout)) return { created: false };
                const { credentialHash } = await makeClone(repo, checkout);
                const record = recordNewClone(rootSessionId, repo, checkout, latestRemoval(checkout), (id) => id !== sessionId, credentialHash);
                emit("clone.created", {
                    checkout, rootSessionId, repo,
                    ...(typeof sessionId === "string" ? { sessionId } : {}),
                    ...(record.previous ? { previous: record.previous.removal } : {}),
                });
                return { created: true, ...(record.previous ? { previous: record.previous.removal } : {}) };
            });
            return {
                ...(withUpstream ? { repo } : {}),
                workspace: { root: rootName, folder: checkout },
                path: path.join(root, checkout),
                ...made,
                ...(idleCloneMs > 0 ? { removedAfterIdleHours: idleHours(idleCloneMs) } : {}),
            };
        },

        async "POST /v1/clones/restore"({ rootSessionId, repo, sessionId }) {
            if (!SEGMENT.test(String(rootSessionId || ""))) throw new ServiceError(400, "BAD_REQUEST", "rootSessionId is required");
            repoConfig(repo);
            const checkout = checkoutFolder(rootSessionId, repo);
            return exclusive(checkout, "make", async () => {
                const answer = { workspace: { root: rootName, folder: checkout }, path: path.join(root, checkout) };
                if (clones.has(checkout)) return { ...answer, restored: false };
                // Only what idle cleanup removed comes back by itself. A clone
                // removed on request stays removed until a session makes it again.
                const removal = latestRemoval(checkout);
                if (!removal || removal.reason !== "idle" || removal.recreatedAt) {
                    throw new ServiceError(404, "NOT_RESTORABLE", `${checkout} was not removed by idle cleanup`);
                }
                // A restored gateway clone gets a new credential; the old one stops working.
                const { credentialHash } = await makeClone(repo, checkout);
                recordNewClone(rootSessionId, repo, checkout, removal, () => true, credentialHash);
                emit("clone.restored", {
                    checkout, rootSessionId, repo,
                    ...(typeof sessionId === "string" ? { sessionId } : {}),
                    removedAt: iso(removal.removedAt),
                });
                return { ...answer, restored: true };
            });
        },

        async "GET /v1/clones"(_body, query) {
            const tree = query.get("rootSessionId");
            const mine = (record) => !tree || record.rootSessionId === tree;
            const list = [];
            for (const [checkout, record] of clones) {
                if (!mine(record)) continue;
                const { users: _users, previous, createdAt, lastUsedAt, credentialHash: _credentialHash, ...rest } = record;
                const inUse = (await liveEntries(checkout)).length > 0;
                const usedAt = lastUsedAt ?? createdAt;
                list.push({
                    ...rest,
                    workspace: { root: rootName, folder: checkout },
                    createdAt: iso(createdAt),
                    lastUsedAt: iso(usedAt),
                    inUse,
                    // Without a session on it, the clone goes at this time.
                    ...(idleCloneMs > 0 && !inUse ? { removeAfter: iso(usedAt + idleCloneMs) } : {}),
                    ...(previous ? { previous: previous.removal } : {}),
                });
            }
            return {
                clones: list,
                removed: removals.filter(mine).map(publicRemoval),
                ...(idleCloneMs > 0 ? { removedAfterIdleHours: idleHours(idleCloneMs) } : {}),
            };
        },

        async "DELETE /v1/clones"({ rootSessionId, repo }) {
            const removal = await removeClone(checkoutFolder(rootSessionId, repo), { reason: "request" });
            return { deleted: true, removal: publicRemoval(removal) };
        },

        async "POST /v1/leases"({ checkout, sessionId, rootSessionId, workerNodeId, turnIndex, purpose }) {
            if (!parseCheckout(checkout)) throw new ServiceError(400, "BAD_REQUEST", "checkout must be sessions/<rootSessionId>/<repo>");
            const retryAttach = () => ({ ok: false, code: "WORKSPACE_ATTACH_FAILED", message: `${checkout} changed while attaching`, retryAfterMs: 30_000 });
            if (recoveringLocks.has(checkout)) return retryAttach();
            const inProgress = busy.get(checkout);
            if (inProgress) {
                return {
                    ok: false, code: "WORKSPACE_ATTACH_FAILED",
                    message: `${checkout} is being ${inProgress.kind === "remove" ? "removed" : "made"}`,
                    retryAfterMs: 30_000,
                };
            }
            const record = clones.get(checkout);
            if (!record) return { ok: false, code: "WORKSPACE_FOLDER_MISSING", message: `${checkout} is not a session clone` };
            // A clone belongs to one session tree until cleanup deletes it,
            // whether or not the tree holds a live entry (section 5.3).
            if (record.rootSessionId !== rootSessionId) {
                return { ok: false, code: "WORKSPACE_IN_USE", message: `${checkout} belongs to session tree ${record.rootSessionId}` };
            }
            const entries = leases.get(checkout) ?? new Map();
            const states = [];
            for (const entry of entries.values()) states.push({ entry, live: await isLive(entry) });
            // The liveness lookups may have let a removal start: it must not
            // delete the clone under the entry this call is about to add.
            if (busy.has(checkout) || clones.get(checkout) !== record || recoveringLocks.has(checkout)) return retryAttach();
            if (cloneFsUid !== undefined && ((leases.has(checkout) && leases.get(checkout) !== entries)
                || states.length !== entries.size || states.some(({ entry }) => entries.get(entry.sessionId) !== entry))) return retryAttach();
            const dead = states.filter((s) => !s.live).map((s) => s.entry);
            const anyLive = states.some((s) => s.live);
            let removedLocks = [];
            // Lock files are removed only when no live entry remains: a live
            // entry may belong to a git command still running (K15, test R5).
            if (dead.length > 0 && !anyLive && segmentsAreReal(root, checkout)) {
                const target = path.join(root, checkout);
                if (cloneFsUid === undefined) removedLocks = removeStaleGitLocks(target);
                else {
                    recoveringLocks.add(checkout);
                    try {
                        const out = await cloneCommand(process.execPath, ["--input-type=module", "-e",
                            `import { removeStaleGitLocks } from ${JSON.stringify(import.meta.url)};
                             console.log(JSON.stringify(removeStaleGitLocks(process.argv[1])));`, target]);
                        removedLocks = JSON.parse(out);
                    } finally {
                        recoveringLocks.delete(checkout);
                    }
                }
            }
            for (const entry of dead) entries.delete(entry.sessionId);
            entries.set(sessionId, { sessionId, rootSessionId, workerNodeId, turnIndex, time: now() });
            leases.set(checkout, entries);
            record.lastUsedAt = now();
            record.users = [...(record.users ?? []).filter((id) => id !== sessionId), sessionId].slice(-MAX_CLONE_USERS);
            const recreated = tellAboutPrevious(record, sessionId, turnIndex, purpose);
            persist();
            // A clone made before its repo moved onto or off the gateway follows it now, under the new lease.
            await migrateClone(checkout, record);
            return {
                ok: true,
                adopt: repos[record.repo]?.adopt ?? null,
                ...(removedLocks.length ? { removedLocks } : {}),
                // The clone was made again after a removal, and this session used the old one.
                ...(recreated ? { recreated } : {}),
            };
        },

        async "DELETE /v1/leases"({ checkout, sessionId, workerNodeId, turnIndex }) {
            if (recoveringLocks.has(checkout)) return { deleted: false, reason: "checkout is recovering stale Git locks" };
            const entries = leases.get(checkout);
            const entry = entries?.get(sessionId);
            if (!entry) return { deleted: false };
            // A release can arrive late, after the session attached on
            // another worker, or again on this one in a newer turn. It must
            // not delete that newer entry: without a live entry, cleanup and
            // stale-lock removal would run under a working session.
            if (workerNodeId !== undefined && entry.workerNodeId !== workerNodeId) {
                return { deleted: false, reason: "another worker holds the entry" };
            }
            if (Number.isInteger(turnIndex) && Number.isInteger(entry.turnIndex) && entry.turnIndex > turnIndex) {
                return { deleted: false, reason: "a newer turn holds the entry" };
            }
            entries.delete(sessionId);
            if (entries.size === 0) leases.delete(checkout);
            // A release is a use: the idle time counts from when the session left.
            const record = clones.get(checkout);
            if (record) record.lastUsedAt = now();
            persist();
            return { deleted: true };
        },

        async "POST /v1/mirrors/fetch"({ repo }, _query, req) {
            requireAdmin(req);
            repoConfig(repo);
            const mirror = await ensureMirror(repo);
            await withMirror(repo, async () => {
                await fetchMirror(mirror);
                await packMirrorRefs(repo, mirror);
            });
            return { fetched: true };
        },

        async "POST /v1/maintenance"({ repo, operation }, _query, req) {
            requireAdmin(req);
            repoConfig(repo);
            if (!Object.hasOwn(MAINTENANCE_OPERATIONS, String(operation))) {
                throw new ServiceError(400, "MAINTENANCE_UNKNOWN", `unknown maintenance operation "${operation}"; use one of ${Object.keys(MAINTENANCE_OPERATIONS).join(", ")}`);
            }
            await withMirror(repo, () => runGit(["-C", mirrorPath(repo), ...MAINTENANCE_OPERATIONS[operation]]));
            return { ran: operation };
        },

        async "POST /v1/token"({ protocol, host, path: repoPath, cloneCredential }) {
            // Only a configured remote gets a token, so a push to any other
            // host cannot carry one out (section 5.4).
            const asked = `${protocol}://${host}/${String(repoPath || "").replace(/^\/+/, "")}`.replace(/\.git$/, "");
            // A gateway remote (this service): a push token bound to the asking clone, never an upstream token.
            const viaGateway = publicBase && gatewayActive() ? gatewayRepoAsked(asked) : null;
            if (viaGateway) return issuePushToken(viaGateway.repo, cloneCredential);
            // A clone whose repo left the gateway still names the gateway, whether or not any gateway repo is left.
            const rest = publicBase ? gatewayPathAsked(asked) : null;
            if (rest !== null && leftGateway(rest)) return moveLeftClone(rest, cloneCredential);
            const match = Object.entries(repos).find(([, config]) => {
                try {
                    const url = new URL(config.remote);
                    return `${url.protocol.replace(/:$/, "")}://${url.host}/${url.pathname.replace(/^\/+/, "")}`.replace(/\.git$/, "") === asked;
                } catch { return false; }
            });
            if (!match) return {};
            if (match[1].sandbox) return { username: "x-token", password: mintSandboxToken() };
            if (isGateway(match[1])) {
                // A clone made before its repo moved to the gateway still names the repository itself until its next lease.
                throw new ServiceError(403, "GATEWAY_REMOTE_REQUIRED",
                    `"${match[0]}" now pushes through the repo service gateway; this clone's origin still names the repository itself. The clone moves to the gateway when a session next attaches to it (its next turn); if it does not, restore or recreate the session clone.`);
            }
            if (!upstreamTokens) {
                throw new ServiceError(403, "UPSTREAM_TOKENS_OFF", `this repo service gives out no upstream tokens, so "${match[0]}" cannot be pushed to directly`);
            }
            if (!options.mintToken) return {};
            const token = await options.mintToken({ repo: match[0], url: match[1].remote, config: normalizedConfig(match[1]) });
            return token ? { username: "x-token", password: token } : {};
        },

        async "POST /v1/clones/submodules"({ cloneCredential, path: submodulePath }) {
            const parent = cloneByCredential(cloneCredential);
            if (!parent || !isGateway(repos[parent.record.repo])) {
                throw new ServiceError(403, "CLONE_CREDENTIAL_INVALID", "submodules need the credential of a gateway clone");
            }
            if (typeof submodulePath !== "string" || submodulePath.length > 1024 || /[\u0000-\u001f\u007f\\]/.test(submodulePath)
                || path.posix.isAbsolute(submodulePath) || path.posix.normalize(submodulePath) !== submodulePath
                || submodulePath.split("/").some((segment) => !segment || segment === "." || segment === ".." || segment.toLowerCase() === ".git")) {
                throw new ServiceError(400, "BAD_REQUEST", "path must be the submodule's path in the clone, relative and without \"..\"");
            }
            if (!segmentsAreReal(root, parent.cloneId, { withGit: false })) {
                throw new ServiceError(409, "CHECKOUT_UNSAFE", `${parent.cloneId} is not a plain folder`);
            }
            const entry = (await submodulesAt(parent.cloneId)).find((candidate) => candidate.path === submodulePath);
            if (!entry?.url) throw new ServiceError(404, "SUBMODULE_UNKNOWN", `${submodulePath} is not a submodule in .gitmodules at the clone's HEAD`);
            // A relative URL names a repository next to the parent's own, as git resolves it.
            const absolute = submoduleUrl(entry.url, repos[parent.record.repo]);
            const identity = absolute ? canonicalRepoUrl(absolute) : null;
            let resolved = identity ? resolveRepository(identity, { start: true }) : null;
            if (resolved?.preparing) resolved = { repo: await addedInTime(resolved.preparing, resolved.done) };
            if (!resolved || !isGateway(repos[resolved.repo])) {
                throw new ServiceError(404, "SUBMODULE_NOT_SERVED", `${entry.url} is not a repository this gateway serves`);
            }
            const repo = resolved.repo;
            await readyGateway(repo);
            const cloneId = `${parent.cloneId}/${submodulePath}`;
            const secret = randomBytes(32).toString("base64url");
            const record = {
                rootSessionId: parent.record.rootSessionId, repo, parent: parent.cloneId, path: submodulePath,
                credentialHash: digest(secret).toString("hex"), createdAt: now(),
            };
            const children = new Map(childClones).set(cloneId, record);
            persist({ children });
            childClones = children;
            revokePushTokens(cloneId);
            emit("clone.submodule_registered", { cloneId, rootSessionId: record.rootSessionId, repo, parent: parent.cloneId, path: submodulePath });
            // Any session can clone any served repo already: the credential adds no reach, only its own push tokens.
            // The submodule clones from `url`, whatever form .gitmodules gives (a relative one would name the parent's gateway).
            return { cloneId, repo, name: entry.name, credential: secret, url: gatewayUrl(repo), rewrites: gatewayRewrites() };
        },

        /**
         * Fetches one branch from the repository now, into the mirror and the
         * gateway repository, for a branch someone else pushed since the last
         * refresh: the clone's next fetch has it. Any session can clone any
         * served repo, and a refresh fetches every branch, so this adds no reach.
         */
        async "POST /v1/branches/fetch"(body) {
            if (!dataFields(body, ["cloneCredential", "branch"])) throw new ServiceError(400, "BAD_REQUEST", "a branch fetch takes only cloneCredential and branch");
            const clone = cloneByCredential(body.cloneCredential);
            const config = clone ? repos[clone.record.repo] : undefined;
            if (!clone || !isGateway(config)) throw new ServiceError(403, "CLONE_CREDENTIAL_INVALID", "fetching a branch needs the credential of a gateway clone");
            const branch = branchName(body.branch);
            if (!branch) throw new ServiceError(400, "BAD_REQUEST", "branch must be a branch name, for example fix/topic or refs/heads/fix/topic");
            const repo = clone.record.repo;
            const ref = `refs/heads/${branch}`;
            const key = `${repo}\n${ref}`;
            // Each fetch reaches the repository with the deployment's identity: every clone has a budget, a missing
            // branch is answered from memory for a while, and only so many fetches run at once.
            spendCloneRequest("fetch", clone.cloneId);
            if ((missingBranches.get(key) ?? 0) > now()) throw new ServiceError(404, "BRANCH_NOT_FOUND", `the repository has no branch ${branch}`);
            // The same branch asked for twice at once is fetched once.
            const running = branchFetches.get(key);
            if (running) return running;
            if (branchFetchesRunning >= BRANCH_FETCH_CONCURRENCY) {
                throw tooManyRequests("TOO_BUSY", `the repo service is fetching ${BRANCH_FETCH_CONCURRENCY} branches for sessions already`, 5);
            }
            branchFetchesRunning += 1;
            const fetched = (async () => {
                await readyGateway(repo);
                let tip;
                try { tip = await readUpstreamRef(repo, config, ref); } catch (error) {
                    emit("gateway.upstream_read_failed", { repo, ref, message: gitSaid(error) });
                    throw new ServiceError(502, "UPSTREAM_UNAVAILABLE", `could not read ${ref} from the upstream; try again shortly`);
                }
                if (!tip) {
                    for (const [entry, until] of missingBranches) if (until <= now()) missingBranches.delete(entry);
                    missingBranches.set(key, now() + BRANCH_MISS_TTL_MS);
                    throw new ServiceError(404, "BRANCH_NOT_FOUND", `the repository has no branch ${branch}`);
                }
                // Not while a push of the same branch is forwarded or receive-pack still takes it (its lock lasts
                // until receive-pack exits): receive-pack's own update of the gateway's ref expects the old value.
                if (!await withRefLock(key, () => refetchBranch(repo, ref))) {
                    throw new ServiceError(502, "UPSTREAM_UNAVAILABLE", `could not fetch ${ref} from the upstream; try again shortly`);
                }
                const sha = await runGit(["-C", gateways().gatewayPath(repo), "rev-parse", "--verify", `${ref}^{commit}`], { timeoutMs: INSPECT_TIMEOUT_MS });
                emit("gateway.branch_fetched", { repo, ref, sha, cloneId: clone.cloneId, rootSessionId: clone.record.rootSessionId });
                return { repo, branch, sha };
            })().finally(() => {
                branchFetchesRunning -= 1;
                branchFetches.delete(key);
            });
            branchFetches.set(key, fetched);
            return fetched;
        },

        async "POST /v1/pull-requests"(body) {
            const fields = ["cloneCredential", "sourceRef", "targetRef", "title", "description", "isDraft", "autoComplete", "workItemIds", "requestedBy"];
            if (!dataFields(body, fields)) throw new ServiceError(400, "BAD_REQUEST", `a pull request takes only ${fields.join(", ")}`);
            const clone = cloneByCredential(body.cloneCredential);
            let config = clone ? repos[clone.record.repo] : undefined;
            if (!clone || !isGateway(config)) throw new ServiceError(403, "CLONE_CREDENTIAL_INVALID", "pull requests need the credential of a gateway clone");
            if (!options.createPullRequest) throw new ServiceError(403, "PULL_REQUESTS_DISABLED", "this repo service opens no pull requests");
            const repo = clone.record.repo;
            if (pendingPrTargets.has(repo)) {
                // Its targets are its default branch, which prepare() could not read: without them, no pull request.
                const took = await settlePrTargets(repo).catch(() => {
                    throw new ServiceError(409, "REPO_NO_DEFAULT_BRANCH", "the repo's default branch, which its pull requests target, cannot be read now; try again shortly");
                });
                if (took) persist();
                config = repos[repo];
            }
            const bad = (message) => new ServiceError(400, "BAD_REQUEST", message);
            const source = branchName(body.sourceRef);
            if (!source) throw bad("sourceRef must be a branch, for example refs/heads/agent/topic");
            const title = typeof body.title === "string" ? body.title.trim() : "";
            if (!title || title.length > 400) throw bad("title must be 1 to 400 characters");
            if (body.description !== undefined && typeof body.description !== "string") throw bad("description must be text");
            if (body.isDraft !== undefined && typeof body.isDraft !== "boolean") throw bad("isDraft must be true or false");
            if (body.autoComplete !== undefined && typeof body.autoComplete !== "boolean") throw bad("autoComplete must be true or false");
            if (body.workItemIds !== undefined && (!Array.isArray(body.workItemIds) || body.workItemIds.length > 50
                || !body.workItemIds.every((id) => Number.isSafeInteger(id) && id > 0))) {
                throw bad("workItemIds must be up to 50 positive whole numbers");
            }
            if (body.requestedBy !== undefined && (typeof body.requestedBy !== "string" || !body.requestedBy.trim()
                || body.requestedBy.length > 256 || /[\u0000-\u001f\u007f]/.test(body.requestedBy))) {
                throw bad("requestedBy must be one line of at most 256 characters");
            }
            const requestedBy = body.requestedBy?.trim();
            const footer = `---\nOpened through the repo service push gateway for session ${clone.record.rootSessionId}`
                + `${requestedBy ? `, requested by ${requestedBy}` : ""}.`;
            // The footer counts: the description the provider gets stays within MAX_PR_DESCRIPTION.
            const description = body.description ? `${body.description}\n\n${footer}` : footer;
            if (description.length > MAX_PR_DESCRIPTION) {
                throw bad(`description must be at most ${MAX_PR_DESCRIPTION - footer.length - 2} characters: the gateway adds ${footer.length + 2} for its footer`);
            }
            const sourceRef = `refs/heads/${source}`;
            // The source must be this clone's own push through the gateway (and, below, still the upstream's tip).
            const forwarded = latestForward(repo, sourceRef);
            if (!forwarded || forwarded.cloneId !== clone.cloneId) {
                throw new ServiceError(403, "PR_SOURCE_NOT_PUSHED", `${sourceRef} was not pushed through the gateway by this clone`);
            }
            // Any branch the repository has (checked below), or one of the entry's prTargets when it lists them;
            // none named: the repo's default branch.
            const named = body.targetRef !== undefined && body.targetRef !== null && body.targetRef !== "";
            let target;
            if (named) {
                target = branchName(body.targetRef);
                if (!target) throw bad("targetRef must be a branch, for example refs/heads/main");
            } else {
                target = await defaultBranchName(repo).catch(() => null);
                if (!target) throw new ServiceError(400, "PR_TARGET_REQUIRED", "the repo's default branch cannot be read now: name targetRef");
            }
            if (config.prTargets && !config.prTargets.includes(target)) {
                throw named
                    ? new ServiceError(400, "PR_TARGET_NOT_ALLOWED", `pull requests from this clone may target ${config.prTargets.join(", ")}`)
                    : new ServiceError(400, "PR_TARGET_REQUIRED", `the default branch ${target} takes no pull requests here: name targetRef, one of ${config.prTargets.join(", ")}`);
            }
            if (target === source) throw bad("targetRef must be another branch than sourceRef");
            const targetRef = `refs/heads/${target}`;
            const key = `${repo}\n${sourceRef}\n${targetRef}`;
            // Reading the remote and the hook reach the repository with the deployment's identity: a budget per clone.
            spendCloneRequest("pull-request", clone.cloneId);
            // The same pull request asked for twice at once is asked of the upstream once.
            const running = pullRequestsInFlight.get(key);
            if (running) return running;
            const created = (async () => {
                let tips;
                try { tips = await readUpstreamRefs(repo, config, [sourceRef, targetRef]); } catch (error) {
                    emit("gateway.upstream_read_failed", { repo, ref: sourceRef, message: gitSaid(error) });
                    throw new ServiceError(502, "UPSTREAM_UNAVAILABLE", `could not read ${sourceRef} from the upstream; try again shortly`);
                }
                if (tips.get(sourceRef) !== forwarded.sha) {
                    throw new ServiceError(403, "PR_SOURCE_MOVED", `the upstream's ${sourceRef} is no longer the commit this clone pushed`);
                }
                if (!tips.has(targetRef)) throw new ServiceError(404, "PR_TARGET_NOT_FOUND", `the repository has no branch ${target}`);
                let answer;
                try {
                    answer = await options.createPullRequest({
                        repo, url: config.remote, config: normalizedConfig(config), sourceRef, targetRef, title, description,
                        isDraft: body.isDraft === true, autoComplete: body.autoComplete === true, workItemIds: body.workItemIds ?? [],
                        cloneId: clone.cloneId, rootSessionId: clone.record.rootSessionId,
                        ...(requestedBy ? { requestedBy } : {}),
                    });
                } catch (error) {
                    // The hook's own words, which may describe the provider's request, go to the log only.
                    emit("gateway.pull_request_failed", { repo, sourceRef, targetRef, message: String(error?.message ?? error).slice(0, 500) });
                    throw new ServiceError(502, "PR_CREATE_FAILED", "the pull request could not be opened; try again shortly");
                }
                if (!answer || !["number", "string"].includes(typeof answer.pullRequestId) || typeof answer.url !== "string") {
                    throw new ServiceError(502, "PR_CREATE_FAILED", "the pull request hook gave no pull request");
                }
                emit("gateway.pull_request", {
                    repo, sourceRef, targetRef, pullRequestId: answer.pullRequestId, cloneId: clone.cloneId,
                    rootSessionId: clone.record.rootSessionId, existing: answer.existing === true, autoComplete: body.autoComplete === true,
                });
                return {
                    pullRequestId: answer.pullRequestId, url: answer.url, createdBy: answer.createdBy ?? null, targetRef,
                    ...(answer.existing === true ? { existing: true } : {}),
                };
            })().finally(() => pullRequestsInFlight.delete(key));
            pullRequestsInFlight.set(key, created);
            return created;
        },
    };

    /**
     * Runs `work` for every repo. A configured repo's error stops the pass;
     * an added repo's is logged, so one gone or unreachable added repo
     * neither keeps the service from starting nor holds back the others.
     */
    async function eachRepo(pass, work) {
        for (const [repo, config] of Object.entries(repos)) {
            try {
                await work(repo, config);
            } catch (error) {
                if (config?.registeredAt === undefined) throw error;
                emit("repo.pass_failed", { pass, repo, message: String(error?.message ?? error) });
            }
        }
    }

    /**
     * Mirrors every repo and makes its sandbox repository. At start, before
     * the first clone asks. Each gateway repository is set up in the
     * background (setUpGateway), and once they all have been, the forwards a
     * restart cut short are settled, in the background too: a large gateway
     * repository can take minutes, while the service already takes requests,
     * and each use of a repo waits for its own. prepared() waits for both.
     */
    async function prepare() {
        const setUps = [];
        await eachRepo("prepare", async (repo, config) => {
            const existed = fs.existsSync(mirrorPath(repo));
            const mirror = await ensureMirror(repo);
            if (existed && !trustedRepositories.has(repo)) await followUpstreamHead(mirror);
            if (config?.sandbox) {
                await sandboxRemotes().ensure(repo, mirror);
                await sandboxRemotes().syncFromMirror(repo, mirror);
            }
            if (isGateway(config)) setUps.push(setUpGateway(repo));
            // Restored without pull request targets: registerPrTargets, now that the mirror's HEAD follows the upstream's.
            if (pendingPrTargets.has(repo) && await settlePrTargets(repo)) tookSettings = true;
        });
        if (tookSettings) {
            tookSettings = false;
            persist();
        }
        inBackground(Promise.all(setUps).then(() => reconcileGatewayIntents()).catch((error) => {
            emit("gateway.intent_reconcile_failed", { message: String(error?.message ?? error).slice(0, 500) });
        }));
    }

    /**
     * Fetches one mirror from its upstream and points its HEAD where the
     * upstream's points (adopted repos too: the gateway refuses pushes to the
     * repo's default branch), then brings its sandbox's protected branches, or
     * its gateway repository's refs and HEAD, up to date, and maintains it
     * when due. All of it holds the mirror (withMirror). A mirror not made
     * yet is left alone.
     */
    function refreshMirror(repo, config) {
        const mirror = mirrorPath(repo);
        return withMirror(repo, async () => {
            if (!fs.existsSync(mirror)) return;
            await fetchMirror(mirror);
            await followUpstreamHead(mirror);
            await packMirrorRefs(repo, mirror);
            if (config?.sandbox) await sandboxRemotes().syncFromMirror(repo, mirror);
            if (isGateway(config)) await gateways().syncFromMirror(repo, mirror);
            await maintainMirror(repo, mirror);
        });
    }

    /** Refreshes every mirror once, one after another (refreshMirror); then settles the gateway intents left. */
    async function refresh() {
        await eachRepo("refresh", (repo, config) => refreshMirror(repo, config));
        await reconcileGatewayIntents();
    }

    /**
     * The background refresh (startRefresh): each mirror on its own schedule.
     * A mirror is refreshed once at a time, and is due again `intervalMs`
     * after its last refresh ended; one not seen before (at start, or added
     * since) is due `intervalMs` after it is first seen. Each tick starts the
     * due mirrors that have waited longest, up to `refreshConcurrency` at once,
     * so a slow mirror holds one slot and never delays the others. A mirror
     * another call holds (an admin fetch or maintenance, its first mirror) is
     * left for a later tick, so no slot waits for it. A refresh's error goes
     * to `onError(repo, config, error)`. Returns the tick's timer.
     */
    function startMirrorRefresh(intervalMs, onError) {
        // repo -> { dueAt, running }
        const schedule = new Map();
        let running = 0;
        const tick = () => {
            const at = now();
            for (const [repo, entry] of schedule) if (!entry.running && !Object.hasOwn(repos, repo)) schedule.delete(repo);
            for (const repo of Object.keys(repos)) if (!schedule.has(repo)) schedule.set(repo, { dueAt: at + intervalMs, running: false });
            const due = [...schedule].filter(([repo, entry]) => !entry.running && entry.dueAt <= at && !mirrorLocks.has(repo))
                .sort(([, left], [, right]) => left.dueAt - right.dueAt);
            for (const [repo, entry] of due.slice(0, Math.max(0, refreshConcurrency - running))) {
                const config = repos[repo];
                entry.running = true;
                running += 1;
                let refreshed;
                try { refreshed = refreshMirror(repo, config); } catch (error) { refreshed = Promise.reject(error); }
                refreshed.catch((error) => {
                    try { onError(repo, config, error); } catch { /* logging never stops the refresh */ }
                }).finally(() => {
                    running -= 1;
                    entry.running = false;
                    entry.dueAt = now() + intervalMs;
                });
            }
        };
        tick();
        const timer = setInterval(tick, Math.min(intervalMs, REFRESH_TICK_MS));
        timer.unref?.();
        return timer;
    }

    const server = http.createServer(async (req, res) => {
        if (gatewayActive()) {
            try {
                if (await gatewayHttp(req, res)) return;
            } catch (error) {
                req.resume();
                emit("gateway.request_failed", { message: String(error?.message ?? error).slice(0, 500) });
                if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
                res.end("push-gateway: the request failed\n");
                return;
            }
        }
        if (leftGatewayHttp(req, res)) return;
        if (sandboxes && sandboxes.handle(req, res)) return;
        const url = new URL(req.url, "http://repo-service");
        const handler = handlers[`${req.method} ${url.pathname}`];
        const reply = (status, body) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
        };
        if (!handler) return reply(404, { error: { code: "NOT_FOUND", message: `${req.method} ${url.pathname}` } });
        try {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const text = Buffer.concat(chunks).toString();
            reply(200, await handler(text ? JSON.parse(text) : {}, url.searchParams, req));
        } catch (error) {
            if (error instanceof ServiceError) {
                const retryAfterSeconds = error.retryAfterSeconds;
                if (retryAfterSeconds) res.setHeader("Retry-After", String(retryAfterSeconds));
                return reply(error.status, { error: { code: error.code, message: error.message, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) } });
            }
            // Anything else (a git failure, with its command line, for one) goes to the log only.
            emit("request.failed", {
                method: req.method, path: url.pathname,
                message: error?.stderr ? gitSaid(error) : String(error?.message ?? error).slice(0, 500),
            });
            reply(500, { error: { code: "INTERNAL", message: "the repo service could not complete the request; its log has the details" } });
        }
    });

    let refreshTimer = null;
    let reconcileTimer = null;
    let idleTimer = null;
    return {
        server,
        prepare,
        /**
         * Resolves once the background work prepare() started has ended: the
         * gateway repositories' set-up, then the settling of the forwards a
         * restart cut short. Never rejects: failures are logged.
         */
        async prepared() {
            await Promise.all([...backgroundWork]);
        },
        refresh,
        adoptPreparedRepository,
        beginCredentialRebind,
        commitCredentialRebind,
        abortCredentialRebind,
        beginGatewayChange,
        commitGatewayChange,
        abortGatewayChange,
        getRepositoryConfig(name) {
            return Object.hasOwn(repos, name) ? normalizedConfig(repos[name]) : null;
        },
        getRepositoryCatalog() {
            return Object.fromEntries(Object.entries(repos).map(([name, config]) => [name, normalizedConfig(config)]));
        },
        /** The repos added at run time (POST /v1/repos, a first clone or a gateway's first use), sorted: no deployment catalog names them. */
        getAddedRepositories() {
            return Object.entries(repos).filter(([, config]) => config?.registeredAt !== undefined).map(([name]) => name).sort();
        },
        removeIdleClones,
        /**
         * Refreshes each mirror every `intervalMs` in the background, on its own schedule and a few at
         * a time (startMirrorRefresh), and settles the gateway intents left on a timer of its own,
         * one pass at a time. Errors are logged, not thrown.
         */
        startRefresh(intervalMs, log = console.error) {
            if (refreshTimer || !(intervalMs > 0)) return;
            const report = (error) => log(`[repo-service] refresh failed: ${error?.message ?? error}`);
            // A configured repo's failure goes to `log`; an added repo's is an event, as in refresh().
            refreshTimer = startMirrorRefresh(intervalMs, (repo, config, error) => {
                if (config?.registeredAt === undefined) report(error);
                else emit("repo.pass_failed", { pass: "refresh", repo, message: String(error?.message ?? error) });
            });
            reconcileTimer = startPassTimer(intervalMs, reconcileGatewayIntents, report);
        },
        /** Runs the idle pass every `intervalMs` in the background, one at a time; off when idleCloneMs is 0. */
        startIdleCleanup(intervalMs = idleCheckIntervalMs(idleCloneMs)) {
            if (idleTimer || !(idleCloneMs > 0) || !(intervalMs > 0)) return;
            idleTimer = startPassTimer(intervalMs, removeIdleClones,
                (error) => emit("clone.idle_pass_failed", { message: String(error?.message ?? error) }));
        },
        /** Test and admin view of the service state. */
        state: () => ({
            clones: Object.fromEntries(clones),
            leases: Object.fromEntries([...leases].map(([checkout, entries]) => [checkout, [...entries.values()]])),
            removals: removals.map((removal) => ({ ...removal })),
            childClones: Object.fromEntries([...childClones].map(([cloneId, record]) => [cloneId, { ...record }])),
            gatewayIntents: [...gatewayIntents.values()].map((intent) => ({ ...intent })),
            gatewayForwards: gatewayForwards.map((record) => ({ ...record })),
        }),
        async listen(port = 0, host = "127.0.0.1") {
            await new Promise((resolve) => server.listen(port, host, resolve));
            const address = server.address();
            return `http://${address.address}:${address.port}`;
        },
        async close() {
            if (refreshTimer) clearInterval(refreshTimer);
            refreshTimer = null;
            if (reconcileTimer) clearInterval(reconcileTimer);
            reconcileTimer = null;
            if (idleTimer) clearInterval(idleTimer);
            idleTimer = null;
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(resolve));
            await hookServer.close();
            // What prepare() left running in the background runs git in the service's folders: it ends first.
            await Promise.all([...backgroundWork]);
        },
    };
}

/**
 * Pod entry point. Environment:
 *   REPO_SERVICE_ROOT        the export root (default /ws/a)
 *   REPO_SERVICE_ROOT_NAME   its name in workspace records (default a)
 *   REPO_SERVICE_REPOS       JSON: { "<repo>": { "remote": "<url>", "upstream"?: "<url>", "sandbox"?: true, "adopt": { ... } } }
 *   REPO_SERVICE_PUBLIC_URL  this service's URL as workers reach it (sandbox remotes need it)
 *   REPO_SERVICE_REFRESH_S   how often each mirror fetches and its sandbox follows it (default 300;
 *                            0 = never): a mirror is due again this long after its last refresh ended
 *   REPO_SERVICE_REFRESH_CONCURRENCY  how many mirrors refresh at once (default 2)
 *   REPO_SERVICE_MAINTENANCE        off: no mirror is maintained after its refresh (default on)
 *   REPO_SERVICE_MAINTENANCE_PACKS  maintain a mirror once it has this many packs (default 16)
 *   REPO_SERVICE_MAINTENANCE_HOURS  maintain a mirror once this many hours have passed since its
 *                            last maintenance, or since the service started (default 24)
 *   REPO_SERVICE_STATE_FILE  service-private state (default /var/lib/repo-service/state.json)
 *   REPO_SERVICE_PORT        default 8080
 *   REPO_SERVICE_HOST        the address to listen on (default 0.0.0.0; a laptop run uses 127.0.0.1)
 *   REPO_SERVICE_CLONE_UID   the session uid for clone creation (default 1000)
 *   REPO_SERVICE_CREDENTIAL_HELPER  the helper command clones set
 *   REPO_SERVICE_IDLE_CLONE_HOURS   remove a clone no session has used for this many hours
 *                            (default 168 = 7 days; 0 = never)
 *   REPO_SERVICE_ADMIN_TOKEN the admin token for mirror fetch and maintenance (never given to workers)
 *   REPO_SERVICE_REGISTER_PREFIXES  comma list of URL prefixes POST /v1/repos may add repos from,
 *                            e.g. "https://github.com/acme/"; unset = adding repos is off.
 *                            Anyone who reaches the port, agents included, can then have the
 *                            service mirror any repo its git credentials read under them.
 *   REPO_SERVICE_REGISTER_MAX       how many repos may be added (default 50)
 *   REPO_SERVICE_CHECKOUT_WORKERS   how many processes write a new clone's files (default 16;
 *                            git's checkout.workers, kept in the clone's config)
 *   REPO_SERVICE_GATEWAY     on: every repo with a real remote pushes through the push gateway,
 *                            and repos added at run time are gateway repos (default off; a repo's
 *                            own "gateway": true turns it on for that repo)
 *   REPO_SERVICE_GATEWAY_BRANCH_PREFIX  a limit on the branches gateway pushes may update, such as
 *                            agent/ (default: none, any branch but the protected ones)
 *   REPO_SERVICE_GATEWAY_FORWARD_TIMEOUT_S  the longest one forward may take (default 600)
 *   REPO_SERVICE_UPSTREAM_TOKENS    off: POST /v1/token gives out no minted upstream token for
 *                            any repo (default on)
 *   REPO_SERVICE_REGISTER_CREDENTIAL_KEY  the credential reference repos added in gateway mode get
 *   REPO_SERVICE_REGISTER_VOLUME_PERCENT  gateway-mode adds stop once the repo volume is this full
 *                            (default 80; 100 = never)
 *   REPO_SERVICE_REGISTER_ADOPT     comma list of what repos added at run time adopt: agents, skills,
 *                            instructions (default: nothing); kept with each added repo
 *   REPO_SERVICE_REGISTER_PR_TARGETS  default-branch: a repo added in gateway mode takes pull requests
 *                            into its default branch only (default: into any branch); kept with it
 * Token minting, the gateway's forwardPush and createPullRequest, and the
 * worker registry are deployment-specific; wire them in a wrapper that
 * calls createRepoService() with mintToken, forwardPush, createPullRequest
 * and isWorkerAlive.
 */
/** REPO_SERVICE_IDLE_CLONE_HOURS in milliseconds: unset = 7 days, 0 = never. */
export function idleCloneMsFromEnv(value) {
    if (value === undefined || String(value).trim() === "") return DEFAULT_IDLE_CLONE_MS;
    const hours = Number(value);
    if (!Number.isFinite(hours) || hours < 0) throw new Error(`REPO_SERVICE_IDLE_CLONE_HOURS must be a number of hours (0 = never), not "${value}"`);
    return Math.round(hours * 60 * 60 * 1000);
}

/** An on/off setting: unset = `fallback`; anything but on or off stops the service. */
export function onOffFromEnv(value, name, fallback) {
    if (value === undefined || String(value).trim() === "") return fallback;
    const setting = String(value).trim().toLowerCase();
    if (setting === "on") return true;
    if (setting === "off") return false;
    throw new Error(`${name} must be on or off, not "${value}"`);
}

export function createRepoServiceFromEnv(env, serviceOptions) {
    // runCloneGit replaces git in session clones for tests only: no deployment entry point passes it on.
    const { runCloneGit: _testsOnly, ...deployment } = serviceOptions ?? {};
    return createRepoService({
        root: env.REPO_SERVICE_ROOT || "/ws/a",
        rootName: env.REPO_SERVICE_ROOT_NAME || "a",
        repos: JSON.parse(env.REPO_SERVICE_REPOS || "{}"),
        stateFile: env.REPO_SERVICE_STATE_FILE || "/var/lib/repo-service/state.json",
        cloneUid: env.REPO_SERVICE_CLONE_UID ? Number(env.REPO_SERVICE_CLONE_UID) : 1000,
        credentialHelper: env.REPO_SERVICE_CREDENTIAL_HELPER || undefined,
        adminToken: env.REPO_SERVICE_ADMIN_TOKEN || undefined,
        publicUrl: env.REPO_SERVICE_PUBLIC_URL || undefined,
        idleCloneMs: idleCloneMsFromEnv(env.REPO_SERVICE_IDLE_CLONE_HOURS),
        registerPrefixes: env.REPO_SERVICE_REGISTER_PREFIXES || undefined,
        registerMax: env.REPO_SERVICE_REGISTER_MAX ? Number(env.REPO_SERVICE_REGISTER_MAX) : undefined,
        checkoutWorkers: env.REPO_SERVICE_CHECKOUT_WORKERS ? Number(env.REPO_SERVICE_CHECKOUT_WORKERS) : undefined,
        gateway: onOffFromEnv(env.REPO_SERVICE_GATEWAY, "REPO_SERVICE_GATEWAY", false),
        gatewayBranchPrefix: env.REPO_SERVICE_GATEWAY_BRANCH_PREFIX || undefined,
        gatewayForwardTimeoutMs: env.REPO_SERVICE_GATEWAY_FORWARD_TIMEOUT_S ? Number(env.REPO_SERVICE_GATEWAY_FORWARD_TIMEOUT_S) * 1000 : undefined,
        upstreamTokens: onOffFromEnv(env.REPO_SERVICE_UPSTREAM_TOKENS, "REPO_SERVICE_UPSTREAM_TOKENS", true),
        registerCredentialKey: env.REPO_SERVICE_REGISTER_CREDENTIAL_KEY || undefined,
        registerVolumePercent: env.REPO_SERVICE_REGISTER_VOLUME_PERCENT ? Number(env.REPO_SERVICE_REGISTER_VOLUME_PERCENT) : undefined,
        registerAdopt: env.REPO_SERVICE_REGISTER_ADOPT ? parseRegisterAdopt(env.REPO_SERVICE_REGISTER_ADOPT, "REPO_SERVICE_REGISTER_ADOPT") : undefined,
        registerPrTargets: parseRegisterPrTargets(env.REPO_SERVICE_REGISTER_PR_TARGETS, "REPO_SERVICE_REGISTER_PR_TARGETS") ?? undefined,
        refreshConcurrency: env.REPO_SERVICE_REFRESH_CONCURRENCY ? Number(env.REPO_SERVICE_REFRESH_CONCURRENCY) : undefined,
        maintenance: onOffFromEnv(env.REPO_SERVICE_MAINTENANCE, "REPO_SERVICE_MAINTENANCE", true),
        maintenancePacks: env.REPO_SERVICE_MAINTENANCE_PACKS ? Number(env.REPO_SERVICE_MAINTENANCE_PACKS) : undefined,
        maintenanceIntervalMs: env.REPO_SERVICE_MAINTENANCE_HOURS ? Number(env.REPO_SERVICE_MAINTENANCE_HOURS) * 60 * 60 * 1000 : undefined,
        ...deployment,
    });
}

export async function startRepoService(env = process.env, service = createRepoServiceFromEnv(env)) {
    // Mirror and sandbox every repo before taking requests: a first clone
    // then finds a ready mirror. Gateway repositories are set up in the
    // background (prepare()), and each use of a repo waits for its own.
    await service.prepare();
    const url = await service.listen(Number(env.REPO_SERVICE_PORT || 8080), env.REPO_SERVICE_HOST || "0.0.0.0");
    service.startRefresh(Number(env.REPO_SERVICE_REFRESH_S ?? 300) * 1000);
    service.startIdleCleanup();
    console.log(`[repo-service] listening at ${url}`);
    return service;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    startRepoService().catch((error) => {
        console.error(error);
        process.exit(1);
    });
}
