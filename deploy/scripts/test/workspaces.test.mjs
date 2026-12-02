// The session-workspaces switch (lib/workspaces.mjs) and the Kubernetes
// objects it ships: the repo-cache service, and the `workspaces` component the
// staged worker and portal overlays get when WORKSPACES_ENABLED=true.
//
// The render tests run `kubectl kustomize` on the staged trees, the same build
// Flux runs, and check the objects, not the YAML text. Without kubectl they skip.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { REPO_ROOT } from "../lib/common.mjs";
import { stageManifests } from "../lib/stage-manifests.mjs";
import { checkManagedWorkspaceClaims } from "../../providers/azure/deploy-steps/managed-workspaces.mjs";
import { managedWorkspaceSubnetParameters } from "../../providers/azure/lib/managed-workspaces.mjs";
import {
  legacyWorkspaceAttacherEnabled,
  managedWorkspaces,
  workspacesEnabled,
  WORKSPACES_ENV_DEFAULTS,
} from "../lib/workspaces.mjs";

const COMPONENT_LINE = "  - ../../components/workspaces";
const managedEnv = {
  WORKSPACES_ENABLED: "true",
  WORKSPACES_STORAGE_BACKEND: "managed-nfs",
  WORKSPACES_NFS_ISOLATION_CONFIRMED: "true",
  WORKSPACES_NFS_LAYOUT_ID: "a0b1c2d3-0123-4567-89ab-cdef12345678",
  WORKSPACES_NFS_REPO_CLAIM: "example-repos",
  WORKSPACES_NFS_HOME_CLAIM: "example-home",
  WORKSPACES_NFS_SHARED_CLAIM: "example-shared",
  WORKSPACES_NFS_PRIVATE_CLAIM: "example-private",
};
const PORTAL_OVERLAYS = [
  ["afd", "letsencrypt", "afd-letsencrypt"],
  ["afd", "akv", "afd-akv"],
  ["private", "akv", "private-akv"],
  ["public", "letsencrypt", "public-letsencrypt"],
];

function stampEnv(extra = {}) {
  return {
    EDGE_MODE: "public",
    TLS_SOURCE: "letsencrypt",
    FOUNDRY_ENDPOINT: "",
    IMAGE: "stub.azurecr.io/pilotswarm-worker:t1",
    NAMESPACE: "pilotswarm",
    KV_NAME: "stub-kv",
    WORKLOAD_IDENTITY_CLIENT_ID: "00000000-0000-0000-0000-000000000000",
    AZURE_TENANT_ID: "00000000-0000-0000-0000-000000000000",
    PORTAL_HOSTNAME: "stub.example.com",
    PILOTSWARM_USE_MANAGED_IDENTITY: "1",
    AZURE_STORAGE_ACCOUNT_URL: "https://stub.blob.core.windows.net/",
    AZURE_STORAGE_CONTAINER: "copilot-sessions",
    PILOTSWARM_TURN_TIMEOUT_MS: "2700000",
    PILOTSWARM_LIVE_TURN: "0",
    PILOTSWARM_CMS_FACTS_DATABASE_URL: "postgresql://u@h:5432/d?sslmode=require",
    PILOTSWARM_DB_AAD_USER: "stub",
    DATABASE_URL: "postgresql://u:p@h:5432/d?sslmode=require",
    PORTAL_AUTH_PROVIDER: "none",
    PORTAL_AUTH_ENTRA_TENANT_ID: "00000000-0000-0000-0000-000000000000",
    PORTAL_AUTH_ENTRA_CLIENT_ID: "00000000-0000-0000-0000-000000000000",
    PORTAL_AUTH_ALLOW_UNAUTHENTICATED: "false",
    PORTAL_AUTH_ENTRA_ADMIN_GROUPS: "__PS_UNSET__",
    PORTAL_AUTH_ENTRA_USER_GROUPS: "__PS_UNSET__",
    PORTAL_AUTHZ_DEFAULT_ROLE: "viewer",
    PORTAL_AUTHZ_ADMIN_GROUPS: "__PS_UNSET__",
    PORTAL_AUTHZ_USER_GROUPS: "__PS_UNSET__",
    ...extra,
  };
}

// A bring-your-own database adds the database-secrets component to the same
// components list; the two insertions must both land.
function byoEnv(extra = {}) {
  return stampEnv({
    DEPLOY_POSTGRES: "false",
    PILOTSWARM_USE_MANAGED_IDENTITY: "0",
    PILOTSWARM_DB_AAD_USER: undefined,
    DATABASE_URL: "postgresql://u:x@shared.invalid:5432/d?sslmode=require",
    PILOTSWARM_CMS_FACTS_DATABASE_URL: "postgresql://u:x@shared.invalid:5432/d?sslmode=require",
    DATABASE_URL_SECRET_VERSION: "a".repeat(32),
    PILOTSWARM_CMS_FACTS_DATABASE_URL_SECRET_VERSION: "b".repeat(32),
    ...extra,
  });
}

function stage(t, service, env) {
  const stagingDir = mkdtempSync(join(tmpdir(), "ps-workspaces-stage-"));
  t.after(() => rmSync(stagingDir, { recursive: true, force: true }));
  return stageManifests({ service, envName: "testenv", env, stagingDir });
}

const kubectlWorks = spawnSync("kubectl", ["version", "--client"], { encoding: "utf8" }).status === 0;

// Renders one overlay directory; objects keyed by "Kind/name".
//
// `kubectl kustomize` writes YAML only, and this suite uses no npm packages.
// `kubectl annotate --local` reads YAML and prints JSON without a cluster; it
// removes an annotation nobody sets, so the objects come out unchanged (bar an
// empty `metadata.annotations`). It prints one pretty object after another; a
// line that is exactly "{" starts each, since JSON strings hold no raw newline.
function render(t, overlayDir) {
  if (!kubectlWorks) {
    t.skip("kubectl is not installed");
    return null;
  }
  const opts = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 };
  const built = spawnSync("kubectl", ["kustomize", overlayDir], opts);
  assert.equal(built.status, 0, built.stderr);
  const json = spawnSync("kubectl", ["annotate", "--local", "-f", "-", "-o", "json", "pilotswarm.dev/render-probe-"], {
    ...opts,
    input: built.stdout,
    env: { ...process.env, KUBECONFIG: process.platform === "win32" ? "NUL" : "/dev/null" },
  });
  assert.equal(json.status, 0, json.stderr);
  const items = json.stdout.trim().split(/\n(?=\{\n)/).map((text) => JSON.parse(text));
  assert.equal(items.length, (built.stdout.match(/^kind: /gm) ?? []).length, "every rendered object came back");
  return Object.fromEntries(items.map((item) => [`${item.kind}/${item.metadata.name}`, item]));
}

