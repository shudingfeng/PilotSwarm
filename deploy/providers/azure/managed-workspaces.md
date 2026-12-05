# Managed NFS workspaces (opt-in)

`WORKSPACES_ENABLED=true` uses the existing repo pod's NFS server unless you
also set `WORKSPACES_STORAGE_BACKEND=managed-nfs`. The managed variant uses
Linux pods and pre-provisioned NFSv4.1/4.2 claims. Do not select it on a running
legacy workspace deployment or change its backing claims in place. The normal
Azure deploy command verifies the selected claims and refuses to publish over
legacy workspace resources. It does not create, migrate, snapshot or delete
any managed-workspace storage. Use a fresh stamp for qualification.

The worker and portal mount `/ws/a`, `/ws/home` and `/ws/shared` directly.
They do not mount the writer's private storage or use the legacy node
attacher. The repo service mounts `/ws/a` and a private export at
`/var/lib/repo-service`. Its ClusterIP `repo-cache` keeps the same HTTP port,
address and worker-only ingress policy; it no longer offers NFS. Existing
workspace records and relative Git alternates keep the same paths. Losing
the repo service does not unmount the roots. Local Git and file I/O can
continue if NFS is healthy; new repo-backed turns that need leases, clone
operations, and sandbox Git HTTP operations still need the service.

## Qualify the storage and network first

1. Pre-bind four distinct filesystem `ReadWriteMany` PVCs in the existing
   `pilotswarm` namespace (the ordinary worker overlay owns the namespace;
   create it ahead of the initial managed deploy if needed). The corresponding
   PVs must have reclaim policy `Retain` and must resolve to **four different
   exports**, not aliases or subdirectories of one export. Use hard mounts
   with close-to-open consistency (`nocto` is not supported). Git requires
   POSIX ownership and modes, symbolic links, atomic directory creation and
   rename, locking, and cross-node visibility. Test these with the actual CSI
   driver and mount options. The deployment check accepts native NFS PVs or
   Azure Files CSI PVs with `volumeAttributes.protocol: nfs`; credentialed
   SMB and object-storage emulation are not supported. The Azure Files CSI
   driver changes each mount root's mode to 0777 unless the PV's
   `volumeAttributes` set `mountPermissions: "0"`, and adds `actimeo=30`
   unless its mount options set `actimeo`; set both.
2. Use private storage endpoints, with public storage access disabled, and
   explicitly restrict access to the authorized node subnets. The service
   runs on a separately provisioned Linux node pool labeled
   `pilotswarm.dev/pool=workspace-writer` and tainted
   `pilotswarm.dev/workspace-writer=true:NoSchedule`. Provide at least two
   eligible nodes to test re-placement; only one pod is admitted to write.
   The writer must also reach the repo data export. The **private export
   needs its own network boundary**: no worker, portal or general-purpose node or pod may reach
   that export even by direct NFS traffic, via a peer or a host network.
   With Azure Files use a separate storage account and private endpoint for
   this boundary, not just another share on the same endpoint. Deny
   pod-originated NFS traffic (including from the writer pod) to protect
   against AUTH_SYS UID spoofing; allow CSI/node mounts from the expected
   origins only. Qualify the rules
   with the actual CNI, SNAT and node mount network path, including negative
   tests. Namespace and NetworkPolicy alone do not secure node NFS traffic.

   `WORKSPACES_NFS_SUBNETS=true` makes base-infra add three subnets to the
   stamp VNet, each with its own NSG: `wswriter-subnet` (`10.20.34.0/24`) for
   the writer pool, and `nfsdata-pe-subnet` (`10.20.35.0/28`) and
   `nfspriv-pe-subnet` (`10.20.35.16/28`) for the private endpoints of the
   data exports and of the private export. Endpoint network policies are on
   in both endpoint subnets. Their NSGs admit NFS (TCP 2049) to the data
   endpoints only from the AKS and writer subnets, and to the private
   endpoint only from the writer subnet, then deny the rest of the VNet. Put
   the writer pool and the private endpoints there; pod traffic still needs
   the cluster-side deny above. Base-infra lists the VNet's subnets, so its
   next run would try to delete a subnet added by hand. The setting doesn't
   depend on the storage backend: turn it on and run base-infra before
   preparing the storage.
3. Use Kubernetes RBAC and admission controls so untrusted workloads cannot
   create pods using the writer's claim or node pool, run host-network or
   privileged pods, mount host paths, or access the writer container. The
   writer needs UID 0 on its two exports to update protected files. Its
   clone commands drop to UID/GID 1000, as do the workers. Do not disable
   root squash globally to make this work. Scope any necessary root-writing
   exception to an isolated, trusted storage/client boundary and demonstrate
   that non-service callers cannot change root-owned data. If the provider
   cannot isolate writer root access and prevent raw AUTH_SYS from worker
   workloads, do not enable this profile.

NFS uses network and numeric UID/GID trust, not an authenticated user or an
application principal. The data roots are only for a trusted workload domain;
all sessions still use UID 1000. The path-based home rule is not a security
boundary between people.

