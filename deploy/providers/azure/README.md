# Azure deployment provider

This directory holds the reusable Azure deployment templates for PilotSwarm:

- `envs/template.env` supplies safe defaults and placeholders for a new stamp.
- `services/` contains the Bicep modules and service manifest.
- `gitops/` contains the Kustomize and Flux manifests.
- `secret-store/` is a Key Vault store for personal keys that the portal image
  carries and loads only when `PILOTSWARM_PERSONAL_SECRET_STORE_MODULE` names
  it; see its [README](secret-store/README.md).
- `disk-controller/` is the disk controller and credential broker for a
  Windows worker pool, with its image, manifests and TLS deploy step. The
  `disk-controller` service deploys it only with `WIN_WORKERS_ENABLED=true`;
  see its [README](disk-controller/README.md).
- `linux-worker/` is the coordination host's extension module, a package with
  its own lockfile, which the worker image carries and loads only when
  `PILOTSWARM_EXTENSION_MODULES` names it: the Linux worker beside a pool of
  owner-only Windows workers sends their owners' capacity requests to the disk
  controller, and runs everything but the owners' work, the portal's sessions
  included; see its [README](linux-worker/README.md).
- `windows/` builds the Windows worker image and holds the services, scripts
  and upgrade steps of a Windows worker pool; nothing uses it unless a
  deployment builds that image. See its [README](windows/README.md).
- `deploy-steps/` holds what Bicep alone can't do for some settings:
  `policy-restricted.mjs` for `AZURE_POLICY_RESTRICTED=true`, and for the Windows worker pool
  (`WIN_WORKERS_ENABLED=true`, see "Optional: Windows worker pool" in
  [deploy/scripts/README.md](../../scripts/README.md)) `win-workers.mjs` and
  the database role Job (`Setup-WinWorkerDbRole.mjs`, staged and run by
  `db-role-job.mjs`).