const container = (deployment, name) => deployment.spec.template.spec.containers.find((c) => c.name === name);
const envOf = (c) => Object.fromEntries((c.env ?? []).map((e) => [e.name, e.value]));
const byName = (list, name) => (list ?? []).find((entry) => entry.name === name);
const hashed = (objects, kind, prefix) => Object.keys(objects).find((key) => key.startsWith(`${kind}/${prefix}-`));

test("workspacesEnabled: only true and false, default off", () => {
  assert.equal(workspacesEnabled({ WORKSPACES_ENABLED: "true" }), true);
  assert.equal(workspacesEnabled({ WORKSPACES_ENABLED: " TRUE " }), true);
  assert.equal(workspacesEnabled({ WORKSPACES_ENABLED: "false" }), false);
  assert.equal(workspacesEnabled({ WORKSPACES_ENABLED: "" }), false);
  assert.equal(workspacesEnabled({}), false);
  assert.equal(WORKSPACES_ENV_DEFAULTS.WORKSPACES_ENABLED, "false");
  // A typo must not silently mean "off".
  assert.throws(() => workspacesEnabled({ WORKSPACES_ENABLED: "yes" }), /WORKSPACES_ENABLED must be true or false/);
  assert.throws(() => workspacesEnabled({ WORKSPACES_ENABLED: "1" }), /WORKSPACES_ENABLED must be true or false/);
});

test("managed-nfs is opt-in and rejects an unsafe or incomplete selection", () => {
  assert.equal(managedWorkspaces({}), null);
  assert.equal(legacyWorkspaceAttacherEnabled({ WORKSPACES_ENABLED: "true" }), true);
  assert.equal(legacyWorkspaceAttacherEnabled({}), false);
  assert.equal(legacyWorkspaceAttacherEnabled(stampEnv(managedEnv)), false);
  for (const [extra, expected] of [
    [{ WORKSPACES_STORAGE_BACKEND: "nfs" }, /WORKSPACES_STORAGE_BACKEND/],
    [{ WORKSPACES_STORAGE_BACKEND: "legacy" }, /Managed workspace settings require/],
    [{ WORKSPACES_ENABLED: "false" }, /WORKSPACES_ENABLED=true/],
    [{ NAMESPACE: "other" }, /NAMESPACE=pilotswarm/],
    [{ WIN_WORKERS_ENABLED: "true" }, /WIN_WORKERS_ENABLED/],
    [{ WORKSPACES_NFS_ISOLATION_CONFIRMED: "false" }, /private endpoints and network isolation/],
    [{ WORKSPACES_NFS_LAYOUT_ID: "invalid" }, /WORKSPACES_NFS_LAYOUT_ID/],
    [{ WORKSPACES_NFS_SHARED_CLAIM: "bad/name" }, /WORKSPACES_NFS_SHARED_CLAIM/],
    [{ WORKSPACES_NFS_HOME_CLAIM: "" }, /WORKSPACES_NFS_HOME_CLAIM/],
    [{ WORKSPACES_NFS_PRIVATE_CLAIM: "example-repos" }, /must be distinct/],
    [{ WORKSPACES_NFS_PRIVATE_CLAIM: "repo-cache-data" }, /legacy repo-cache-data/],
  ]) {
    assert.throws(() => managedWorkspaces(stampEnv({ ...managedEnv, ...extra })), expected);
  }
});

test("managed-nfs preflight refuses unretained, aliased or legacy storage before publishing", () => {
  const config = managedWorkspaces(stampEnv(managedEnv));
  const objects = new Map();
  for (const name of ["example-repos", "example-shared", "example-home", "example-private"]) {
    objects.set(`pvc/${name}`, {
      metadata: { namespace: "pilotswarm", uid: name },
      spec: { volumeName: `pv-${name}`, accessModes: ["ReadWriteMany"] },
      status: { phase: "Bound" },
    });
    objects.set(`pv/pv-${name}`, {
      spec: {
        accessModes: ["ReadWriteMany"], persistentVolumeReclaimPolicy: "Retain",
        csi: { driver: "file.csi.azure.com", volumeHandle: name, volumeAttributes: { protocol: "nfs" } },
        claimRef: { namespace: "pilotswarm", name, uid: name },
      },
      status: { phase: "Bound" },
    });
  }
  const check = (service) => checkManagedWorkspaceClaims({
    config, namespace: "pilotswarm", kubeEnv: { KUBECONFIG: "fixture" }, service,
    runFn(bin, [command, kind, name], options) {
      assert.equal(bin, "kubectl");
      assert.equal(command, "get");
      assert.equal(options.env.KUBECONFIG, "fixture");
      const object = objects.get(`${kind}/${name}`);
      return { stdout: object ? JSON.stringify(object) : "" };
    },
  });
  assert.doesNotThrow(check);
  const privateVolume = objects.get("pv/pv-example-private");
  privateVolume.spec.persistentVolumeReclaimPolicy = "Delete";
  assert.throws(check, /WORKSPACES_NFS_PRIVATE_CLAIM requires its own bound Retain NFS volume/);
  privateVolume.spec.persistentVolumeReclaimPolicy = "Retain";
  privateVolume.spec.csi.volumeHandle = "example-repos";
  assert.throws(check, /its own bound Retain NFS volume/);
  privateVolume.spec.csi.volumeHandle = "example-private";
  privateVolume.spec.csi.volumeAttributes.protocol = "smb";
  assert.throws(check, /its own bound Retain NFS volume/);
  privateVolume.spec.csi.volumeAttributes.protocol = "nfs";
  objects.set("pvc/repo-cache-data", {});
  assert.throws(check, /refuses legacy workspace resources/);
  objects.delete("pvc/repo-cache-data");
  objects.set("deployment/repo-cache", {});
  assert.throws(check, /refuses a backend, writer claim, or layout change/);
  const writer = {
    metadata: { annotations: { "pilotswarm.dev/workspace-storage-backend": "managed-nfs" } },
    spec: { replicas: 1, template: { spec: {
      volumes: [
        { name: "workspace-a", persistentVolumeClaim: { claimName: "example-repos" } },
        { name: "workspace-private", persistentVolumeClaim: { claimName: "example-private" } },
      ],
      containers: [{ name: "repo-service", env: [
        { name: "PS_WORKSPACE_NFS_LAYOUT_ID", value: config.WORKSPACES_NFS_LAYOUT_ID },
      ] }],
    } } },
    status: { replicas: 1 },
  };
  objects.set("deployment/repo-cache", writer);
  assert.doesNotThrow(() => check("worker"));
  assert.throws(() => check("repo-cache"), /writer must be stopped and fenced offline/);
  writer.spec.replicas = 0;
  assert.throws(() => check("repo-cache"), /writer must be stopped and fenced offline/);
  writer.status.replicas = 0;
  assert.doesNotThrow(() => check("repo-cache"));
});

