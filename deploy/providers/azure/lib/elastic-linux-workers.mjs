import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { winWorkersEnabled } from "./settings.mjs";

export const LINUX_WORKER_ENV_DEFAULTS = Object.freeze({
  LINUX_WORKER_MODE: "legacy",
  LINUX_WORKER_MIN_NODES: "3",
  LINUX_WORKER_MAX_NODES: "10",
  LINUX_WORKER_SCALER_AUTH: "",
});

export const LINUX_WORKER_POOL = "linux-worker";

function nodeCount(env, key, min, max) {
  const raw = String(env[key] ?? LINUX_WORKER_ENV_DEFAULTS[key]).trim();
  const count = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(count) || count < min || count > max) {
    throw new Error(`${key} must be a whole number from ${min} to ${max}.`);
  }
  return count;
}

export function linuxWorkerSettings(env = {}) {
  const mode = String(env.LINUX_WORKER_MODE ?? "").trim() || "legacy";
  if (!["legacy", "fixed", "scale-up", "elastic"].includes(mode)) {
    throw new Error("LINUX_WORKER_MODE must be legacy, fixed, scale-up, or elastic.");
  }
  if (mode === "legacy") return { mode };
  if (winWorkersEnabled(env)) {
    throw new Error("The dedicated Linux worker profile cannot replace the Windows coordination host.");
  }
  const min = nodeCount(env, "LINUX_WORKER_MIN_NODES", 3, 1000);
  const max = nodeCount(env, "LINUX_WORKER_MAX_NODES", min, 1000);
  const autoscale = mode !== "fixed";
  const auth = String(env.LINUX_WORKER_SCALER_AUTH ?? "").trim();
  if (autoscale && (auth.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(auth))) {
    throw new Error("LINUX_WORKER_SCALER_AUTH must name a pre-provisioned TriggerAuthentication.");
  }
  const schema = String(env.PILOTSWARM_DUROXIDE_SCHEMA ?? "").trim();
  if (autoscale && schema && schema !== "ps_duroxide") {
    throw new Error("Linux worker scaling requires the supported ps_duroxide database schema.");
  }
  return { mode, min, max, autoscale, auth };
}

export function linuxWorkerParameters(module, env) {
  if (module !== "base-infra") return {};
  const config = linuxWorkerSettings(env);
  if (config.mode === "legacy") return {};
  return {
    linuxWorkerPoolEnabled: true,
    linuxWorkerMinCount: config.min,
    linuxWorkerMaxCount: config.autoscale ? config.max : config.min,
    linuxWorkerKedaEnabled: config.autoscale,
  };
}

const poolToleration = {
  key: "pilotswarm.dev/pool",
  operator: "Equal",
  value: LINUX_WORKER_POOL,
  effect: "NoSchedule",
};

function linuxWorkerScaler(config) {
  return {
    apiVersion: "keda.sh/v1alpha1",
    kind: "ScaledObject",
    metadata: { name: "copilot-runtime-worker" },
    spec: {
      scaleTargetRef: { name: "copilot-runtime-worker" },
      minReplicaCount: config.min,
      maxReplicaCount: config.max,
      advanced: {
        horizontalPodAutoscalerConfig: {
          behavior: {
            scaleDown: config.mode === "scale-up" ? { selectPolicy: "Disabled" } : {
              stabilizationWindowSeconds: 600,
              policies: [{ type: "Pods", value: 1, periodSeconds: 180 }],
            },
          },
        },
      },
      triggers: [{
        type: "postgresql",
        metricType: "AverageValue",
        metadata: {
          query: "SELECT ready + occupied FROM pilotswarm_scaling.linux_worker_demand",
          targetQueryValue: "3",
        },
        authenticationRef: { name: config.auth },
      }],
    },
  };
}

export function stageLinuxWorkers({ service, env, stagedServiceRoot, overlayName, legacyWorkspaceAttacher }) {
  if (service !== "worker") return;
  const config = linuxWorkerSettings(env);
  if (config.mode === "legacy") return;
  const dir = join(stagedServiceRoot, "overlays", overlayName);
  const overlayPath = join(dir, "kustomization.yaml");
  let overlay = readFileSync(overlayPath, "utf8");
  if ((overlay.match(/^resources:[ \t]*\r?$/gm) ?? []).length !== 1 || /^patches:/m.test(overlay)) {
    throw new Error(`Unexpected worker overlay layout in ${overlayPath}.`);
  }

  const patch = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: "copilot-runtime-worker" },
    spec: {
      ...(config.autoscale ? {} : { replicas: config.min }),
      strategy: { type: "RollingUpdate", rollingUpdate: { maxUnavailable: 1, maxSurge: 1 } },
      template: {
        spec: {
          nodeSelector: { "pilotswarm.dev/pool": LINUX_WORKER_POOL },
          tolerations: [poolToleration],
          affinity: {
            podAntiAffinity: {
              requiredDuringSchedulingIgnoredDuringExecution: [{
                labelSelector: { matchLabels: { "app.kubernetes.io/component": "worker", "app.kubernetes.io/name": "pilotswarm" } },
                topologyKey: "kubernetes.io/hostname",
              }],
            },
          },
          terminationGracePeriodSeconds: 180,
          containers: [{
            name: "worker",
            resources: { requests: { cpu: "4", memory: "16Gi" }, limits: { cpu: "7", memory: "24Gi" } },
            env: [
              { name: "PILOTSWARM_WORKER_CONCURRENCY", value: "4" },
              { name: "PILOTSWARM_WORKER_SHUTDOWN_TIMEOUT_MS", value: "120000" },
              { name: "PILOTSWARM_WORKER_SHUTDOWN_GRACE_MS", value: "15000" },
              { name: "PILOTSWARM_DISABLE_K8S_SCALING", value: "1" },
            ],
          }],
        },
      },
    },
  };
  writeFileSync(join(dir, "linux-worker-deployment.json"), JSON.stringify(patch, null, 2));
  overlay += "\npatches:\n  - path: linux-worker-deployment.json\n";
  if (legacyWorkspaceAttacher) {
    overlay += [
      "  - target:",
      "      kind: DaemonSet",
      "      name: pilotswarm-attacher",
      "    patch: |-",
      "      - op: add",
      "        path: /spec/template/spec/tolerations/-",
      `        value: ${JSON.stringify(poolToleration)}`,
      "",
    ].join("\n");
  }
  if (config.autoscale) {
    writeFileSync(join(dir, "linux-worker-scaler.json"), JSON.stringify(linuxWorkerScaler(config), null, 2));
    overlay = overlay.replace(/^resources:[ \t]*\r?$/m, "resources:\n  - linux-worker-scaler.json");
    overlay += [
      "  - target:",
      "      kind: Deployment",
      "      name: copilot-runtime-worker",
      "    patch: |-",
      "      - op: remove",
      "        path: /spec/replicas",
      "",
    ].join("\n");
  }
  writeFileSync(overlayPath, overlay);
}
