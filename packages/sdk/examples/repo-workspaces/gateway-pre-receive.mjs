#!/usr/bin/env node
/**
 * The pre-receive hook of a push gateway repository (push-gateway.mjs).
 * receive-pack runs it, through a sh wrapper, with the pushed objects in
 * quarantine. It hands the ref updates and the quarantine's location to the
 * repo service, which checks the push and forwards it to the upstream, and
 * exits with the service's answer: 0 lets receive-pack take the push, 1
 * refuses it. What the service says reaches the session as "remote:" lines.
 *
 * The service starts the backend with REPO_SERVICE_GATEWAY_HOOK_URL (its
 * loopback hook server) and REPO_SERVICE_GATEWAY_PUSH (this push's one-time
 * key, bound to the clone that pushes). The key goes in a header, which the
 * service checks before it reads the body. Without them nothing is taken.
 */
import http from "node:http";

const NOT_THROUGH_SERVICE = "push-gateway: this push did not come through the repo service";

function post(url, push, body) {
    return new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        // No timeout: the service bounds the forward and always answers.
        const request = http.request(url, {
            method: "POST",
            agent: false,
            // The key comes first, so the service reads no body without it.
            headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), "x-repo-service-push": push },
        }, (response) => {
            let text = "";
            response.setEncoding("utf8");
            response.on("data", (chunk) => { text += chunk; });
            response.on("end", () => {
                try { resolve(JSON.parse(text)); } catch { reject(new Error(`the repo service answered ${response.statusCode}`)); }
            });
            response.on("error", reject);
        });
        request.on("error", reject);
        request.end(data);
    });
}

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
const updates = input.split("\n").map((line) => line.trim().split(" ")).filter((fields) => fields.length === 3)
    .map(([oldSha, newSha, ref]) => ({ old: oldSha, new: newSha, ref }));

const hookUrl = process.env.REPO_SERVICE_GATEWAY_HOOK_URL;
const push = process.env.REPO_SERVICE_GATEWAY_PUSH;
let answer;
if (!hookUrl || !push) {
    answer = { ok: false, message: NOT_THROUGH_SERVICE };
} else {
    try {
        answer = await post(new URL("/receive", hookUrl), push, {
            updates,
            quarantine: {
                objectDirectory: process.env.GIT_OBJECT_DIRECTORY ?? "",
                quarantinePath: process.env.GIT_QUARANTINE_PATH ?? "",
            },
        });
    } catch (error) {
        answer = { ok: false, message: `push-gateway: the repo service did not answer: ${error.message}` };
    }
}
if (answer?.message) process.stderr.write(`${answer.message}\n`);
process.exitCode = answer?.ok === true ? 0 : 1;
