#!/usr/bin/env node
/**
 * repo-branch fetch <branch>
 * repo-branch pull-request <branch> --title <text> [--into <branch>]
 *     [--description <text> | --description-file <file>] [--draft] [--auto-complete]
 *     [--requested-by <who>] [--work-item <id>]...
 *
 * Branch work in a push gateway clone through the repo service, with the
 * clone's own credential (.git/repo-service/credential). Run it in the
 * clone, or in a folder inside it, with REPO_SERVICE_URL set as in the
 * worker. Prints the outcome as JSON; a refusal is printed as the service
 * words it, and one for asking too often (429) says when to try again.
 *
 *   fetch          Has the service fetch <branch> from the repository now
 *                  (POST /v1/branches/fetch): a branch someone else pushed
 *                  since the service last fetched, such as an automation's
 *                  pull request branch. Then fetches it into the clone as
 *                  origin/<branch>, to switch to and commit on.
 *   pull-request   Opens a pull request from <branch>, which this clone
 *                  pushed through the gateway, into --into: any branch the
 *                  repository has (default: its default branch)
 *                  (POST /v1/pull-requests). With --auto-complete the
 *                  deployment sets it to complete once the target's branch
 *                  policies pass; the policies still decide.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const USAGE = [
    "usage: repo-branch fetch <branch>",
    "       repo-branch pull-request <branch> --title <text> [--into <branch>]",
    "           [--description <text> | --description-file <file>] [--draft] [--auto-complete]",
    "           [--requested-by <who>] [--work-item <id>]...",
].join("\n");

function git(args, { cwd, env } = {}) {
    return new Promise((resolve, reject) => {
        execFile("git", args, { cwd, env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
            if (error) reject(new Error(`git ${args.join(" ")} failed: ${String(stderr || error.message).trim()}`));
            else resolve(String(stdout).trim());
        });
    });
}

/** The clone's repo service credential, from its git directory. */
async function cloneCredential({ cwd, env }) {
    const gitDir = await git(["rev-parse", "--absolute-git-dir"], { cwd, env });
    let credential;
    try { credential = fs.readFileSync(path.join(gitDir, "repo-service", "credential"), "utf8").trim(); } catch { /* none */ }
    if (!credential) throw new Error("this clone has no repo service credential: it is not a clone of a push gateway repo");
    return credential;
}

async function post(serviceUrl, pathname, body) {
    const response = await fetch(new URL(pathname, serviceUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5 * 60 * 1000),
    });
    const answer = await response.json().catch(() => ({}));
    if (response.ok) return answer;
    throw new Error(`${answer?.error?.code ?? `HTTP ${response.status}`}: ${answer?.error?.message ?? ""}`.trim());
}

/**
 * Has the repo service fetch `branch` from the repository now, then
 * fetches it into the clone as origin/<branch>. Resolves
 * { repo, branch, sha, tracking }.
 */
export async function fetchBranch({ branch, cwd = process.cwd(), env = process.env, serviceUrl = env.REPO_SERVICE_URL }) {
    if (!serviceUrl) throw new Error("REPO_SERVICE_URL is not set");
    const credential = await cloneCredential({ cwd, env });
    const answer = await post(serviceUrl, "/v1/branches/fetch", { cloneCredential: credential, branch });
    if (typeof answer?.branch !== "string" || !answer.branch) throw new Error("the repo service named no branch");
    // Through the clone's own origin and credential helper, as any fetch of the clone.
    await git(["fetch", "-q", "origin", `+refs/heads/${answer.branch}:refs/remotes/origin/${answer.branch}`], { cwd, env });
    return { repo: answer.repo, branch: answer.branch, sha: answer.sha, tracking: `origin/${answer.branch}` };
}

/** Opens a pull request from `branch` through the repo service. Resolves the service's answer. */
export async function openPullRequest({
    branch, into, title, description, draft = false, autoComplete = false, requestedBy, workItemIds = [],
    cwd = process.cwd(), env = process.env, serviceUrl = env.REPO_SERVICE_URL,
}) {
    if (!serviceUrl) throw new Error("REPO_SERVICE_URL is not set");
    const credential = await cloneCredential({ cwd, env });
    return post(serviceUrl, "/v1/pull-requests", {
        cloneCredential: credential,
        sourceRef: branch,
        ...(into ? { targetRef: into } : {}),
        title,
        ...(description !== undefined ? { description } : {}),
        ...(draft ? { isDraft: true } : {}),
        ...(autoComplete ? { autoComplete: true } : {}),
        ...(requestedBy ? { requestedBy } : {}),
        ...(workItemIds.length > 0 ? { workItemIds } : {}),
    });
}

/** The command line as { command, request }; throws with the reason on a misuse. */
export function parseCommandLine(args) {
    const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
            into: { type: "string" },
            title: { type: "string" },
            description: { type: "string" },
            "description-file": { type: "string" },
            draft: { type: "boolean" },
            "auto-complete": { type: "boolean" },
            "requested-by": { type: "string" },
            "work-item": { type: "string", multiple: true },
        },
    });
    const [command, branch, ...extra] = positionals;
    if (command !== "fetch" && command !== "pull-request") throw new Error(`unknown command "${command ?? ""}"`);
    if (!branch || extra.length > 0) throw new Error("name one branch");
    if (command === "fetch") {
        if (Object.keys(values).length > 0) throw new Error("fetch takes a branch only");
        return { command, request: { branch } };
    }
    if (!values.title) throw new Error("pull-request needs --title");
    if (values.description !== undefined && values["description-file"] !== undefined) {
        throw new Error("give --description or --description-file, not both");
    }
    const workItemIds = (values["work-item"] ?? []).map((value) => {
        if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`--work-item takes a positive whole number, not "${value}"`);
        return Number(value);
    });
    return {
        command,
        request: {
            branch,
            into: values.into,
            title: values.title,
            description: values["description-file"] !== undefined ? fs.readFileSync(values["description-file"], "utf8") : values.description,
            draft: values.draft === true,
            autoComplete: values["auto-complete"] === true,
            requestedBy: values["requested-by"],
            workItemIds,
        },
    };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    let parsed;
    try {
        parsed = parseCommandLine(process.argv.slice(2));
    } catch (error) {
        process.stderr.write(`repo-branch: ${error.message}\n${USAGE}\n`);
        process.exit(2);
    }
    const run = parsed.command === "fetch" ? fetchBranch(parsed.request) : openPullRequest(parsed.request);
    run.then((result) => {
        process.stdout.write(`${JSON.stringify(result)}\n`);
    }, (error) => {
        process.stderr.write(`repo-branch: ${error.message}\n`);
        process.exit(1);
    });
}