test("managed-nfs mounts only the public data shares directly in the Linux worker and portal, preserving overlays", (t) => {
  const worker = stage(t, "worker", byoEnv(managedEnv));
  const w = render(t, join(worker, "overlays/default"));
  if (!w) return;
  assert.equal(w["DaemonSet/pilotswarm-attacher"], undefined);
  const workerDeployment = w["Deployment/copilot-runtime-worker"];
  assert.ok(byName(container(workerDeployment, "worker").env, "DATABASE_URL")?.valueFrom?.secretKeyRef);
  assert.equal(envOf(container(workerDeployment, "worker")).ATTACHER_SOCKET, undefined);
  assert.equal(envOf(container(workerDeployment, "worker")).REPO_SERVICE_URL, "http://repo-cache.pilotswarm.svc.cluster.local:8080");
  const checkPod = (deployment, cname) => {
    const spec = deployment.spec.template.spec;
    const app = container(deployment, cname);
    const probe = byName(spec.initContainers, "verify-workspaces");
    assert.equal(probe.image, app.image);
    assert.equal(spec.nodeSelector["kubernetes.io/os"], "linux");
    assert.equal(envOf(probe).PS_WORKSPACE_NFS_LAYOUT_ID, managedEnv.WORKSPACES_NFS_LAYOUT_ID);
    assert.equal(probe.securityContext.runAsUser, 1000);
    assert.equal(app.securityContext.allowPrivilegeEscalation, false);
    const volumes = { a: "example-repos", home: "example-home", shared: "example-shared" };
    for (const [name, claim] of Object.entries(volumes)) {
      const vol = `workspace-${name}`;
      assert.deepEqual(byName(spec.volumes, vol).persistentVolumeClaim, { claimName: claim });
      assert.deepEqual(byName(app.volumeMounts, vol), { name: vol, mountPath: `/ws/${name}` });
      assert.equal(byName(probe.volumeMounts, vol).readOnly, true);
    }
    assert.equal(probe.volumeMounts.length, 3);
    assert.ok(!spec.volumes.some((volume) => volume.hostPath || volume.persistentVolumeClaim?.claimName === "example-private"));
    assert.ok(byName(app.volumeMounts, "secrets-store"));
  };
  checkPod(workerDeployment, "worker");
  for (const [edge, tls, overlay] of PORTAL_OVERLAYS) {
    const portal = stage(t, "portal", stampEnv({ ...managedEnv, EDGE_MODE: edge, TLS_SOURCE: tls }));
    const p = render(t, join(portal, "overlays", overlay));
    const deployment = p["Deployment/pilotswarm-portal"];
    checkPod(deployment, "portal");
    const app = container(deployment, "portal");
    assert.equal(envOf(app).PORTAL_WORKSPACE_ROOTS, "a=/ws/a,shared=/ws/shared,home=/ws/home");
    assert.equal(envOf(app).PORTAL_CANVAS_COMMANDS_RUNNER, "local");
    assert.equal(app.resources.limits.memory, "2Gi");
    assert.ok(Object.keys(p).some((key) => key.startsWith("Ingress/")));
  }
});

test("managed-nfs combines with the dedicated Linux pool without a legacy attacher", (t) => {
  for (const mode of ["fixed", "scale-up", "elastic"]) {
    const staged = stage(t, "worker", byoEnv({
      ...managedEnv, LINUX_WORKER_MODE: mode,
      LINUX_WORKER_MAX_NODES: "50", LINUX_WORKER_SCALER_AUTH: "worker-demand",
    }));
    const objects = render(t, join(staged, "overlays/default"));
    if (!objects) return;
    const worker = objects["Deployment/copilot-runtime-worker"].spec;
    assert.equal(worker.template.spec.nodeSelector["pilotswarm.dev/pool"], "linux-worker");
    assert.equal(worker.template.spec.nodeSelector["kubernetes.io/os"], "linux");
    assert.equal(byName(worker.template.spec.volumes, "workspace-a").persistentVolumeClaim.claimName, "example-repos");
    assert.equal(objects["DaemonSet/pilotswarm-attacher"], undefined);
    assert.equal(worker.replicas, mode === "fixed" ? 3 : undefined);
    assert.equal(objects["ScaledObject/copilot-runtime-worker"]?.spec.maxReplicaCount, mode === "fixed" ? undefined : 50);
  }
});

