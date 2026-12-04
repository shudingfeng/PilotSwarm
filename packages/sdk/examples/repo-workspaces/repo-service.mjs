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
 *   POST   /v1/clones        { rootSessionId, repo, sessionId? }   make a session clone
 *   GET    /v1/clones?rootSessionId=                     list clones, and the removed ones
 *   DELETE /v1/clones        { rootSessionId, repo }     remove one (refused while a lease entry is live)
 *   POST   /v1/clones/restore { rootSessionId, repo, sessionId }  make again a clone that
 *                                                        idle cleanup removed (the provider calls it)
 *   POST   /v1/leases        { checkout, sessionId, rootSessionId, workerNodeId, turnIndex }
 *   DELETE /v1/leases        { checkout, sessionId, workerNodeId, turnIndex }   only the holder's own entry
 *   POST   /v1/mirrors/fetch { repo }                    fetch the mirror from its remote        (admin token)
 *   POST   /v1/maintenance   { repo, operation }         a named maintenance operation           (admin token)
 *   POST   /v1/token         { protocol, host, path }    a token for a served repo's remote only
 *   GET    /v1/repos                                     the repos served here, the ones being
 *                                                        added and the ones that failed to add
 *   POST   /v1/repos         { upstream, name? }         serve one more repo (only with registerPrefixes)
 *   GET/POST /git/<repo>.git/...                         a repo's sandbox remote (git smart HTTP,
 *                                                        token in HTTP Basic auth); only for repos
 *                                                        with `sandbox: true`
 *
 * Worker pods, and so agent shells, can reach this port (section 5.2). The
 * two admin endpoints therefore need the admin token, which workers never
 * get; without one configured they are off.
 *
 * Adding a repo at run time (POST /v1/repos) is off unless the deployment
 * lists the URL prefixes it may come from (`registerPrefixes`). An added repo
 * is mirrored from its URL with this service's own git credentials, and it
 * always gets a sandbox remote: pushes from its clones never reach the URL.
 * Its agents, skills and instructions are not adopted (a repo's files cannot
 * turn adoption on). Added repos are kept in the state file and served again
 * after a restart; the repos from the configuration win a name clash.
 *
 * Idle cleanup (section 5.3): a clone no session has used for `idleCloneMs`
 * (7 days by default) is removed. "Used" means a lease taken or released.
 * Each removal is logged and kept as a removal record: when, why, the last
 * branch and commit, and whether work was left unpushed. When a session of
 * the tree comes back, the provider asks for the clone again (restore); the
 * new clone is fresh, and every session that used the old one is told once.
 * Pushed branches live in the remote, so they outlast the clone.
 *
 * Run on the pod: node repo-service.mjs (configuration from the environment,
 * see startRepoService() at the end). Tests import createRepoService().
 */
import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSandboxRemotes } from "./sandbox-remote.mjs";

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
const REGISTER_PROTOCOLS = new Set(["https:", "http:", "file:"]);
const MIRROR_FETCH_REFS = ["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"];
const ADOPT_FIELDS = ["agents", "skills", "instructions"];
const DEFINITION_FIELDS = ["remote", "upstream", "sandbox", "credentialKey", "adopt"];
const CREDENTIAL_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RESERVED_REPO = /^(?:__proto__|prototype|constructor|con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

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
    };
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
    return normalizedConfig({ ...definition, remote, upstream });
}

