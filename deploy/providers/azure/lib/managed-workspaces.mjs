import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { winWorkersEnabled } from "./settings.mjs";

export const MANAGED_WORKSPACE_CLAIMS = Object.freeze([
  "WORKSPACES_NFS_REPO_CLAIM",
  "WORKSPACES_NFS_HOME_CLAIM",
  "WORKSPACES_NFS_SHARED_CLAIM",
  "WORKSPACES_NFS_PRIVATE_CLAIM",
]);
const LAYOUT_SETTING = "WORKSPACES_NFS_LAYOUT_ID";
const ISOLATION_SETTING = "WORKSPACES_NFS_ISOLATION_CONFIRMED";
const SUBNETS_SETTING = "WORKSPACES_NFS_SUBNETS";
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LAYOUT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export const MANAGED_WORKSPACE_DEFAULTS = Object.freeze({
  WORKSPACES_STORAGE_BACKEND: "legacy",
  [ISOLATION_SETTING]: "false",
  [SUBNETS_SETTING]: "false",
  ...Object.fromEntries([...MANAGED_WORKSPACE_CLAIMS, LAYOUT_SETTING].map((key) => [key, ""])),
});

// WORKSPACES_NFS_SUBNETS=true adds the managed NFS subnets to the stamp VNet:
// the writer pool's, and the private endpoint subnets of the data exports and
// of the private export, each with its NSG (vnet.bicep). It doesn't depend on
// the storage backend, so a stamp's network can be ready before its data moves.
export function managedWorkspaceSubnetsEnabled(env) {
  const raw = env?.[SUBNETS_SETTING];
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "true") return true;
  if (value === "false" || value === "") return false;
  throw new Error(`${SUBNETS_SETTING} must be true or false, not '${raw}'.`);
}

// base-infra's parameter for those subnets, only when they're on.
export function managedWorkspaceSubnetParameters(module, env) {
  if (module !== "base-infra" || !managedWorkspaceSubnetsEnabled(env)) return {};
  return { workspaceNfsSubnetsEnabled: true };
}

export function managedWorkspaceConfig(env, enabled) {
  const setting = (key) => String(env?.[key] ?? "").trim();
  const backend = setting("WORKSPACES_STORAGE_BACKEND") || "legacy";
  const isolation = setting(ISOLATION_SETTING).toLowerCase();
  const layout = setting(LAYOUT_SETTING);
  if (!["legacy", "managed-nfs"].includes(backend)) {
    throw new Error("WORKSPACES_STORAGE_BACKEND must be legacy or managed-nfs.");
  }
  if (backend === "legacy") {
    if ((isolation && isolation !== "false") || layout || MANAGED_WORKSPACE_CLAIMS.some(setting)) {
      throw new Error("Managed workspace settings require WORKSPACES_STORAGE_BACKEND=managed-nfs.");
    }
    return null;
  }
  if (!enabled) throw new Error("managed-nfs requires WORKSPACES_ENABLED=true.");
  if (env?.NAMESPACE !== "pilotswarm") {
    throw new Error("managed-nfs requires NAMESPACE=pilotswarm to preserve the workspace service address and claim namespace.");
  }
  if (winWorkersEnabled(env)) throw new Error("managed-nfs does not support WIN_WORKERS_ENABLED=true.");
  if (isolation !== "true") {
    throw new Error(`managed-nfs requires ${ISOLATION_SETTING}=true after qualifying the private endpoints and network isolation.`);
  }
  if (!LAYOUT_ID.test(layout)) throw new Error(`${LAYOUT_SETTING} must be a lowercase UUID.`);
  const claims = MANAGED_WORKSPACE_CLAIMS.map((key) => {
    const name = setting(key);
    if (name.length > 253 || !name.split(".").every((label) => DNS_LABEL.test(label))) {
      throw new Error(`${key} must name a pre-provisioned PVC (DNS subdomain).`);
    }
    return name;
  });
  if (claims.includes("repo-cache-data") || new Set(claims).size !== claims.length) {
    throw new Error("Managed workspace PVCs must be distinct and cannot use the legacy repo-cache-data claim.");
  }
  return {
    ...Object.fromEntries(MANAGED_WORKSPACE_CLAIMS.map((key, index) => [key, claims[index]])),
    [LAYOUT_SETTING]: layout,
  };
}

// Each Flux source is independent; keep generated patches in its staged tree.
export function stageManagedWorkspacePatches({ service, config, stagedServiceRoot, overlayName }) {
  const component = join(stagedServiceRoot, "components", "managed-workspaces");
  let destination = component;
  if (service === "repo-cache") {
    const basePath = join(stagedServiceRoot, "base", "kustomization.yaml");
    const base = readFileSync(basePath, "utf8");
    const legacyClaim = /^  - pvc\.yaml\r?$/gm;
    const exports = /^configMapGenerator:[ \t]*\r?\n  - name: repo-cache-exports\r?\n    files:\r?\n      - pilotswarm\.exports\r?$(?!\n[ \t]+\S)/gm;
    if ((base.match(legacyClaim) ?? []).length !== 1 || (base.match(exports) ?? []).length !== 1) {
      throw new Error("Unexpected legacy repo-cache resource layout; refusing managed workspace staging.");
    }
    writeFileSync(basePath, base.replace(legacyClaim, "").replace(exports, ""));
    destination = join(stagedServiceRoot, "overlays", overlayName);
    copyFileSync(join(component, "overlay.yaml"), join(destination, "kustomization.yaml"));
  } else {
    copyFileSync(join(stagedServiceRoot, "components", "workspaces", `${service}-patch.yaml`), join(component, "workspace-settings.yaml"));
  }
  const patch = join(component, "mounts.yaml");
  const contents = readFileSync(patch, "utf8").replace(/__(WORKSPACES_NFS_[A-Z_]+)__/g, (_match, key) => {
    if (!Object.hasOwn(config, key)) throw new Error(`Unexpected managed workspace placeholder ${key}.`);
    return JSON.stringify(config[key]);
  });
  writeFileSync(join(destination, "mounts.yaml"), contents);
}
