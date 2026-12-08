#!/usr/bin/env node
/**
 * repo-submodule init <path> [--wait <seconds>]
 *
 * Initializes one submodule of a push gateway clone through the repo
 * service, with no global git credentials. Run it in the clone, or in a
 * folder inside it, with REPO_SERVICE_URL set as in the worker:
 *
 *   1. POST /v1/clones/submodules with the clone's credential and the
 *      submodule's path. The service reads the submodule's URL from
 *      .gitmodules at the clone's HEAD, finds the repo it serves (or, where
 *      the deployment allows, mirrors it on first use) and registers a child
 *      clone with a credential of its own. While a first mirror is made it
 *      answers REPO_PREPARING; this tries again for up to --wait seconds
 *      (default 600).
 *   2. Points the parent's submodule.<name>.url at the submodule repo's
 *      gateway remote (a relative URL in .gitmodules would name the parent's
 *      gateway), then runs git submodule update --init <path>, with the
 *      gateway's credential helper and URL rewrites on the command line: git
 *      hands them to the submodule's own git processes (GIT_CONFIG_PARAMETERS).
 *      A path not checked out yet gets --checkout as well: git skips a path
 *      whose update mode is none (.gitmodules may set it) and still exits 0.
 *   3. Checks that git checked the path out: a work tree of its own. Then
 *      writes the child credential, the helper, the rewrites,
 *      protocol.file.allow=never and submodule.recurse=false into the
 *      submodule's git directory, so later fetches and pushes in it work.
 *      When git checked nothing out (it skips an unmerged path too), git in
 *      the empty folder would find the parent clone: nothing is written, and
 *      the command fails.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HELPER = fileURLToPath(new URL("./credential-helper.mjs", import.meta.url));
export const DEFAULT_WAIT_MS = 10 * 60 * 1000;
const RETRY_MS = 5_000;

const shellQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;

function git(args, { cwd, env } = {}) {
    return new Promise((resolve, reject) => {
        execFile("git", args, { cwd, env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
            if (error) reject(new Error(`git ${args.join(" ")} failed: ${String(stderr || error.message).trim()}`));
            else resolve(String(stdout).trim());
        });
    });
}

/** Writes a credential readable by its owner only, replacing the file rather than writing through it. */
function writeSecret(file, secret) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, secret, { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
}

/**
 * A path as the file system names it: links resolved and, on Windows, long
 * names (not 8.3 short ones) in their own letter case, as git reports them.
 */
const canonicalPath = (file) => fs.realpathSync.native(path.resolve(file));

/**
 * Whether `folder` is a work tree of its own: git run in it finds its top
 * level there, not at a parent clone's. False when the folder is missing or
 * git finds no work tree in it.
 */
async function isOwnWorkTree(folder, env) {
    try {
        const top = await git(["rev-parse", "--show-toplevel"], { cwd: folder, env });
        return path.relative(canonicalPath(folder), canonicalPath(top)) === "";
    } catch {
        return false;
    }
}

async function registerChild({ serviceUrl, credential, submodulePath, waitMs, retryMs, log }) {
    const deadline = Date.now() + waitMs;
    for (;;) {
        const response = await fetch(new URL("/v1/clones/submodules", serviceUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ cloneCredential: credential, path: submodulePath }),
            signal: AbortSignal.timeout(5 * 60 * 1000),
        });
        const answer = await response.json().catch(() => ({}));
        if (response.ok) return answer;
        const code = answer?.error?.code ?? `HTTP ${response.status}`;
        const message = answer?.error?.message ?? "";
        if (code === "REPO_PREPARING" && Date.now() + retryMs <= deadline) {
            log(`repo-submodule: ${message}; trying again in ${Math.round(retryMs / 1000)} s`);
            await new Promise((resolve) => setTimeout(resolve, retryMs));
            continue;
        }
        throw new Error(`${code}: ${message}`.trim());
    }
}

/**
 * Initializes `submodulePath` (relative to `cwd`) through the gateway.
 * Resolves { path, repo, cloneId, output }.
 */