- `lib/` holds the rest of those two profiles' logic that the shared scripts
  in `deploy/scripts/` use: their settings, Bicep parameters (the Windows
  workers' `userData` among them), combination checks, overlay values and the
  coordination host's staging. The scripts only call it; see its
  [README](lib/README.md).
- `entra/` holds the portal Entra app's roles for application identities,
  which `deploy/scripts/auth/Setup-PortalAuth.ps1 -WorkerRoles` and
  `Set-PortalAuthAssignments.ps1` dot-source; see its [README](entra/README.md).

The entry points remain `deploy/scripts/new-env.mjs` and
`deploy/scripts/deploy.mjs`. They currently support `DEPLOY_PROVIDER=azure`.
Each stamp gets a standalone configuration at
`deploy/envs/local/<name>/.env`; the entire `local/` directory is gitignored.
Keep subscription IDs, credentials, access rules, resource names, and endpoints
there. Changes to this provider's templates affect new stamps and
future deployments, but do not rewrite an existing stamp's local configuration.

Scaffold an environment with `npm run deploy:new-env -- <name> --subscription <id> --tenant-id <tenant-id> --location <region>` and inspect
its generated configuration before running `npm run deploy -- all <name>`.
The deploy command provisions Azure resources, pushes worker and portal images
to that stamp's Azure Container Registry, and applies the GitOps manifests.
The **Create release** workflow deploys its tested source after publishing the
GitHub tarballs. An ordinary merge or an independently created tag does not
deploy. See [deployment operations](../../../.github/DEPLOYMENT.md) and
[local CI setup](../../../docs/developer/contributing/local-ci-and-tests.md).

`EDGE_MODE=public` uses AKS managed Azure CNI Overlay networking and the
application-routing NGINX public LoadBalancer. The rollout assigns an Azure
regional DNS label, and cert-manager obtains a Let's Encrypt certificate for
that hostname. The portal must use Entra sign-in, and the provisioned
PostgreSQL server accepts Entra authentication only when the built-in PostgreSQL
option is used. This mode creates no
dedicated VNet, App Gateway, Front Door, or VPN Gateway. Azure still supplies
an AKS-managed VNet for the nodes.

The manual `Deploy Azure stamp` GitHub Action uses the protected
`azure-deploy` GitHub Environment. Put the complete, standalone stamp `.env`
file in the environment secret `AZURE_DEPLOY_ENV`; put its Foundry deployments
array and model-provider catalog in `AZURE_FOUNDRY_DEPLOYMENTS_JSON` and
`AZURE_MODEL_PROVIDERS_JSON`. Set `"type": "openai"` and `"wireApi": "responses"`
on its Foundry provider so Terra can use tools with reasoning enabled.
A model entry can set its own `wireApi`, and the model's value wins. So a
GPT-5.4 deployment next to Terra can stay on Chat Completions with
`{ "name": "gpt-5.4", "wireApi": "completions" }`. The same works the other
way: a provider on Chat Completions can list
`{ "name": "gpt-5.6", "wireApi": "responses" }`.
Nothing about the stamp's subscription, tenant,
resource names, endpoint, app registration, access lists, or contact address
is checked in. The Action writes these files only into the runner's ignored
`deploy/envs/local/ci/` directory, validates the public Entra, allowlist and HorizonDB
posture, deploys from `main`, and removes the files afterwards. It does not
run for pull requests or ordinary pushes.

The same environment needs `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` and
`AZURE_DEPLOY_PRINCIPAL_OBJECT_ID` secrets. The Action runs on the
[Azure runner](ci/runner/README.md), a machine in Azure, and signs in as that
machine's managed identity. `AZURE_DEPLOY_PRINCIPAL_OBJECT_ID` is that
identity's object ID. Create the stamp's resource group, then grant the
identity Contributor and Role Based Access Control Administrator on it. Bicep
grants that principal Key Vault Secrets Officer, Storage Blob Data Contributor,
and AcrPush on the new stamp's resources. Give the GitHub Environment a
required reviewer and restrict it to `main` before its first deployment.

The optional [managed NFS workspace profile](managed-workspaces.md) uses
pre-provisioned retained claims and a separate, manually fenced repo writer.
It is off by default; the legacy workspace backend does not change.

HorizonDB uses one database with separate runtime, CMS, enhanced facts and
AGE graph schemas. The Azure provider reserves a stable AKS egress public IP
and adds only that IP to HorizonDB's public firewall; it creates no dedicated
VNet in public mode. The administrator password and connection URL are stored
in the stamp Key Vault. The URL is projected into the worker and portal as
versioned secrets. Foundry's account key is also populated in Key Vault by
Bicep, so no model API key needs to be stored in GitHub.

For a HorizonDB stamp, set `HORIZONDB_ENABLED=true`,
`DEPLOY_POSTGRES=false`, `PILOTSWARM_USE_MANAGED_IDENTITY=0`,
`FOUNDRY_ENABLED=true`, and both database URL `*_SECRET_NAME` settings to
`horizondb-url` in its ignored local env. Add an embedding model deployment
to its Foundry deployments JSON. Run the full `all`
pipeline for first bring-up: base infrastructure seeds the HorizonDB admin
password, the HorizonDB service creates the cluster and firewall and stores
the app URL, then worker and portal mount the versioned URL. Database
password authentication is independent of Blob managed identity, which
remains enabled.

## Dedicated Linux worker pool

The default `LINUX_WORKER_MODE=legacy` leaves the existing worker deployment and
node pools unchanged. Set `LINUX_WORKER_MODE=fixed` for a dedicated
`Standard_D8ds_v5` worker pool. It holds the pool and worker Deployment at
`LINUX_WORKER_MIN_NODES` (default 3), with one worker per node and four activity slots per worker. The existing
user pool remains available for rollback. Size and qualify the pod and pool
with representative builds before scaling up. This mode is not used with the
Windows coordination host.

To scale pods from demand, pre-provision a namespaced PostgreSQL KEDA
`TriggerAuthentication` and set `LINUX_WORKER_SCALER_AUTH` to its name. Run
[`linux-worker/demand-view.sql`](linux-worker/demand-view.sql) as the dedicated
database schema owner after Duroxide initialization. Use it only with the
supported `ps_duroxide` schema; requalify it on a provider upgrade. Grant the
scaler identity `USAGE` on `pilotswarm_scaling` and `SELECT` on
`pilotswarm_scaling.linux_worker_demand`, not access to the underlying runtime
tables. The credential belongs in the configured KEDA authentication, never
the worker environment or Git. The view excludes future work, owner-specific
tags and activities still pinned to another worker from ready demand. It
counts active activity leases separately and publishes oldest-ready age for
operators. An error is a missing metric, not zero work.

Set `LINUX_WORKER_MODE=scale-up` to enable AKS managed KEDA and activate one
`ScaledObject`. Verify KEDA and authentication are ready and no other
controller manages these replicas. The rendered Deployment omits `replicas`;
before applying to an existing Deployment, use the [Kubernetes HPA field
handoff](https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/#migrating-deployments-and-statefulsets-to-horizontal-autoscaling)
to keep its replica count while Flux relinquishes the field. Rehearse that
transition and verify the warm minimum across reconciliation before letting
traffic use the new capacity. KEDA targets three ready-or-occupied activities per pod. AKS adds D8
nodes for unschedulable pods. `LINUX_WORKER_MAX_NODES` limits both the
`ScaledObject` and steady-state pool (default 10); budget quota and subnet IPs
for the legacy pools and node upgrade surge in addition to that ceiling.

`scale-up` disables HPA scale-down. Switch to `elastic` only after a busy-pod
drain and node-loss rehearsal; it allows one-pod scale-down with a
10-minute stabilization window. The existing shutdown path waits up to two
minutes for in-flight work, then uses ordinary failed-worker recovery. This
does not guarantee an interrupted shell command ran only once. To roll back,
remove the scaler and verify its generated HPA is gone before restoring a
fixed replica owner; verify the old pool can receive the worker before
switching back to `legacy`. Switching modes does not delete the dedicated pool.

## Cluster sign-in with Microsoft Entra ID

`AKS_ENTRA_ID_AUTH=true` turns on Microsoft Entra ID sign-in for the cluster's
API, the endpoint that kubectl and flux talk to. New stamps have it on. An env
file without the key keeps its cluster as it is.

```text
Without it:
1. `az aks get-credentials` hands out a file with a built-in admin certificate
2. kubectl uses the certificate. The cluster cannot tell who is calling

With it:
1. `az aks get-credentials` hands out a file that says "sign in with Entra ID"
2. The deploy rewrites the file to use the Azure CLI's sign-in (kubelogin)
3. kubectl and flux get a token for that identity: a person, or the managed
   identity of the machine that runs the deploy workflow
4. The cluster checks the identity's Azure role before each call
```

What the switch changes:

- **The cluster.** `aks.bicep` adds the Entra ID block with Azure RBAC for
  Kubernetes. Pods and service accounts inside the cluster are not affected.
- **The deployment principal.** Bicep gives it the role Azure Kubernetes
  Service RBAC Cluster Admin on the cluster. The first rollout after the
  switch waits a few minutes for that role to start working.
- **People.** Anyone who uses kubectl needs a role on the cluster, for example
  Azure Kubernetes Service RBAC Reader, Writer or Cluster Admin. Grant it
  yourself. Then run `az aks get-credentials` and
  `kubelogin convert-kubeconfig --login azurecli`.
- **Tools.** The `rollout` step needs `kubelogin`. The deploy Action installs
  it.

AKS cannot turn Entra ID sign-in off again on a cluster. Some tenants refuse
to create or update a cluster without it (Azure Policy). The deploy then fails
at `base-infra bicep` with "Azure Policy refused a resource".

In GitHub Actions the switch can come from the variable `AKS_ENTRA_ID_AUTH` of
the deploy environment. A set variable wins over the stamp's env file.