## Prepare the claims offline

From an authorized maintenance client, prepare each export root before any
pod uses it. No init container seeds or repairs the filesystem; bad paths
and markers fail closed. Use a new lowercase UUID as the layout ID. At each
root, write a regular file `.pilotswarm-export` containing exactly
`<layout-id>:<role>` followed by one LF.

| Role | Mount | Root UID:GID / mode | Marker UID:GID / mode | Contents |
|---|---|---|---|---|
| `a` | `/ws/a` | `0:0` / `0755` | `0:0` / `0644` | `repos/` (`0:0` / `0755`), `sessions/` (`1000:1000` / `0755`) |
| `home` | `/ws/home` | `0:0` / `0755` | `0:0` / `0644` | `users/` (`1000:1000` / `0755`) |
| `shared` | `/ws/shared` | `0:0` / `1777` | `0:0` / `0644` | Copy the reference example's `seed/shared` contents if wanted; protect them with `0:0`, directories `0755`, files `0644` |
| `private` | `/var/lib/repo-service` | `0:0` / `0700` | `0:0` / `0600` | `remotes/` (`0:0` / `0700`); the service creates `state.json` (`0:0` / `0600`) |

Do not copy the legacy `remotes/`, state, or `.nfsdcld` into any worker
export. Keep the initialized roots and writer export together as one layout.
Set the following in the stamp's private deployment environment:

```dotenv
WORKSPACES_ENABLED=true
WORKSPACES_STORAGE_BACKEND=managed-nfs
WORKSPACES_NFS_ISOLATION_CONFIRMED=true
WORKSPACES_NFS_LAYOUT_ID=<layout-id>
WORKSPACES_NFS_REPO_CLAIM=<repo-pvc>
WORKSPACES_NFS_HOME_CLAIM=<home-pvc>
WORKSPACES_NFS_SHARED_CLAIM=<shared-pvc>
WORKSPACES_NFS_PRIVATE_CLAIM=<writer-pvc>
```

`WORKSPACES_NFS_ISOLATION_CONFIRMED=true` is an operator attestation, not a
test of cloud firewall or CSI configuration. The deploy principal needs
read access to PVCs, PVs and workspace workloads for the pre-publication
check; that check cannot prove the true storage and network topology. The
startup check also refuses missing or aliased mounts, wrong markers and
wrong owners/modes. Build all three images from this source before enabling.
Use the normal Azure deployment path for the selected environment; the
Windows worker pool is not supported with this profile.

The managed entrypoint is `node managed-repo-service.mjs`. Trusted wrappers
can call `createManagedRepoService(env, repoServiceOptions)` with service
callbacks such as `mintToken` or `isWorkerAlive`. It takes the guard before
constructing the service; the managed paths and clone UID cannot be overridden.
The wrapper can bind callbacks to the returned service before it calls
`prepare()` and starts listening, so recovery can use the persisted catalog
during startup. Do not construct a second service or prepare mirrors
independently. A custom privileged helper must run only in the admitted
writer pod; its child processes require the same offline fencing as the
service. Put any pod-local Unix socket on a local volume, not on the retained
NFS state export.

The managed entrypoint leaves HTTP runtime URL registration off unless the
push gateway is on (`REPO_SERVICE_GATEWAY=on`, see the repo-workspaces
README): a repo added in gateway mode gets only a mirror in `repos/` and a
gateway repository on the private export, never a sandbox. Otherwise, use the
trusted programmatic adoption seam for prepared non-sandbox mirrors.

## Writer loss, updates and recovery

The deployment uses a single replica on the dedicated writer pool. One
repo-service process acquires `.writer-guard/` by an exclusive atomic
directory create on the private export before reading service state,
preparing mirrors or sandboxes, or listening on HTTP. The guard has no
expiry and is never removed by the process, including on normal shutdown
or a startup error. It fences new pods even if `Recreate`, node or pod
readiness, network loss or a control-plane partition makes the old writer
appear gone. It is not a Kubernetes lease or a Git lock.

Every repo-service replacement, including an image update, requires an
offline handoff. The deploy tool refuses to republish the repo-cache
manifest while the managed Deployment still wants or reports replicas.
That check is not a fence: stop/suspend reconciliation and new writers, prove the
previous workload and **all** its child processes can no longer write
(isolate or shut down an unreachable node), verify outstanding storage
writes are settled, then inspect the shares. If a separate `state.json.lock`
or partial Git operation was left, reconcile offline without discarding live
data. Remove the empty `.writer-guard/` only via the authorized maintenance
client, then start exactly one writer. Use a scoped repo-cache publish for
the replacement rather than re-running the full infrastructure deployment.
Never remove the guard merely because
a pod was force-deleted, became unready, or stopped answering. Do not restore
or replace the private export under a possibly live writer.

The service's `close()` stops its listeners and timers but does not prove
every child process exited. It never removes the writer guard.

This keeps mounted data independent of the repo service, not automatic repo
API failover. Qualify guard exclusion and failure modes under real node
partitions, concurrent starts, and volume recovery before any data migration.
