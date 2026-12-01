import { assertCli, run } from "../../../scripts/lib/common.mjs";
import { ensureKubeContext } from "../../../scripts/lib/wait-rollout.mjs";
import { MANAGED_WORKSPACE_CLAIMS } from "../lib/managed-workspaces.mjs";

export async function beforeManagedWorkspaceManifests({ service, env, stagingDir, config }) {
  if (!config || !["worker", "portal", "repo-cache"].includes(service)) return;
  if (!env.AKS_CLUSTER_NAME || !env.RESOURCE_GROUP) {
    throw new Error("Managed workspace claim verification needs a configured AKS target; refusing the ambient kubectl context.");
  }
  assertCli("kubectl", "https://kubernetes.io/docs/tasks/tools/", ["version", "--client"]);
  const kubeEnv = await ensureKubeContext(env, stagingDir);
  checkManagedWorkspaceClaims({ config, namespace: env.NAMESPACE, kubeEnv, service });
}

export function checkManagedWorkspaceClaims({ config, namespace, kubeEnv, service, runFn = run }) {
  const get = (kind, name, optional = false) => {
    try {
      const { stdout } = runFn("kubectl", [
        "get", kind, name, "-n", namespace, "-o", "json", ...(optional ? ["--ignore-not-found"] : []),
      ], { env: kubeEnv, capture: true });
      return stdout.trim() ? JSON.parse(stdout) : null;
    } catch {
      throw new Error(`Could not verify managed workspace ${kind}; check target access and pre-provisioning.`);
    }
  };
  // Flux prunes resources absent from a new manifest inventory. Never let a
  // profile switch implicitly delete the legacy controller or data claim.
  if (get("pvc", "repo-cache-data", true) || get("daemonset", "pilotswarm-attacher", true)) {
    throw new Error("Managed workspace deployment refuses legacy workspace resources; use a fresh stamp or a separate offline migration.");
  }
  const deployed = get("deployment", "repo-cache", true);
  if (deployed) {
    const pod = deployed.spec?.template?.spec;
    const claim = (name) => pod?.volumes?.find((vol) => vol.name === name)?.persistentVolumeClaim?.claimName;
    const app = pod?.containers?.find((container) => container.name === "repo-service");
    if (deployed.metadata?.annotations?.["pilotswarm.dev/workspace-storage-backend"] !== "managed-nfs" ||
        claim("workspace-a") !== config.WORKSPACES_NFS_REPO_CLAIM ||
        claim("workspace-private") !== config.WORKSPACES_NFS_PRIVATE_CLAIM ||
        app?.env?.find((entry) => entry.name === "PS_WORKSPACE_NFS_LAYOUT_ID")?.value !== config.WORKSPACES_NFS_LAYOUT_ID) {
      throw new Error("Managed workspace deployment refuses a backend, writer claim, or layout change in place.");
    }
    if (service === "repo-cache" &&
        (deployed.spec?.replicas !== 0 || (deployed.status?.replicas ?? 0) !== 0)) {
      throw new Error("Managed workspace writer must be stopped and fenced offline before publishing repository service manifests.");
    }
  }
  for (const [deployment, name] of [["copilot-runtime-worker", "worker"], ["pilotswarm-portal", "portal"]]) {
    const pod = get("deployment", deployment, true)?.spec?.template?.spec;
    const app = pod?.containers?.find((container) => container.name === name);
    if (!app?.volumeMounts?.some((mount) => mount.mountPath === "/ws" || mount.mountPath.startsWith("/ws/"))) continue;
    const probe = pod.initContainers?.find((container) => container.name === "verify-workspaces");
    const layout = probe?.env?.find((entry) => entry.name === "PS_WORKSPACE_NFS_LAYOUT_ID")?.value;
    if (layout !== config.WORKSPACES_NFS_LAYOUT_ID ||
        [["a", "REPO"], ["home", "HOME"], ["shared", "SHARED"]].some(([root, key]) =>
          pod.volumes?.find((vol) => vol.name === `workspace-${root}`)?.persistentVolumeClaim?.claimName !== config[`WORKSPACES_NFS_${key}_CLAIM`])) {
      throw new Error("Managed workspace deployment refuses a backend, data claim, or layout change in place.");
    }
  }
  const volumes = new Set();
  const sources = new Set();
  for (const key of MANAGED_WORKSPACE_CLAIMS) {
    const claim = get("pvc", config[key]);
    const volumeName = claim?.spec?.volumeName;
    if (!volumeName || claim.status?.phase !== "Bound" || claim.metadata?.namespace !== namespace ||
        !claim.metadata?.uid || volumes.has(volumeName) || !claim.spec.accessModes?.includes("ReadWriteMany") ||
        (claim.spec.volumeMode ?? "Filesystem") !== "Filesystem") {
      throw new Error(`${key} requires a distinct bound ReadWriteMany filesystem PVC in the workspace namespace.`);
    }
    const volume = get("pv", volumeName);
    const ref = volume?.spec?.claimRef;
    // CSI handles are only a coarse alias check. The mounted filesystem and
    // storage endpoint still have to pass startup and operator qualification.
    const csi = volume?.spec?.csi;
    const attributes = csi?.volumeAttributes;
    const source = csi?.driver === "file.csi.azure.com" && attributes?.protocol === "nfs" && csi.volumeHandle
      ? `${csi.driver}:${csi.volumeHandle}`
      : volume?.spec?.nfs?.server && volume.spec.nfs?.path && `${volume.spec.nfs.server}:${volume.spec.nfs.path}`;
    if (volume?.spec?.persistentVolumeReclaimPolicy !== "Retain" || volume.status?.phase !== "Bound" ||
        !volume.spec.accessModes?.includes("ReadWriteMany") || (volume.spec.volumeMode ?? "Filesystem") !== "Filesystem" ||
        ref?.uid !== claim.metadata.uid || ref?.name !== config[key] || ref?.namespace !== namespace ||
        !source || sources.has(source)) {
      throw new Error(`${key} requires its own bound Retain NFS volume with a matching claim reference.`);
    }
    volumes.add(volumeName);
    sources.add(source);
  }
}