export async function initSubmodule({
    submodulePath, cwd = process.cwd(), env = process.env, serviceUrl = env.REPO_SERVICE_URL,
    waitMs = DEFAULT_WAIT_MS, retryMs = RETRY_MS, log = (line) => process.stderr.write(`${line}\n`),
}) {
    if (!serviceUrl) throw new Error("REPO_SERVICE_URL is not set");
    // git reports the top folder as the file system names it, and the caller's folder may spell it
    // otherwise (an 8.3 short name, another letter case): both are compared in canonical form. An
    // existing submodule folder resolves too, so a link out of the clone does not count as inside it.
    const top = canonicalPath(await git(["rev-parse", "--show-toplevel"], { cwd, env }));
    const gitDir = await git(["rev-parse", "--absolute-git-dir"], { cwd, env });
    const target = path.resolve(canonicalPath(cwd), String(submodulePath ?? ""));
    const relative = path.relative(top, fs.existsSync(target) ? canonicalPath(target) : target).split(path.sep).join("/");
    if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
        throw new Error(`${submodulePath} is not a folder inside this clone`);
    }
    let credential;
    try { credential = fs.readFileSync(path.join(gitDir, "repo-service", "credential"), "utf8").trim(); } catch { /* none */ }
    if (!credential) throw new Error("this clone has no repo service credential: it is not a clone of a push gateway repo");
    const child = await registerChild({ serviceUrl, credential, submodulePath: relative, waitMs, retryMs, log });
    if (typeof child?.credential !== "string" || !child.credential) throw new Error("the repo service gave no child clone credential");
    if (typeof child.name !== "string" || !child.name || typeof child.url !== "string" || !child.url) {
        throw new Error("the repo service gave no submodule name or gateway URL");
    }
    const rewrites = Array.isArray(child.rewrites) ? child.rewrites : [];
    const helper = (file) => `!${shellQuote(process.execPath)} ${shellQuote(HELPER)}${file ? ` --credential-file ${shellQuote(file)}` : ""}`;
    // The submodule clones from its own gateway remote, whatever form .gitmodules gives its URL in: a relative
    // URL would resolve against the parent's gateway remote, which serves the parent only. `submodule update
    // --init` keeps a URL that is set already.
    await git(["config", `submodule.${child.name}.url`, child.url], { cwd: top, env });
    const submodule = path.join(top, ...relative.split("/"));
    // Until the submodule has a git directory, the helper reads the child credential from here.
    const pending = path.join(gitDir, "repo-service", `submodule-${createHash("sha256").update(relative).digest("hex").slice(0, 16)}.credential`);
    writeSecret(pending, child.credential);
    try {
        // `submodule update` skips a path whose update mode is none, and still exits 0: --checkout checks the
        // path asked for out anyway. A submodule checked out already keeps its own update mode.
        const checkout = await isOwnWorkTree(submodule, env) ? [] : ["--checkout"];
        const output = await git([
            // The empty helper clears every other one, global ones included.
            "-c", "credential.helper=", "-c", `credential.helper=${helper(pending)}`, "-c", "credential.useHttpPath=true",
            "-c", "protocol.file.allow=never",
            ...rewrites.flatMap(({ base, insteadOf }) => insteadOf.flatMap((form) => ["-c", `url.${base}.insteadOf=${form}`])),
            "submodule", "update", "--init", ...checkout, "--", relative,
        ], { cwd: top, env });
        // It skips an unmerged path too. git in a folder it checked nothing out in finds the parent clone, whose git
        // directory would then get the child's credential and settings, and whose own pushes would fail.
        if (!await isOwnWorkTree(submodule, env)) {
            throw new Error(`git did not check out ${relative} (it skips an unmerged path, for one), so its credential`
                + " and settings were not written; this clone's own are unchanged");
        }
        const subGitDir = await git(["rev-parse", "--absolute-git-dir"], { cwd: submodule, env });
        writeSecret(path.join(subGitDir, "repo-service", "credential"), child.credential);
        // The submodule asks the repo service the same way its parent does.
        const parentHelpers = (await git(["config", "--local", "--get-all", "credential.helper"], { cwd: top, env }).catch(() => ""))
            .split("\n").map((line) => line.trim()).filter(Boolean);
        const set = (...args) => git(["config", ...args], { cwd: submodule, env });
        const unset = (key) => git(["config", "--unset-all", key], { cwd: submodule, env }).catch(() => "");
        await unset("credential.helper");
        await set("credential.helper", "");
        await set("--add", "credential.helper", parentHelpers.at(-1) ?? helper());
        await set("credential.useHttpPath", "true");
        for (const { base, insteadOf } of rewrites) {
            await unset(`url.${base}.insteadOf`);
            for (const form of insteadOf) await set("--add", `url.${base}.insteadOf`, form);
        }
        await set("protocol.file.allow", "never");
        await set("submodule.recurse", "false");
        return { path: relative, repo: child.repo, cloneId: child.cloneId, output };
    } finally {
        fs.rmSync(pending, { force: true });
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const args = process.argv.slice(2);
    const waitFlag = args.indexOf("--wait");
    const waitSeconds = waitFlag >= 0 ? Number(args.splice(waitFlag, 2)[1]) : DEFAULT_WAIT_MS / 1000;
    const [command, submodulePath, ...extra] = args;
    if (command !== "init" || !submodulePath || extra.length > 0 || !(waitSeconds >= 0)) {
        process.stderr.write("usage: repo-submodule init <path> [--wait <seconds>]\n");
        process.exit(2);
    }
    initSubmodule({ submodulePath, waitMs: waitSeconds * 1000 }).then((result) => {
        if (result.output) process.stdout.write(`${result.output}\n`);
        process.stdout.write(`${JSON.stringify({ path: result.path, repo: result.repo, cloneId: result.cloneId })}\n`);
    }, (error) => {
        process.stderr.write(`repo-submodule: ${error.message}\n`);
        process.exit(1);
    });
}
