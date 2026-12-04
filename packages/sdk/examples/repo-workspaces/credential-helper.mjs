#!/usr/bin/env node
/**
 * Git credential helper for session clones (docs/proposals/session-workspaces.md, 5.4).
 *
 * The repo service sets it in each clone's own .git/config, after an empty
 * helper that clears every inherited one:
 *
 *   credential.helper =                      (clears global and URL-scoped helpers)
 *   credential.helper = !node <this file>    (with REPO_SERVICE_URL set)
 *   credential.useHttpPath = true            (git sends the repo path too)
 *
 * On `get`, it asks the repo service for a short-lived token. The service
 * answers only for its repos' own remotes, so a push to any other host gets
 * no token. `store` and `erase` do nothing: the service owns the tokens.
 *
 * A clone of a push gateway repo has a credential of its own in
 * <git dir>/repo-service/credential; the helper sends it along, and the
 * service gives a push token for that clone's repo only. `--credential-file
 * <file>` names the credential instead (repo-submodule.mjs uses it while a
 * submodule is cloned). When the service refuses, its reason goes to stderr,
 * which git shows.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// git appends the action ("get", "store" or "erase") after the helper's own arguments.
const args = process.argv.slice(2);
if (args.at(-1) !== "get") process.exit(0);
const fileFlag = args.indexOf("--credential-file");
const credentialFile = fileFlag >= 0 && fileFlag < args.length - 2 ? args[fileFlag + 1] : undefined;

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
const fields = Object.fromEntries(input.split("\n").filter((line) => line.includes("="))
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));

/** This clone's gateway credential, when it has one. */
function cloneCredential() {
    let file = credentialFile;
    if (!file) {
        try {
            const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
            file = path.join(gitDir, "repo-service", "credential");
        } catch {
            return undefined;
        }
    }
    try {
        return fs.readFileSync(file, "utf8").trim() || undefined;
    } catch {
        return undefined;
    }
}

const serviceUrl = process.env.REPO_SERVICE_URL;
if (!serviceUrl || !fields.host) process.exit(0);
try {
    const credential = cloneCredential();
    const response = await fetch(new URL("/v1/token", serviceUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol: fields.protocol, host: fields.host, path: fields.path, ...(credential ? { cloneCredential: credential } : {}) }),
        signal: AbortSignal.timeout(10_000),
    });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok) {
        if (answer?.error?.message) process.stderr.write(`repo service: ${answer.error.message}\n`);
    } else if (answer.username && answer.password) {
        process.stdout.write(`username=${answer.username}\npassword=${answer.password}\n`);
    }
} catch {
    // No answer: git falls through to "no credentials" and the push fails.
}