test("managed-nfs repo service is HTTP-only, fenced, and the sole consumer of the private claim", (t) => {
  const staged = stage(t, "repo-cache", stampEnv({ ...managedEnv, IMAGE: "stub.azurecr.io/pilotswarm-repo-cache:t1" }));
  const objects = render(t, join(staged, "overlays/default"));
  if (!objects) return;
  const deployment = objects["Deployment/repo-cache"];
  assert.equal(deployment.metadata.namespace, "pilotswarm");
  assert.equal(deployment.metadata.annotations["pilotswarm.dev/workspace-storage-backend"], "managed-nfs");
  assert.equal(deployment.spec.replicas, 1);
  assert.equal(deployment.spec.strategy.type, "Recreate");
  const spec = deployment.spec.template.spec;
  assert.equal(spec.nodeSelector["pilotswarm.dev/pool"], "workspace-writer");
  // Only the writer pool's toleration: the base's is gone, and no list directive is left in as an element.
  assert.deepEqual(spec.tolerations, [
    { key: "pilotswarm.dev/workspace-writer", operator: "Equal", value: "true", effect: "NoSchedule" },
  ]);
  assert.equal(spec.initContainers?.length ?? 0, 0);
  assert.deepEqual(spec.containers.map(({ name }) => name), ["repo-service"]);
  const app = spec.containers[0];
  assert.equal(app.image, "stub.azurecr.io/pilotswarm-repo-cache:t1");
  assert.deepEqual(app.command, ["node", "managed-repo-service.mjs"]);
  assert.deepEqual(app.securityContext.capabilities, { drop: ["ALL"], add: ["SETUID", "SETGID"] });
  assert.equal(app.securityContext.privileged, undefined);
  assert.equal(spec.automountServiceAccountToken, false);
  assert.equal(envOf(app).REPO_SERVICE_STATE_FILE, "/var/lib/repo-service/state.json");
  assert.equal(envOf(app).REPO_SERVICE_PUBLIC_URL, "http://repo-cache.pilotswarm.svc.cluster.local:8080");
  assert.equal(envOf(app).PS_WORKSPACE_NFS_LAYOUT_ID, managedEnv.WORKSPACES_NFS_LAYOUT_ID);
  assert.deepEqual(Object.fromEntries(app.volumeMounts.map(({ name, mountPath }) =>
    [mountPath, byName(spec.volumes, name).persistentVolumeClaim.claimName])), {
    "/ws/a": "example-repos",
    "/var/lib/repo-service": "example-private",
  });
  assert.deepEqual(objects["Service/repo-cache"].spec.ports.map(({ port }) => port), [8080]);
  const ingress = objects["NetworkPolicy/repo-cache"].spec.ingress;
  assert.deepEqual(ingress.flatMap(({ ports }) => ports.map(({ port }) => port)), [8080]);
  assert.equal(ingress[0].from[0].podSelector.matchLabels["app.kubernetes.io/component"], "worker");
  assert.ok(!Object.keys(objects).some((key) => /^(?:PersistentVolumeClaim|PersistentVolume|DaemonSet|Namespace)\//.test(key)));
});

for (const value of [undefined, "false"]) {
  test(`WORKSPACES_ENABLED=${value ?? "(unset)"}: no staged overlay gets the component`, (t) => {
    const extra = value === undefined ? {} : { WORKSPACES_ENABLED: value };
    const worker = stage(t, "worker", stampEnv(extra));
    assert.ok(!readFileSync(join(worker, "overlays/default/kustomization.yaml"), "utf8").includes(COMPONENT_LINE));
    for (const [edge, tls, overlay] of PORTAL_OVERLAYS) {
      const portal = stage(t, "portal", stampEnv({ EDGE_MODE: edge, TLS_SOURCE: tls, ...extra }));
      assert.ok(!readFileSync(join(portal, "overlays", overlay, "kustomization.yaml"), "utf8").includes(COMPONENT_LINE), overlay);
    }
  });
}

test("WORKSPACES_ENABLED=true: the worker and every portal overlay get the component once", (t) => {
  const on = { WORKSPACES_ENABLED: "true" };
  const worker = stage(t, "worker", stampEnv(on));
  const text = readFileSync(join(worker, "overlays/default/kustomization.yaml"), "utf8");
  assert.equal(text.split(COMPONENT_LINE).length - 1, 1);
  for (const [edge, tls, overlay] of PORTAL_OVERLAYS) {
    const portal = stage(t, "portal", stampEnv({ EDGE_MODE: edge, TLS_SOURCE: tls, ...on }));
    const portalText = readFileSync(join(portal, "overlays", overlay, "kustomization.yaml"), "utf8");
    assert.equal(portalText.split(COMPONENT_LINE).length - 1, 1, overlay);
  }
  // The source tree is never edited; only the staged copy.
  assert.ok(!readFileSync(join(REPO_ROOT, "deploy/providers/azure/gitops/worker/overlays/default/kustomization.yaml"), "utf8").includes(COMPONENT_LINE));
});

test("rendered worker: the attacher runs from the worker image; worker pods keep their base settings and gain the workspace ones", (t) => {
  const worker = stage(t, "worker", stampEnv({ WORKSPACES_ENABLED: "true" }));
  const objects = render(t, join(worker, "overlays/default"));
  if (!objects) return;
  const attacher = objects["DaemonSet/pilotswarm-attacher"];
  assert.ok(attacher, "the attacher DaemonSet is rendered");
  assert.equal(attacher.metadata.namespace, "pilotswarm");
  const attacherContainer = container(attacher, "attacher");
  assert.equal(attacherContainer.image, "stub.azurecr.io/pilotswarm-worker:t1");
  assert.equal(attacher.spec.template.spec.hostNetwork, true);
  assert.equal(attacher.spec.template.spec.dnsPolicy, "ClusterFirstWithHostNet");
  assert.equal(attacherContainer.securityContext.privileged, true);
  assert.equal(byName(attacherContainer.volumeMounts, "mounts").mountPropagation, "Bidirectional");

  const deployment = objects["Deployment/copilot-runtime-worker"];
  const spec = deployment.spec.template.spec;
  const worker0 = container(deployment, "worker");
  const env = envOf(worker0);
  assert.equal(worker0.image, "stub.azurecr.io/pilotswarm-worker:t1");
  // Base entries survive the strategic merge.
  for (const name of ["POD_NAME", "RUST_LOG", "PS_MODEL_PROVIDERS_PATH"]) assert.ok(byName(worker0.env, name), name);
  for (const name of ["copilot-home", "secrets-store", "model-providers"]) assert.ok(byName(spec.volumes, name), name);
  // And the workspace ones arrive.
  assert.equal(env.PILOTSWARM_EXTENSION_MODULES, "/app/packages/sdk/examples/repo-workspaces/index.mjs");
  assert.equal(env.PLUGIN_DIRS, "/app/packages/sdk/examples/repo-workspaces/plugin");
  assert.equal(byName(worker0.volumeMounts, "workspaces").mountPath, "/ws");
  assert.equal(byName(worker0.volumeMounts, "workspaces").mountPropagation, "HostToContainer");
  assert.equal(spec.terminationGracePeriodSeconds, 90);
  // The worker reaches the attacher through the folder the attacher listens in.
  const socketDir = byName(spec.volumes, "attacher-socket").hostPath.path;
  assert.equal(byName(attacher.spec.template.spec.volumes, "socket").hostPath.path, socketDir);
  assert.equal(env.ATTACHER_SOCKET, envOf(attacherContainer).ATTACHER_SOCKET);
  assert.ok(env.ATTACHER_SOCKET.startsWith(`${byName(worker0.volumeMounts, "attacher-socket").mountPath}/`));
  // The folder the attacher mounts into is the one worker pods see at /ws.
  assert.equal(byName(spec.volumes, "workspaces").hostPath.path, envOf(attacherContainer).ATTACHER_MOUNT_BASE);
  assert.equal(byName(attacher.spec.template.spec.volumes, "mounts").hostPath.path, envOf(attacherContainer).ATTACHER_MOUNT_BASE);
});

test("rendered worker with a bring-your-own database: both staged components apply", (t) => {
  const worker = stage(t, "worker", byoEnv({ WORKSPACES_ENABLED: "true" }));
  const text = readFileSync(join(worker, "overlays/default/kustomization.yaml"), "utf8");
  assert.ok(text.includes("../../components/database-secrets") && text.includes(COMPONENT_LINE));
  const objects = render(t, join(worker, "overlays/default"));
  if (!objects) return;
  const worker0 = container(objects["Deployment/copilot-runtime-worker"], "worker");
  assert.ok(byName(worker0.env, "DATABASE_URL")?.valueFrom?.secretKeyRef, "the database URL still comes from its Secret");
  assert.ok(byName(worker0.env, "PILOTSWARM_EXTENSION_MODULES"));
  assert.ok(objects["DaemonSet/pilotswarm-attacher"]);
});

for (const [edge, tls, overlay] of PORTAL_OVERLAYS) {
  test(`rendered portal/${overlay}: PLUGIN_DIRS keeps the app plugin and adds the sample's`, (t) => {
    const off = stage(t, "portal", stampEnv({ EDGE_MODE: edge, TLS_SOURCE: tls }));
    const on = stage(t, "portal", stampEnv({ EDGE_MODE: edge, TLS_SOURCE: tls, WORKSPACES_ENABLED: "true" }));
    const before = render(t, join(off, "overlays", overlay));
    if (!before) return;
    const after = render(t, join(on, "overlays", overlay));
    const base = envOf(container(before["Deployment/pilotswarm-portal"], "portal")).PLUGIN_DIRS;
    const patched = envOf(container(after["Deployment/pilotswarm-portal"], "portal")).PLUGIN_DIRS;
    // The patch restates the base list; if the base changes, this catches the drift.
    assert.deepEqual(patched.split(","), [...base.split(","), "/app/packages/sdk/examples/repo-workspaces/plugin"]);
    // Canvas commands come only with the component.
    assert.equal(envOf(container(before["Deployment/pilotswarm-portal"], "portal")).PORTAL_CANVAS_COMMANDS_RUNNER, undefined);
  });

  test(`rendered portal/${overlay}: the Workspace tab sees the workers' roots at the workers' paths`, (t) => {
    const portal = stage(t, "portal", stampEnv({ EDGE_MODE: edge, TLS_SOURCE: tls, WORKSPACES_ENABLED: "true" }));
    const worker = stage(t, "worker", stampEnv({ WORKSPACES_ENABLED: "true" }));
    const portalObjects = render(t, join(portal, "overlays", overlay));
    if (!portalObjects) return;
    const workerObjects = render(t, join(worker, "overlays/default"));
    const deployment = portalObjects["Deployment/pilotswarm-portal"];
    const portal0 = container(deployment, "portal");
    const worker0 = container(workerObjects["Deployment/copilot-runtime-worker"], "worker");
    const workerEnv = envOf(worker0);
    // Every root a worker has, by the same name and path.
    const workerRoots = [workerEnv.PS_WORKSPACE_ROOTS, workerEnv.PS_PLAIN_ROOTS, workerEnv.PS_HOME_ROOT].join(",").split(",").sort();
    assert.deepEqual(envOf(portal0).PORTAL_WORKSPACE_ROOTS.split(",").sort(), workerRoots);
    // The same mount: the attacher's folder at the workers' /ws.
    const mount = byName(portal0.volumeMounts, "workspaces");
    assert.equal(mount.mountPath, byName(worker0.volumeMounts, "workspaces").mountPath);
    assert.equal(mount.mountPropagation, "HostToContainer");
    const attacher = container(workerObjects["DaemonSet/pilotswarm-attacher"], "attacher");
    assert.equal(byName(deployment.spec.template.spec.volumes, "workspaces").hostPath.path, envOf(attacher).ATTACHER_MOUNT_BASE);
    // Base entries survive the strategic merge.
    for (const name of ["PORTAL_MODE", "PS_MODEL_PROVIDERS_PATH"]) assert.ok(byName(portal0.env, name), name);
    // Canvas apps may run their declared git commands (Dockerfile.portal installs git).
    assert.equal(envOf(portal0).PORTAL_CANVAS_COMMANDS_RUNNER, "local");
    // Room for whole-file calls: 2 GiB, and the base's request is kept.
    assert.equal(portal0.resources?.limits?.memory, "2Gi");
    assert.ok(portal0.resources?.requests?.memory, "the base memory request is kept");
    assert.ok(deployment.spec.template.spec.volumes.length > 1, "the base volumes are kept");
    // Behind NGINX, a whole file (20 MB as base64, about 27 MB) must fit one request.
    const ingress = Object.entries(portalObjects).find(([key]) => key.startsWith("Ingress/"))?.[1];
    if (edge !== "afd") {
      const size = ingress?.metadata?.annotations?.["nginx.ingress.kubernetes.io/proxy-body-size"];
      assert.ok(size && parseInt(size, 10) >= 28, `${overlay}: NGINX proxy-body-size ${size} holds a 20 MB file`);
    }
  });
}

test("rendered repo-cache: one image in all three containers, the exports mounted, no Namespace of its own", (t) => {
  const root = stage(t, "repo-cache", { IMAGE: "stub.azurecr.io/pilotswarm-repo-cache:t1" });
  const objects = render(t, join(root, "overlays/default"));
  if (!objects) return;
  assert.ok(!Object.keys(objects).some((key) => key.startsWith("Namespace/")), "the worker's kustomization owns the namespace");
  const deployment = objects["Deployment/repo-cache"];
  const spec = deployment.spec.template.spec;
  assert.equal(deployment.metadata.namespace, "pilotswarm");
  assert.equal(deployment.spec.strategy.type, "Recreate");
  assert.equal(spec.containers[0].name, "repo-service", "the deploy tool checks the first container's image tag");
  for (const c of [...spec.initContainers, ...spec.containers]) assert.equal(c.image, "stub.azurecr.io/pilotswarm-repo-cache:t1", c.name);
  assert.equal(container(deployment, "nfs").securityContext.privileged, true);
  const exportsKey = hashed(objects, "ConfigMap", "repo-cache-exports");
  assert.ok(exportsKey);
  assert.equal(byName(spec.volumes, "exports").configMap.name, exportsKey.split("/")[1]);
  assert.equal(byName(spec.volumes, "nfs-root").emptyDir.medium, "Memory");
  assert.ok(objects["PersistentVolumeClaim/repo-cache-data"]);
  assert.ok(objects["NetworkPolicy/repo-cache"]);
});

test("the repo pod lands on the repocache pool, and only it tolerates that pool's taint", (t) => {
  // aks.bicep declares the pool; the repo pod must select its label and
  // tolerate its taint, and the attacher must not land there (no workers).
  const bicep = readFileSync(join(REPO_ROOT, "deploy/providers/azure/services/base-infra/bicep/aks.bicep"), "utf8");
  const pool = bicep.slice(bicep.indexOf("name: 'repocache'"));
  const label = /nodeLabels: \{\s*'([^']+)': '([^']+)'/.exec(pool);
  const taint = /nodeTaints: \[\s*'([^=]+)=([^:]+):(\w+)'/.exec(pool);
  assert.ok(label && taint, "aks.bicep declares the repocache pool's label and taint");

  const repo = stage(t, "repo-cache", { IMAGE: "stub.azurecr.io/pilotswarm-repo-cache:t1" });
  const r = render(t, join(repo, "overlays/default"));
  if (!r) return;
  const spec = r["Deployment/repo-cache"].spec.template.spec;
  assert.equal(spec.nodeSelector[label[1]], label[2]);
  assert.ok(spec.tolerations.some((tol) => tol.key === taint[1] && tol.value === taint[2] && tol.effect === taint[3]));

  const worker = stage(t, "worker", stampEnv({ WORKSPACES_ENABLED: "true" }));
  const w = render(t, join(worker, "overlays/default"));
  const attacherTolerations = w["DaemonSet/pilotswarm-attacher"].spec.template.spec.tolerations ?? [];
  assert.ok(!attacherTolerations.some((tol) => tol.key === taint[1] || tol.operator === "Exists" && !tol.key));
});

test("aks.bicep adds the repocache pool as its own agent pool resource, never in agentPoolProfiles", () => {
  // AKS refuses a new pool in agentPoolProfiles on an existing cluster ("A new
  // agent pool was introduced. Adding agent pools to an existing cluster is not
  // allowed through managed cluster operations"): the stamp's first deploy
  // failed on it, and `az deployment group validate` against the live cluster
  // reproduced it. Only the agentPools resource passes.
  const bicep = readFileSync(join(REPO_ROOT, "deploy/providers/azure/services/base-infra/bicep/aks.bicep"), "utf8");
  const profiles = bicep.slice(bicep.indexOf("agentPoolProfiles:"), bicep.indexOf("addonProfiles:"));
  assert.ok(profiles.length > 0 && !profiles.includes("repocache"), "the cluster's pool list does not name repocache");
  assert.match(bicep, /resource \w+ 'Microsoft\.ContainerService\/managedClusters\/agentPools@[^']+' = if \(repoCachePoolEnabled\) \{\s*parent: aks\s*name: 'repocache'/);
  // The Flux extension waits for the pool: its write starts an AKS add-on
  // update, and a pool write that overlaps it failed on the stamp
  // ("EtagMismatch ... Another operation is in progress").
  const extension = bicep.slice(bicep.indexOf("resource fluxExtension"));
  assert.match(extension.slice(0, extension.indexOf("\n}")), /dependsOn: \[\s*repoCachePool\s+linuxWorkerPool\s*\]/);
  assert.match(bicep, /resource linuxWorkerPool '[^']+' = if \(linuxWorkerPoolEnabled\) \{\s*parent: aks\s*name: 'linuxwork'\s*dependsOn: \[\s*repoCachePool\s*\]/);
});

test("managed NFS subnets: off by default, and the endpoints admit NFS only from the authorized node subnets", () => {
  const read = (file) => readFileSync(join(REPO_ROOT, "deploy/providers/azure/services/base-infra/bicep", file), "utf8");
  const vnet = read("vnet.bicep");
  const main = read("main.bicep");
  assert.match(main, /^param workspaceNfsSubnetsEnabled bool = false$/m);
  assert.match(main, /module Vnet '\.\/vnet\.bicep'[\s\S]*?workspaceNfsSubnetsEnabled: workspaceNfsSubnetsEnabled\s*\}/);
  assert.match(vnet, /^param workspaceNfsSubnetsEnabled bool = false$/m);
  assert.deepEqual(managedWorkspaceSubnetParameters("base-infra", { WORKSPACES_NFS_SUBNETS: "true" }), { workspaceNfsSubnetsEnabled: true });
  assert.deepEqual(managedWorkspaceSubnetParameters("portal", { WORKSPACES_NFS_SUBNETS: "true" }), {});
  // Appended after every other subnet, so no subnet's position moves.
  assert.match(vnet, /winWorkersEnabled \? winWorkersSubnetEntry : \[\],\s*workspaceNfsSubnetsEnabled \? workspaceNfsSubnetEntries : \[\]\s*\)/);
  const entries = vnet.slice(vnet.indexOf("var workspaceNfsSubnetEntries"), vnet.indexOf("var allSubnets"));
  for (const subnet of ["workspaceNfsDataEndpointSubnet", "workspaceNfsPrivateEndpointSubnet"]) {
    // Endpoint network policies on, or the NSG doesn't filter the endpoints' traffic.
    assert.match(entries, new RegExp(`name: ${subnet}Name\\s*properties: \\{\\s*addressPrefix: ${subnet}Prefix\\s*` +
      `privateEndpointNetworkPolicies: 'Enabled'\\s*networkSecurityGroup: \\{\\s*id: ${subnet}Nsg\\.id`));
  }
  const nsg = (name) => {
    const start = vnet.indexOf(`resource ${name} `);
    return vnet.slice(start, vnet.indexOf("\n}\n", start));
  };
  const data = nsg("workspaceNfsDataEndpointSubnetNsg");
  assert.match(data, /sourceAddressPrefixes: \[\s*aksSubnetPrefix\s*workspaceWriterSubnetPrefix\s*\][\s\S]*destinationPortRange: '2049'/);
  const privateExport = nsg("workspaceNfsPrivateEndpointSubnetNsg");
  assert.match(privateExport, /sourceAddressPrefix: workspaceWriterSubnetPrefix\s*sourcePortRange: '\*'\s*destinationAddressPrefix: workspaceNfsPrivateEndpointSubnetPrefix\s*destinationPortRange: '2049'/);
  assert.ok(!privateExport.includes("aksSubnetPrefix"), "no worker node reaches the private export");
  for (const block of [data, privateExport]) assert.match(block, /^\s*workspaceNfsDenyOtherVnetRule\s*$/m);
  assert.match(vnet, /var workspaceNfsDenyOtherVnetRule = \{\s*name: 'DenyOtherVnetInbound'\s*properties: \{\s*priority: 4000\s*direction: 'Inbound'\s*access: 'Deny'\s*protocol: '\*'\s*sourceAddressPrefix: 'VirtualNetwork'/);
  // The defaults lie in the address space and overlap no other subnet.
  const cidr = (value) => {
    const [address, bits] = value.split("/");
    const first = address.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
    return { first, last: first + 2 ** (32 - Number(bits)) - 1 };
  };
  const defaults = Object.fromEntries([...vnet.matchAll(/^param (\w+SubnetPrefix) string = '([\d./]+)'$/gm)].map(([, name, value]) => [name, cidr(value)]));
  const space = cidr(/^param addressSpace string = '([\d./]+)'$/m.exec(vnet)[1]);
  for (const name of ["workspaceWriterSubnetPrefix", "workspaceNfsDataEndpointSubnetPrefix", "workspaceNfsPrivateEndpointSubnetPrefix"]) {
    const range = defaults[name];
    assert.ok(range && range.first >= space.first && range.last <= space.last, `${name} lies in the VNet`);
    for (const [other, otherRange] of Object.entries(defaults)) {
      if (other !== name) assert.ok(range.last < otherRange.first || otherRange.last < range.first, `${name} overlaps ${other}`);
    }
  }
});

test("the dedicated D8 profile matches the node taint and preserves KEDA replica ownership", (t) => {
  for (const mode of ["fixed", "scale-up", "elastic"]) {
    const worker = stage(t, "worker", stampEnv({
      WORKSPACES_ENABLED: "true",
      LINUX_WORKER_MODE: mode,
      LINUX_WORKER_MAX_NODES: "50",
      LINUX_WORKER_SCALER_AUTH: "worker-demand",
    }));
    const overlay = join(worker, "overlays/default");
    const patch = JSON.parse(readFileSync(join(overlay, "linux-worker-deployment.json"), "utf8"));
    const isFixed = mode === "fixed";
    assert.equal(patch.spec.replicas, isFixed ? 3 : undefined);
    assert.equal(existsSync(join(overlay, "linux-worker-scaler.json")), !isFixed);
    if (!isFixed) {
      const { spec } = JSON.parse(readFileSync(join(overlay, "linux-worker-scaler.json"), "utf8"));
      assert.equal(spec.minReplicaCount, 3);
      assert.equal(spec.maxReplicaCount, 50);
      assert.equal(spec.triggers[0].authenticationRef.name, "worker-demand");
      assert.equal(spec.triggers[0].metadata.targetQueryValue, "3");
      const { scaleDown } = spec.advanced.horizontalPodAutoscalerConfig.behavior;
      assert.equal(scaleDown.selectPolicy, mode === "scale-up" ? "Disabled" : undefined);
      assert.equal(scaleDown.stabilizationWindowSeconds, mode === "elastic" ? 600 : undefined);
    }

    const objects = render(t, overlay);
    if (!objects) return;
    const spec = objects["Deployment/copilot-runtime-worker"].spec;
    assert.equal(spec.replicas, isFixed ? 3 : undefined);
    assert.equal(spec.template.spec.nodeSelector["pilotswarm.dev/pool"], "linux-worker");
    assert.equal(spec.template.spec.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution[0].topologyKey,
      "kubernetes.io/hostname");
    assert.equal(spec.template.spec.terminationGracePeriodSeconds, 180);
    const runtime = spec.template.spec.containers.find(({ name }) => name === "worker");
    assert.equal(envOf(runtime).PILOTSWARM_WORKER_CONCURRENCY, "4");
    assert.equal(envOf(runtime).PILOTSWARM_ORCHESTRATION_CONCURRENCY, undefined);
    assert.equal(envOf(runtime).PILOTSWARM_DISABLE_K8S_SCALING, "1");
    assert.equal(runtime.resources.requests.memory, "16Gi");
    const attacher = objects["DaemonSet/pilotswarm-attacher"].spec.template.spec;
    const workerTaint = spec.template.spec.tolerations.find(({ key }) => key === "pilotswarm.dev/pool");
    assert.deepEqual(workerTaint, { key: "pilotswarm.dev/pool", operator: "Equal", value: "linux-worker", effect: "NoSchedule" });
    assert.ok(attacher.tolerations.some(({ key, value }) => key === workerTaint.key && value === workerTaint.value));
    if (!isFixed) assert.equal(objects["ScaledObject/copilot-runtime-worker"].metadata.namespace, "pilotswarm");
  }
});

test("the pieces agree: roots, exports, paths, service address and sample files", (t) => {
  const worker = stage(t, "worker", stampEnv({ WORKSPACES_ENABLED: "true" }));
  const repo = stage(t, "repo-cache", { IMAGE: "stub.azurecr.io/pilotswarm-repo-cache:t1" });
  const w = render(t, join(worker, "overlays/default"));
  if (!w) return;
  const r = render(t, join(repo, "overlays/default"));

  const attacherEnv = envOf(container(w["DaemonSet/pilotswarm-attacher"], "attacher"));
  const workerEnv = envOf(container(w["Deployment/copilot-runtime-worker"], "worker"));
  const repoDeployment = r["Deployment/repo-cache"];
  const serviceEnv = envOf(container(repoDeployment, "repo-service"));
  const service = r["Service/repo-cache"];

  // Each root the worker knows is a root the attacher mounts, at the same
  // path through /mnt/ps -> /ws, from an export the NFS server has.
  const attacherRoots = Object.fromEntries(attacherEnv.ATTACHER_ROOTS.split(",").map((entry) => {
    const [name, target] = entry.split("=");
    const [host, exportPath] = target.split(":");
    return [name, { host, exportPath }];
  }));
  const workerRoots = [...workerEnv.PS_WORKSPACE_ROOTS.split(","), ...workerEnv.PS_PLAIN_ROOTS.split(","), ...workerEnv.PS_HOME_ROOT.split(",")]
    .map((entry) => entry.split("="));
  assert.deepEqual(workerRoots.map(([name]) => name).sort(), Object.keys(attacherRoots).sort());
  // Each person's folder (section 4.11): one home root, and the default extra
  // folders every session gets are plain roots the workers serve.
  assert.equal(workerEnv.PS_HOME_ROOT, "home=/ws/home");
  const plainNames = workerEnv.PS_PLAIN_ROOTS.split(",").map((entry) => entry.split("=")[0]);
  for (const name of workerEnv.PS_DEFAULT_EXTRAS.split(",")) assert.ok(plainNames.includes(name), `default extra folder ${name} is a plain root`);
  const exportsText = r[hashed(r, "ConfigMap", "repo-cache-exports")].data["pilotswarm.exports"];
  const exported = exportsText.split("\n").filter((line) => line.trim() && !line.startsWith("#")).map((line) => line.split(/\s+/)[0]);
  for (const [name, path] of workerRoots) {
    assert.equal(path, `/ws/${name}`, "a root's path in worker pods is /ws/<root>");
    // Same path on the repo pod and on the workers (section 5.1).
    assert.equal(attacherRoots[name].exportPath, path);
    assert.ok(exported.includes(path), `${path} is exported`);
    assert.equal(attacherRoots[name].host, `${service.metadata.name}.${service.metadata.namespace}.svc.cluster.local`);
  }
  assert.equal(serviceEnv.REPO_SERVICE_ROOT, "/ws/a");
  assert.equal(`/ws/${serviceEnv.REPO_SERVICE_ROOT_NAME}`, serviceEnv.REPO_SERVICE_ROOT);
  assert.ok(workerEnv.PS_WORKSPACE_ROOTS.split(",").includes(`${serviceEnv.REPO_SERVICE_ROOT_NAME}=${serviceEnv.REPO_SERVICE_ROOT}`));

  // Workers call the repo service at the address it gives its own sandbox remotes.
  const http = byName(service.spec.ports, "http").port;
  const url = `http://${service.metadata.name}.${service.metadata.namespace}.svc.cluster.local:${http}`;
  assert.equal(workerEnv.REPO_SERVICE_URL, url);
  assert.equal(serviceEnv.REPO_SERVICE_PUBLIC_URL, url);
  assert.equal(byName(service.spec.ports, "nfs").port, 2049);

  // The network policy lets worker pods in on the service port.
  const policy = r["NetworkPolicy/repo-cache"];
  const workerLabels = w["Deployment/copilot-runtime-worker"].spec.template.metadata.labels;
  const httpRule = policy.spec.ingress.find((rule) => rule.ports.some((p) => p.port === http));
  const selector = httpRule.from[0].podSelector.matchLabels;
  for (const [key, value] of Object.entries(selector)) assert.equal(workerLabels[key], value, key);

  // Files the settings name exist in the sample, which the worker image copies.
  const sample = join(REPO_ROOT, "packages/sdk/examples/repo-workspaces");
  const inImage = (path) => join(sample, path.replace("/app/packages/sdk/examples/repo-workspaces/", ""));
  assert.ok(existsSync(inImage(workerEnv.PILOTSWARM_EXTENSION_MODULES)));
  assert.ok(existsSync(join(inImage(workerEnv.PLUGIN_DIRS), "plugin.json")));
  const helper = serviceEnv.REPO_SERVICE_CREDENTIAL_HELPER.replace(/^!node /, "");
  assert.ok(existsSync(inImage(helper)), helper);
  const attacherScript = container(w["DaemonSet/pilotswarm-attacher"], "attacher").command.at(-1);
  assert.ok(existsSync(inImage(attacherScript)), attacherScript);
  // The repos the service mirrors are well-formed JSON with a sandbox remote.
  const repos = JSON.parse(serviceEnv.REPO_SERVICE_REPOS);
  assert.equal(repos.duroxide.upstream, "https://github.com/microsoft/duroxide.git");
  assert.equal(repos.duroxide.sandbox, true);
  // tfenv carries agents in .github/agents: the sample for adopted repo agents.
  assert.equal(repos.tfenv.upstream, "https://github.com/tfutils/tfenv.git");
  assert.equal(repos.tfenv.sandbox, true);
  assert.equal(repos.tfenv.adopt.agents, true);
  // The test stamp removes idle clones after 6 hours, not the service's
  // default 7 days; the service refuses a value that is not a number.
  assert.equal(serviceEnv.REPO_SERVICE_IDLE_CLONE_HOURS, "6");
});