function sameConfig(left, right) {
    return JSON.stringify(normalizedConfig(left)) === JSON.stringify(normalizedConfig(right));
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
 * @param {Function} [options.runGit]
 */
export function createRepoService(options) {
    const root = path.resolve(options.root);
    if (options.operateOnClonesAsOwner && (!Number.isInteger(options.cloneUid) || options.cloneUid <= 0)) {
        throw new Error("operateOnClonesAsOwner requires a non-root cloneUid");
    }
    const cloneFsUid = options.operateOnClonesAsOwner ? options.cloneUid : undefined;
    // Worktree-configured Git filters can execute as the clone owner. Do
    // not inherit writer credentials or its system/global Git configuration.
    const cloneFsEnv = cloneFsUid === undefined ? undefined : {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: "/nonexistent",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
    };
    const cloneCommand = (command, args, extra) =>
        runAs(command, args, { ...extra, uid: options.cloneUid, env: cloneFsEnv });
    // Never use service privileges to change a worker-controlled clone path.
    const removeCheckout = (target) => cloneFsUid === undefined
        ? fs.promises.rm(target, { recursive: true, force: true })
        : cloneCommand("rm", ["-rf", "--", target]);
    const rootName = options.rootName ?? "a";
    const publicBase = options.publicUrl ? String(options.publicUrl).replace(/\/+$/, "") : null;
    // A sandbox repo's remote is this service; fill it in from publicUrl.
    const repos = Object.fromEntries(Object.entries(options.repos ?? {}).map(([name, config]) => {
        if (!config?.sandbox) return [name, normalizedConfig(config)];
        if (!publicBase) throw new Error(`repo "${name}" has a sandbox remote, which needs publicUrl`);
        return [name, normalizedConfig({ ...config, remote: `${publicBase}/git/${name}.git` })];
    }));
    const registerPrefixes = parseRegisterPrefixes(options.registerPrefixes ?? []);
    if (registerPrefixes.length > 0 && !publicBase) throw new Error("adding repos (registerPrefixes) needs publicUrl: an added repo gets a sandbox remote");
    const registerMax = options.registerMax ?? DEFAULT_REGISTER_MAX;
    if (!Number.isInteger(registerMax) || registerMax < 0) throw new Error(`registerMax must be a whole number, not "${registerMax}"`);
    const registerWaitMs = options.registerWaitMs ?? DEFAULT_REGISTER_WAIT_MS;
    const registerTimeoutMs = options.registerTimeoutMs ?? DEFAULT_REGISTER_TIMEOUT_MS;
    const checkoutWorkers = options.checkoutWorkers ?? DEFAULT_CHECKOUT_WORKERS;
    if (!Number.isInteger(checkoutWorkers) || checkoutWorkers < 1) throw new Error(`checkoutWorkers must be a whole number from 1, not "${checkoutWorkers}"`);
    // Repos being added: name -> { upstream, startedAt, done }. Failed adds: name -> { upstream, message, failedAt }.
    const registering = new Map();
    const adopting = new Map();
    const trustedRepositories = new Map();
    // Credential rebinds begun and not yet committed or aborted
    // (name -> { from, to }); a restart settles them.
    const pendingRebinds = new Map();
    let settledRebinds = false;
    const registerFailures = new Map();
    const entryTtlMs = options.entryTtlMs ?? DEFAULT_ENTRY_TTL_MS;
    const now = options.now ?? (() => Date.now());
    const runGit = options.runGit ?? defaultRunGit;
    const cloneGit = (args, extra) => runGit(args, {
        uid: options.cloneUid, ...extra, ...(cloneFsEnv ? { env: cloneFsEnv } : {}),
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
     * packs a mirror's refs (automatic maintenance is off), so every clone would
     * read one file per branch and tag: seconds on a network file system.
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
    // clones: checkout -> { rootSessionId, repo, createdAt, lastUsedAt, users, previous? }
    //   users     the sessions that took a lease on it, newest last
    //   previous  set when the clone was made again after a removal: the
    //             removal, the sessions still to tell, and the turn each was told in
    // leases: checkout -> Map(sessionId -> { sessionId, rootSessionId, workerNodeId, turnIndex, time })
    // removals: removal records, oldest first
    const clones = new Map();
    const leases = new Map();
    let removals = [];
    // Checkouts being made, made again or removed: one operation at a time each.
    const busy = new Map();
    // Managed mode's unprivileged lock cleanup awaits a child. Do not let a
    // competing attach or clone removal pass it before the new lease commits.
    const recoveringLocks = new Set();

    let stateVersion = null;
    if (stateFile && fs.existsSync(stateFile)) {
        stateVersion = fs.readFileSync(stateFile, "utf8");
        let saved;
        try { saved = JSON.parse(stateVersion); } catch {
            throw new ServiceError(500, "STATE_INVALID", "repository service state is not valid JSON");
        }
        if (!plainRecord(saved)
            || ["clones", "leases", "registeredRepos", "trustedRepositories", "credentialRebinds"].some((key) => saved[key] !== undefined && !plainRecord(saved[key]))
            || (saved.removals !== undefined && !Array.isArray(saved.removals))) {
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
            if (!publicBase) {
                emit("repo.registered_skipped", { repo: name, message: "an added repo needs publicUrl for its sandbox remote" });
                continue;
            }
            repos[name] = { upstream: record.upstream, sandbox: true, remote: `${publicBase}/git/${name}.git`, registeredAt: record.registeredAt ?? now() };
        }
        for (const [name, intent] of interrupted) {
            if (trustedRepositories.has(name)) continue;
            // A configured repository keeps its startup reference; a repository no longer served drops its record.
            if (Object.hasOwn(repos, name) && !repos[name].sandbox) settle(name, intent, undefined);
            else emit("repo.credential_rebind_settled", { repo: name, outcome: "dropped" });
        }
        settledRebinds = interrupted.size > 0;
    }
    if (Object.values(repos).some((config) => config?.sandbox)) sandboxRemotes();
    const persist = ({ trusted = trustedRepositories, registered, rebinds = pendingRebinds } = {}) => {
        if (!stateFile) return;
        const data = {
            clones: Object.fromEntries(clones),
            leases: Object.fromEntries([...leases].map(([checkout, entries]) => [checkout, [...entries.values()]])),
            removals,
            trustedRepositories: Object.fromEntries(trusted),
            ...(rebinds.size > 0 ? { credentialRebinds: Object.fromEntries(rebinds) } : {}),
            registeredRepos: Object.fromEntries([...Object.entries(repos), ...(registered ? [registered] : [])]
                .filter(([, config]) => config?.registeredAt !== undefined)
                .map(([name, config]) => [name, { upstream: config.upstream, registeredAt: config.registeredAt }])),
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
    // Write the settled rebinds before serving, so the records are not settled again.
    if (settledRebinds) persist();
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
        await runGit(["-C", mirror, "fetch", "-q", "--prune", "origin"], { env: networkGitEnv(), timeoutMs });
        await packMirrorRefs(repo, mirror);
        await followUpstreamHead(mirror, { timeoutMs });
        return mirror;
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
            const conflict = () => new ServiceError(409, "REPO_EXISTS", `repository "${name}" conflicts with an existing or pending definition`);
            const pending = adopting.get(name);
            if (pending) {
                if (!sameConfig(pending.config, config)) throw conflict();
                return pending.done;
            }
            const existing = repos[name];
            if (registering.has(name) || pendingRebinds.has(name) || (Object.hasOwn(repos, name) && !sameConfig(existing, config))) throw conflict();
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
        if (adopting.has(name) || registering.has(name)) {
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
        persist({ trusted, rebinds: withoutRebind(name) });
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
        const target = path.join(root, checkout);
        if (fs.existsSync(target)) throw new ServiceError(409, "CHECKOUT_EXISTS", `${checkout} exists but is not a clone this service made`);
        const mirror = await ensureMirror(repo);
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
            await cloneGit(["-C", target, "remote", "set-url", "origin", config.remote]);
            if (options.credentialHelper) {
                // An empty helper first clears every inherited one, URL-scoped
                // ones from a shared HOME included; then only this clone's helper.
                await cloneGit(["-C", target, "config", "credential.helper", ""]);
                await cloneGit(["-C", target, "config", "--add", "credential.helper", options.credentialHelper]);
                await cloneGit(["-C", target, "config", "credential.useHttpPath", "true"]);
            }
        } catch (error) {
            // A half-made clone would refuse every later try (CHECKOUT_EXISTS),
            // and a restore runs without anyone to clean up. The tree folder
            // was checked above, so this removes no link's target.
            await removeCheckout(target).catch(() => undefined);
            throw error;
        }
        return target;
    }

    /**
     * The record of a clone just made. After a removal it remembers who used
     * the old clone, so each of them is told once (tellAboutPrevious).
     * `tell` picks those sessions: all of them after a restore; all but the
     * caller when a session made the clone itself and saw the answer.
     */
    function recordNewClone(rootSessionId, repo, checkout, removal, tell) {
        const record = { rootSessionId, repo, createdAt: now(), lastUsedAt: now(), users: [] };
        if (removal && !removal.recreatedAt) {
            removal.recreatedAt = now();
            record.previous = { removal: publicRemoval(removal), pending: (removal.users ?? []).filter(tell), told: {} };
        }
        clones.set(checkout, record);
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
     * What a clone held when it was removed: its branch, its commit, and work
     * that no remote has. Git runs as the session uid, never as root: the
     * clone's own config can name commands (a clean filter, for one), and a
     * session writes that config. Each fact that cannot be read is left out
     * and noted in inspectError; the removal goes ahead.
     */
    async function inspectClone(target) {
        const git = (args) => cloneGit(["-C", target, ...args], { timeoutMs: INSPECT_TIMEOUT_MS });
        const facts = { branch: null, head: null };
        const errors = [];
        facts.branch = (await git(["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => "")) || null;
        facts.head = (await git(["rev-parse", "-q", "--verify", "HEAD^{commit}"]).catch(() => "")) || null;
        try {
            // --no-optional-locks: looking must not rewrite the index.
            facts.dirty = (await git(["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain", "--untracked-files=normal"])).length > 0;
        } catch (error) { errors.push(`status: ${String(error?.message ?? error).slice(0, 200)}`); }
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
            const facts = exists ? await inspectClone(target) : { inspectError: "the folder was already gone" };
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
    });

    /**
     * Adds a repo (POST /v1/repos). Returns { answer } when the repo is
     * already served, else { repo, upstream, done }: `done` settles when the
     * mirror and the sandbox are ready and the repo is served.
     */
    function registerRepo({ upstream, name }) {
        if (registerPrefixes.length === 0) {
            throw new ServiceError(403, "REGISTER_DISABLED", "adding repos is off here: only the deployment's repos are served");
        }
        let url;
        try { url = new URL(String(upstream ?? "").trim()); } catch {
            throw new ServiceError(400, "BAD_REQUEST", "upstream must be the repo's clone URL, for example https://github.com/<owner>/<repo>.git");
        }
        if (url.password) throw new ServiceError(400, "BAD_REQUEST", "the URL must not carry a password or token; the service uses its own git credentials");
        if (url.search || url.hash) throw new ServiceError(400, "BAD_REQUEST", "the URL must not have a query or a fragment");
        // Azure DevOps clone URLs carry the organization as user name; it is not a credential.
        url.username = "";
        const href = url.href;
        if (!registerPrefixes.some((prefix) => href.startsWith(prefix))) {
            throw new ServiceError(403, "REGISTER_NOT_ALLOWED", `repos can be added only from ${registerPrefixes.join(", ")}`);
        }
        const repo = name === undefined || name === null || name === "" ? repoNameFromUrl(href) : String(name);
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
        const config = { upstream: href, sandbox: true, remote: `${publicBase}/git/${repo}.git`, registeredAt: now() };
        const done = (async () => {
            const mirror = mirrorPath(repo);
            const sandboxDir = sandboxRemotes().sandboxPath(repo);
            let madeMirror = false;
            let madeSandbox = false;
            try {
                if (fs.existsSync(mirror)) {
                    // Left from an earlier run: reused only when it mirrors the same URL.
                    const origin = await runGit(["-C", mirror, "config", "--get", "remote.origin.url"]).catch(() => "");
                    if (repoUrlKey(origin) !== repoUrlKey(href)) {
                        throw new ServiceError(409, "REPO_EXISTS", `${path.relative(root, mirror)} exists and mirrors another URL; pass another name`);
                    }
                    await runGit(["-C", mirror, "fetch", "-q", "--prune", "origin"], { env: networkGitEnv(), timeoutMs: registerTimeoutMs });
                    await packMirrorRefs(repo, mirror);
                    await followUpstreamHead(mirror, { timeoutMs: registerTimeoutMs });
                } else {
                    madeMirror = true;
                    await ensureMirror(repo, config, { timeoutMs: registerTimeoutMs });
                }
                madeSandbox = !fs.existsSync(sandboxDir);
                await sandboxRemotes().ensure(repo, mirror);
                await sandboxRemotes().syncFromMirror(repo, mirror);
            } catch (error) {
                // A half-made mirror would be taken as ready by the next try.
                if (madeMirror) await fs.promises.rm(mirror, { recursive: true, force: true }).catch(() => undefined);
                if (madeSandbox) await fs.promises.rm(sandboxDir, { recursive: true, force: true }).catch(() => undefined);
                if (error instanceof ServiceError) throw error;
                throw new ServiceError(502, "REPO_FETCH_FAILED", `could not mirror ${href}: ${String(error?.message ?? error)}`);
            }
            persist({ registered: [repo, config] });
            repos[repo] = config;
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

        async "POST /v1/clones"({ rootSessionId, repo, sessionId }) {
            if (!SEGMENT.test(String(rootSessionId || ""))) throw new ServiceError(400, "BAD_REQUEST", "rootSessionId is required");
            repoConfig(repo);
            const checkout = checkoutFolder(rootSessionId, repo);
            const made = await exclusive(checkout, "make", async () => {
                if (clones.has(checkout)) return { created: false };
                await makeClone(repo, checkout);
                const record = recordNewClone(rootSessionId, repo, checkout, latestRemoval(checkout), (id) => id !== sessionId);
                emit("clone.created", {
                    checkout, rootSessionId, repo,
                    ...(typeof sessionId === "string" ? { sessionId } : {}),
                    ...(record.previous ? { previous: record.previous.removal } : {}),
                });
                return { created: true, ...(record.previous ? { previous: record.previous.removal } : {}) };
            });
            return {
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
                await makeClone(repo, checkout);
                recordNewClone(rootSessionId, repo, checkout, removal, () => true);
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
                const { users: _users, previous, createdAt, lastUsedAt, ...rest } = record;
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
            await runGit(["-C", mirror, "fetch", "-q", "--prune", "origin"]);
            await packMirrorRefs(repo, mirror);
            return { fetched: true };
        },

        async "POST /v1/maintenance"({ repo, operation }, _query, req) {
            requireAdmin(req);
            repoConfig(repo);
            if (!Object.hasOwn(MAINTENANCE_OPERATIONS, String(operation))) {
                throw new ServiceError(400, "MAINTENANCE_UNKNOWN", `unknown maintenance operation "${operation}"; use one of ${Object.keys(MAINTENANCE_OPERATIONS).join(", ")}`);
            }
            await runGit(["-C", mirrorPath(repo), ...MAINTENANCE_OPERATIONS[operation]]);
            return { ran: operation };
        },

        async "POST /v1/token"({ protocol, host, path: repoPath }) {
            // Only a configured remote gets a token, so a push to any other
            // host cannot carry one out (section 5.4).
            const asked = `${protocol}://${host}/${String(repoPath || "").replace(/^\/+/, "")}`.replace(/\.git$/, "");
            const match = Object.entries(repos).find(([, config]) => {
                try {
                    const url = new URL(config.remote);
                    return `${url.protocol.replace(/:$/, "")}://${url.host}/${url.pathname.replace(/^\/+/, "")}`.replace(/\.git$/, "") === asked;
                } catch { return false; }
            });
            if (!match) return {};
            if (match[1].sandbox) return { username: "x-token", password: mintSandboxToken() };
            if (!options.mintToken) return {};
            const token = await options.mintToken({ repo: match[0], url: match[1].remote, config: normalizedConfig(match[1]) });
            return token ? { username: "x-token", password: token } : {};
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

    /** Mirrors every repo, and makes its sandbox; at start, before the first clone asks. */
    async function prepare() {
        await eachRepo("prepare", async (repo, config) => {
            const existed = fs.existsSync(mirrorPath(repo));
            const mirror = await ensureMirror(repo);
            if (existed && !trustedRepositories.has(repo)) await followUpstreamHead(mirror);
            if (config?.sandbox) {
                await sandboxRemotes().ensure(repo, mirror);
                await sandboxRemotes().syncFromMirror(repo, mirror);
            }
        });
    }

    /** Fetches every mirror from its upstream, then brings each sandbox's protected branches up to date. */
    async function refresh() {
        await eachRepo("refresh", async (repo, config) => {
            const mirror = mirrorPath(repo);
            if (!fs.existsSync(mirror)) return;
            await runGit(["-C", mirror, "fetch", "-q", "--prune", "origin"], { env: networkGitEnv() });
            await packMirrorRefs(repo, mirror);
            if (config?.sandbox) await sandboxRemotes().syncFromMirror(repo, mirror);
        });
    }

    const server = http.createServer(async (req, res) => {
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
            if (error instanceof ServiceError) return reply(error.status, { error: { code: error.code, message: error.message } });
            reply(500, { error: { code: "INTERNAL", message: String(error?.message ?? error) } });
        }
    });

    let refreshTimer = null;
    let idleTimer = null;
    return {
        server,
        prepare,
        refresh,
        adoptPreparedRepository,
        beginCredentialRebind,
        commitCredentialRebind,
        abortCredentialRebind,
        getRepositoryConfig(name) {
            return Object.hasOwn(repos, name) ? normalizedConfig(repos[name]) : null;
        },
        getRepositoryCatalog() {
            return Object.fromEntries(Object.entries(repos).map(([name, config]) => [name, normalizedConfig(config)]));
        },
        removeIdleClones,
        /** Refreshes every `intervalMs` in the background, one pass at a time; errors are logged, not thrown. */
        startRefresh(intervalMs, log = console.error) {
            if (refreshTimer || !(intervalMs > 0)) return;
            refreshTimer = startPassTimer(intervalMs, refresh,
                (error) => log(`[repo-service] refresh failed: ${error?.message ?? error}`));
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
        }),
        async listen(port = 0, host = "127.0.0.1") {
            await new Promise((resolve) => server.listen(port, host, resolve));
            const address = server.address();
            return `http://${address.address}:${address.port}`;
        },
        async close() {
            if (refreshTimer) clearInterval(refreshTimer);
            refreshTimer = null;
            if (idleTimer) clearInterval(idleTimer);
            idleTimer = null;
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

/**
 * Pod entry point. Environment:
 *   REPO_SERVICE_ROOT        the export root (default /ws/a)
 *   REPO_SERVICE_ROOT_NAME   its name in workspace records (default a)
 *   REPO_SERVICE_REPOS       JSON: { "<repo>": { "remote": "<url>", "upstream"?: "<url>", "sandbox"?: true, "adopt": { ... } } }
 *   REPO_SERVICE_PUBLIC_URL  this service's URL as workers reach it (sandbox remotes need it)
 *   REPO_SERVICE_REFRESH_S   how often mirrors fetch and sandboxes follow them (default 300; 0 = never);
 *                            a tick while the last pass still runs is skipped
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
 * Token minting and the worker registry are deployment-specific; wire them
 * in a wrapper that calls createRepoService() with mintToken and isWorkerAlive.
 */
/** REPO_SERVICE_IDLE_CLONE_HOURS in milliseconds: unset = 7 days, 0 = never. */
export function idleCloneMsFromEnv(value) {
    if (value === undefined || String(value).trim() === "") return DEFAULT_IDLE_CLONE_MS;
    const hours = Number(value);
    if (!Number.isFinite(hours) || hours < 0) throw new Error(`REPO_SERVICE_IDLE_CLONE_HOURS must be a number of hours (0 = never), not "${value}"`);
    return Math.round(hours * 60 * 60 * 1000);
}

export function createRepoServiceFromEnv(env, serviceOptions) {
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
        ...serviceOptions,
    });
}

export async function startRepoService(env = process.env, service = createRepoServiceFromEnv(env)) {
    // Mirror and sandbox every repo before taking requests: a first clone
    // then finds a ready mirror.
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
