// The session-workspaces switch (docs/proposals/session-workspaces.md,
// section 12.1).
//
// WORKSPACES_ENABLED=true turns on the reference deployment:
//
//   1. deploy.mjs deploys the repo-cache service (the repo pod). With the
//      switch off it skips that service, in `all` mode and on its own.
//   2. stage-manifests adds `- ../../components/workspaces` to the staged
//      worker and portal overlays (the attacher DaemonSet, the worker's /ws
//      mount and sample settings, the portal's plugin folder).
//
// The Flux paths stay `overlays/default` and the portal combo overlays.
// Backend-specific changes go into the staged copy only.
//
// No I/O beyond the staged tree; no import of common.mjs (it imports this).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MANAGED_WORKSPACE_DEFAULTS,
  managedWorkspaceConfig,
  stageManagedWorkspacePatches,
} from "../../providers/azure/lib/managed-workspaces.mjs";

export const WORKSPACES_ENV_DEFAULTS = Object.freeze({
  WORKSPACES_ENABLED: "false",
  ...MANAGED_WORKSPACE_DEFAULTS,
});

// The services whose staged overlay gets the component.
export const WORKSPACES_COMPONENT_SERVICES = Object.freeze(["worker", "portal"]);

// The service that exists only for workspaces.
export const WORKSPACES_SERVICE = "repo-cache";

export function workspacesEnabled(env) {
  const raw = env?.WORKSPACES_ENABLED;
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "true") return true;
  if (value === "false" || value === "") return false;
  throw new Error(`WORKSPACES_ENABLED must be true or false, not '${raw}'.`);
}

export function managedWorkspaces(env) {
  return managedWorkspaceConfig(env, workspacesEnabled(env));
}

// Also controls the legacy in-cluster NFS node pool.
export function legacyWorkspaceAttacherEnabled(env) {
  const managed = managedWorkspaces(env);
  return workspacesEnabled(env) && managed === null;
}

// Returns whether the worker/portal got a workspaces component, not whether
// it contains an attacher. Repo-cache is staged by the same selector.
export function stageWorkspacesComponent({ service, env, stagedServiceRoot, overlayName }) {
  const managed = managedWorkspaces(env);
  if (managed && (service === WORKSPACES_SERVICE || WORKSPACES_COMPONENT_SERVICES.includes(service))) {
    stageManagedWorkspacePatches({ service, config: managed, stagedServiceRoot, overlayName });
  }
  if (!WORKSPACES_COMPONENT_SERVICES.includes(service) || !workspacesEnabled(env)) return false;
  const name = managed ? "managed-workspaces" : "workspaces";
  const component = join(stagedServiceRoot, "components", name, "kustomization.yaml");
  if (!existsSync(component)) {
    throw new Error(`WORKSPACES_ENABLED=true, but ${service} has no workspaces component at ${component}.`);
  }
  const overlayPath = join(stagedServiceRoot, "overlays", overlayName, "kustomization.yaml");
  const overlay = readFileSync(overlayPath, "utf8");
  const marker = /^components:[ \t]*$/gm;
  if ((overlay.match(marker) ?? []).length !== 1) {
    throw new Error(`Expected exactly one components list in ${overlayPath}.`);
  }
  writeFileSync(overlayPath, overlay.replace(marker, `components:\n  - ../../components/${name}`));
  return true;
}
