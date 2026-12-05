import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { verifyManagedMounts } from "./managed-workspace-mounts.mjs";
import { createRepoServiceFromEnv, onOffFromEnv, startRepoService } from "./repo-service.mjs";

const REQUIRED_SETTINGS = Object.freeze({
    REPO_SERVICE_ROOT: "/ws/a",
    REPO_SERVICE_ROOT_NAME: "a",
    REPO_SERVICE_STATE_FILE: "/var/lib/repo-service/state.json",
    REPO_SERVICE_CLONE_UID: "1000",
});
const PRIVATE_ROOT = path.posix.dirname(REQUIRED_SETTINGS.REPO_SERVICE_STATE_FILE);
export const WRITER_GUARD = ".writer-guard";

export function acquireWriterGuard(privateRoot) {
    const guard = path.join(privateRoot, WRITER_GUARD);
    // Server-side atomic mkdir, not an expiring or client-reclaimed lock.
    // Never clean up after an ambiguous response or even a normal process exit:
    // a child git process can still own an in-flight write.
    try {
        fs.mkdirSync(guard, { mode: 0o700 });
    } catch (error) {
        if (error.code === "EEXIST") {
            throw new Error("Managed workspace writer guard exists; fence the old writer offline before removing it.", { cause: error });
        }
        throw error;
    }
}

export function createManagedRepoService(env = process.env, repoServiceOptions = {}, {
    verifyMounts = verifyManagedMounts,
    acquireGuard = acquireWriterGuard,
    create = createRepoServiceFromEnv,
} = {}) {
    if (Object.entries(REQUIRED_SETTINGS).some(([key, value]) => env[key] !== value)) {
        throw new Error("Unexpected managed repo-service paths or clone UID.");
    }
    // A repo added without the push gateway gets a sandbox remote; with it, a
    // mirror in repos/ and a gateway repository in the private root only.
    const gateway = repoServiceOptions.gateway === true || onOffFromEnv(env.REPO_SERVICE_GATEWAY, "REPO_SERVICE_GATEWAY", false);
    if (!gateway && (env.REPO_SERVICE_REGISTER_PREFIXES?.trim() || repoServiceOptions.registerPrefixes?.length)) {
        throw new Error("Managed workspace writers do not accept runtime URL registration without the push gateway (REPO_SERVICE_GATEWAY=on).");
    }
    verifyMounts(["a", "private"], env.PS_WORKSPACE_NFS_LAYOUT_ID, { requireWritable: true });
    acquireGuard(PRIVATE_ROOT);
    // runCloneGit replaces git in session clones for tests only: a managed writer never passes it on.
    const { runCloneGit: _testsOnly, ...deployment } = repoServiceOptions;
    return create(env, {
        ...deployment,
        root: REQUIRED_SETTINGS.REPO_SERVICE_ROOT,
        rootName: REQUIRED_SETTINGS.REPO_SERVICE_ROOT_NAME,
        cloneUid: Number(REQUIRED_SETTINGS.REPO_SERVICE_CLONE_UID),
        stateFile: REQUIRED_SETTINGS.REPO_SERVICE_STATE_FILE,
        remotesDir: `${PRIVATE_ROOT}/remotes`,
        gatewaysDir: `${PRIVATE_ROOT}/gateways`,
        operateOnClonesAsOwner: true,
        ...(gateway ? {} : { registerPrefixes: [] }),
    });
}

export async function startManagedRepoService(env = process.env) {
    return startRepoService(env, createManagedRepoService(env));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    startManagedRepoService().catch((error) => {
        console.error(`[managed-workspaces] ${error.message}`);
        process.exit(1);
    });
}
