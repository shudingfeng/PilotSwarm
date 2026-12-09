# Repo workspaces (reference)

A working example of session workspaces on a repo pod: sessions work in real
git clones that live on the repo pod and are reached over NFS. The design is
in [docs/proposals/session-workspaces.md](../../../../docs/proposals/session-workspaces.md),
sections 5 and 12.1.

The release environment runs this example when its settings have
`WORKSPACES_ENABLED=true` (see [Deploying it](#deploying-it)). There the repo
pod mirrors two public repos, and every session can also use a shared folder
that all sessions read and write:

| Repo | What it shows |
|---|---|
| github.com/microsoft/duroxide | repo instructions and a repo skill |
| github.com/tfutils/tfenv | repo instructions and 11 repo agents (`.github/agents`): architect, bug-finder, documenter, reviewer and more |

Every session also gets two default folders (proposal section 4.11):

| Folder | Where | What it is |
|---|---|---|
| The person's own folder | `/ws/home/users/<person>` | Their files, notes, agents, skills and instructions. The working folder when the session has none; otherwise extra folder `home`. Made on first use, with starter files. |
| `shared` | `/ws/shared` | A folder every session reads and writes. Starter agents and skills anyone can load. |

## Files

| File | Runs on | What it does |
|---|---|---|
| `repo-service.mjs` | the repo pod | Owns the mirrors (`repos/<repo>.git`) and the session clones (`sessions/<rootSessionId>/<repo>`). Mirrors each repo at start and fetches each mirror every few minutes on a schedule of its own, following the repository's default branch, packing the mirror's refs after each fetch so a clone reads one file rather than one per branch and tag, and maintaining the mirror's packs when due ([Keeping mirrors fresh](#keeping-mirrors-fresh)). Makes clones that check out in parallel (`checkout.workers`) and keep that and the untracked cache in their config, which matters on a network file system. Keeps the leases, removes stale git lock files, removes clones no session has used for a while (idle cleanup, below), runs named mirror maintenance only, and mints tokens for the remotes of the repos it serves. Mirror fetch and maintenance need the admin token (`REPO_SERVICE_ADMIN_TOKEN`), which workers never get. `node repo-service.mjs` starts the legacy/local service; see `startRepoService()` for the environment. |
| `sandbox-remote.mjs` | the repo pod | A sandbox remote per repo (`remotes/<repo>.git`), served over git smart HTTP by the repo service. Session clones push there, never to the real upstream. Its `pre-receive` hook refuses deletions, pushes to `main`, `master` and `release/*`, and non-fast-forward updates. Its git smart HTTP serving is shared with the push gateway. |
| `push-gateway.mjs` | the repo pod | The opt-in push gateway's pieces (see [The push gateway](#the-push-gateway-opt-in)): a gateway repository per repo (`gateways/<repo>.git`, the mirror as its alternate), repository URL forms, the forward's outcome, and the loopback server its hook calls back on. |
| `gateway-pre-receive.mjs` | the repo pod | The gateway repository's `pre-receive` hook: hands a push and its quarantine to the repo service, which checks and forwards it, and exits with the service's answer. |
| `nfs-server.sh` | the repo pod | Starts the node kernel's NFS server for the repo pod's exports (NFS 4.1 and 4.2 only). Needs a privileged container. |
| `attacher.mjs` | each worker node | The node attacher: mounts each root's NFS export at `/mnt/ps/<root>` on the node, at start and when asked over a unix socket. A root it cannot mount at start (the repo pod may come up later) is retried every 30 s. Worker pods see `/mnt/ps` at `/ws`. It never unmounts. |
| `provider.mjs` | each worker | The `WorkspaceProvider`s. The repo provider checks the root's `.pilotswarm-export` marker in a child process, then takes a lease on the session clone that holds the folder; it serves session clones and folders inside them only. For a turn, it asks the service to restore a clone that idle cleanup removed, and passes the service's note to PilotSwarm once. The plain-root provider checks the marker and nothing else: no leases. Both ask the attacher to mount a root that is not mounted, and to remount one that answers `ESTALE`. |
| `tools.mjs` | each worker | Agent tools: `list_repos`, `add_repo`, `create_session_clone`, `list_session_clones`, `remove_session_clone`. |
| `credential-helper.mjs` | each worker | The git credential helper each clone sets after an empty one. It sends the repo service the protocol, host and path git asks about, and a gateway clone's own credential. The service answers only for the remote of a repo it serves; it checks that the remote is the calling clone's own only for gateway repos. When the service refuses, the helper prints its reason, which git shows. |
| `repo-submodule.mjs` | each worker | `repo-submodule init <path>`: initializes a submodule of a gateway clone through the gateway, with a child clone credential of its own and no global git credentials. |
| `repo-branch.mjs` | each worker | `repo-branch fetch <branch>` and `repo-branch pull-request <branch> ...` in a gateway clone: has the repo service fetch a branch someone else pushed now, and opens a pull request through the gateway. |
| `home-provider.mjs` | each worker | The home root's provider: each person's own folder (below). `defaultFolders` names the person's folder and the default extra folders; `ensureAttached` allows only the session owner's folder, makes it on first use and copies the starter files into it. |
| `seed/home/`, `seed/shared/` | each worker, the repo pod | Starter files: a new person's folder gets `seed/home` (an `AGENTS.md`, a `notes` skill, a `summarizer` agent); the repo pod copies `seed/shared` into the shared folder at every start (a `README.md`, a `reviewer` agent, a `share-a-file` skill). |
| `index.mjs` | each worker | `register(worker)`: the providers (repo roots, plain roots from `PS_PLAIN_ROOTS`, the home root from `PS_HOME_ROOT`) and the tools, loaded through `PILOTSWARM_EXTENSION_MODULES`. |
| `plugin/` | each worker, the portal | The `repo-coder` agent, loaded through `PLUGIN_DIRS`. The portal lists and starts only agents it loads itself, so it loads this folder too. |

## The legacy repo pod's disk

```text
/ws/a                     root 0755   the repo root, exported over NFS
  .pilotswarm-export      root 0644   the marker the providers check
  repos/<repo>.git        root        mirrors; sessions only read them
  remotes/<repo>.git      root        sandbox remotes; reached over HTTP, never through the mount
  gateways/<repo>.git     root        push gateway repositories (opt-in); over HTTP only, too
  sessions/               1000 0755   session clones, made as uid 1000 (the worker's uid)
/ws/shared                root 1777   a plain root, exported over NFS: every session may
  .pilotswarm-export      root 0644   read and write; the sticky bit keeps the marker
  README.md, .github/     root        starter files, copied from seed/shared at every start
/ws/home                  root 0755   the home root, exported over NFS
  .pilotswarm-export      root 0644
  users/                  1000 0755   users/<person>, made by workers on first use
/ws/.repo-service/        root        clone records, leases and removal records (not exported)
/ws/.nfsdcld/             root        the NFS server's client list (not exported)
```

Each root has the same path on the repo pod and in worker pods (`/ws/a`,
`/ws/shared`, `/ws/home`). The NFS server squashes root, so nothing that belongs to root
can be changed over NFS.

## Environment

Worker:

```text
PILOTSWARM_EXTENSION_MODULES=/app/packages/sdk/examples/repo-workspaces/index.mjs
PS_WORKSPACE_ROOTS=a=/ws/a                  repo roots: root name = its path in this pod
REPO_SERVICE_URL=http://repo-cache:8080     the tools and the credential helper use this one;
                                            the provider also reads REPO_SERVICE_URL_<NAME> per root
PS_PLAIN_ROOTS=shared=/ws/shared            optional plain roots: folders with no repo service,
                                            such as a shared folder or a log share; each needs
                                            the .pilotswarm-export marker
PS_HOME_ROOT=home=/ws/home                  optional: the root that holds each person's folder
                                            (users/<person>); needs the .pilotswarm-export marker
PS_DEFAULT_EXTRAS=shared                    optional, needs PS_HOME_ROOT: plain roots every session
                                            gets as extra folders of the same name
ATTACHER_SOCKET=/run/pilotswarm-attacher/sock   optional: the node attacher; a root that is not
                                            mounted in this pod is mounted through it on first use
PLUGIN_DIRS=/app/packages/sdk/examples/repo-workspaces/plugin   the repo-coder agent
```

Repo service (`startRepoService()` in `repo-service.mjs` has the full list):

```text
REPO_SERVICE_ROOT=/ws/a                     the export root
REPO_SERVICE_ROOT_NAME=a                    its name in workspace records
REPO_SERVICE_REPOS={"duroxide": {"upstream": "https://github.com/microsoft/duroxide.git",
                                 "sandbox": true,
                                 "adopt": {"agents": true, "skills": true, "instructions": true}},
                    "tfenv": {"upstream": "https://github.com/tfutils/tfenv.git", "sandbox": true,
                              "adopt": {"agents": true, "skills": true, "instructions": true}}}
REPO_SERVICE_PUBLIC_URL=http://repo-cache:8080   how workers reach this service; a sandbox
                                            repo's remote is <this URL>/git/<repo>.git
REPO_SERVICE_CREDENTIAL_HELPER=!node /app/packages/sdk/examples/repo-workspaces/credential-helper.mjs
REPO_SERVICE_IDLE_CLONE_HOURS=168           remove a clone no session has used for this long
                                            (default 168 = 7 days; 0 = never; the test stamp uses 6)
REPO_SERVICE_REFRESH_S=300                  optional: each mirror is fetched again this long after
                                            its last refresh ended (default 300; 0 = never)
REPO_SERVICE_REFRESH_CONCURRENCY=2          optional: how many mirrors are refreshed at once (default 2)
REPO_SERVICE_MAINTENANCE=off                optional: maintain no mirror after its refresh (default on;
                                            see Keeping mirrors fresh)
REPO_SERVICE_MAINTENANCE_PACKS=16           optional: maintain a mirror once it has this many packs
REPO_SERVICE_MAINTENANCE_HOURS=24           optional: maintain a mirror once this long has passed
                                            since its last maintenance
REPO_SERVICE_REGISTER_PREFIXES=https://github.com/acme/   optional: URL prefixes agents may add
                                            repos from with add_repo (comma list; unset = off)
REPO_SERVICE_REGISTER_MAX=50                optional: how many repos may be added
REPO_SERVICE_CHECKOUT_WORKERS=16            optional: how many processes write a new clone's
                                            files (git's checkout.workers; default 16)
REPO_SERVICE_GATEWAY=on                     optional: every repo with a real remote pushes through
                                            the push gateway, and repos added at run time are
                                            gateway repos (default off; see The push gateway)
REPO_SERVICE_GATEWAY_BRANCH_PREFIX=agent/   optional: limits gateway pushes to branches under this
                                            prefix (default: none; any branch but the default
                                            branch, main, master and release/*)
REPO_SERVICE_GATEWAY_FORWARD_TIMEOUT_S=600  optional: the longest one forward may take
REPO_SERVICE_UPSTREAM_TOKENS=off            optional: /v1/token gives out no minted upstream token
                                            for any repo (default on)
REPO_SERVICE_REGISTER_CREDENTIAL_KEY=shared optional: the credential reference repos added in
                                            gateway mode get
REPO_SERVICE_REGISTER_VOLUME_PERCENT=80     optional: gateway-mode adds stop once the repo volume
                                            is this full (100 = never)
REPO_SERVICE_REGISTER_ADOPT=agents,skills,instructions   optional: what repos added at run time
                                            adopt (comma list; unset = nothing; see Adding repos
                                            at run time)
REPO_SERVICE_REGISTER_PR_TARGETS=default-branch   optional: pull requests from the clones of a repo
                                            added in gateway mode target only its default branch
                                            (unset = any branch)
```

A repo with `remote` instead of `sandbox` uses its real remote, and the
deployment then passes its own token minter (`mintToken`) to
`createRepoService()`.

### Adopting an already prepared repository

An embedding application can call
`await service.adoptPreparedRepository(name, definition)` without restarting
the service. This is a trusted **programmatic** seam, not an HTTP endpoint or
an agent tool. The embedding application owns authorization, credential
resolution and mirror preparation; do not expose this call to worker input.

```js
const receipt = await service.adoptPreparedRepository("app", {
    remote: "https://example.test/team/app.git",
    // upstream defaults to remote; set it when the mirror fetches elsewhere.
    sandbox: false,
    credentialKey: "repository-credential",
    adopt: { agents: false, skills: true, instructions: false },
});
// { repo: "app", defaultBranch: "trunk" } (the prepared mirror's actual HEAD)
```

- Only `remote`, optional `upstream`, `sandbox`, `credentialKey` and optional
  `adopt` are accepted, and the [push gateway](#the-push-gateway-opt-in)'s
  optional `gateway` (a boolean) and `prTargets` (an allow-list of 1 to 32
  pull request target branches).
  URLs must be credential-free HTTPS, without a query
  or fragment. `sandbox` must be exactly `false`. `credentialKey` is an
  opaque, non-secret lookup reference (1–128 letters, digits, `.`, `_`, `:`
  or `-`, starting with a letter or digit), never a token or provider config.
  `adopt` permits only boolean `agents`, `skills` and `instructions`;
  omitted flags normalize to `false`.
- The existing `repos/<name>.git` must be a plain directory, a bare
  repository, have exactly one `remote.origin.url` equal to the normalized
  `upstream`, and a symbolic HEAD naming a branch with an actual commit.
  Adoption only inspects it: no network call, fetch, deletion or rebuilding,
  and no sandbox is made. Its origin fetch refspec set must be exactly
  `+refs/heads/*:refs/heads/*` and `+refs/tags/*:refs/tags/*`, as created by
  ordinary service setup. Missing, broad, extra, negative or misdirected
  refspecs are refused; order does not matter. Verification changes no refs
  or configuration.
- Names must be safe single path segments; prototype names, reserved device
  names, trailing dots and case-only alias collisions are refused. A used
  remote or upstream cannot be adopted under another alias. A conflicting
  definition, including credentials or adoption flags, is refused even
  while the first call is running (change a credential reference with a
  [credential rebind](#moving-a-repository-to-another-credential-reference),
  and the gateway settings with a
  [gateway settings change](#changing-a-repos-gateway-settings)).
  Exact normalized concurrent retries join
  that call; later retries return its original `{ repo, defaultBranch }`
  receipt without rewriting state. Matching startup-configured repositories
  can also be adopted; omitted and explicit false adoption flags are equivalent.
- `stateFile` is required. Trusted definitions and stable receipts live in
  `trustedRepositories`, separate from legacy sandbox `registeredRepos`,
  in the **same** full snapshot as clones, leases and removal history.
  After mirror inspection the service synchronously snapshots current
  state, writes and flushes a unique temporary file, and atomically renames
  it before publishing the entry to the live catalog. Concurrent adds do
  not replace the catalog, clone maps or in-memory sandbox tokens.
  `registerMax` bounds all runtime additions together, including pending
  calls through either addition path.
- Restart restores trusted definitions even when startup configuration
  omits them. An overlapping startup definition must match exactly after
  normalization; it cannot overwrite a trusted definition. Malformed
  trusted state fails startup rather than dropping records. Startup
  preparation revalidates trusted mirrors without rebuilding missing ones.
  Normal later refresh still fetches them.
- Deployment remains **single writer**. Snapshot writes use a short-lived
  exclusive `<stateFile>.lock` and compare the on-disk contents with the
  last loaded/written snapshot. An unexpected writer is fenced, not merged.
  A crash can leave that lock behind: stop/verify all writers before an
  operator removes it and restarts. This is not a distributed lock or
  permission to run multiple service instances against the same state file.

Programmatic callers get errors with `status`, `code` and `message`:
`BAD_REQUEST` (400) for invalid input; `STATE_REQUIRED`, `REPO_EXISTS`,
`REPO_NOT_PREPARED`, `REGISTER_FULL` or `STATE_CONFLICT` (409) for a missing
state file setting, conflict, invalid mirror, full catalog or stale/locked
snapshot respectively. Filesystem failures also reject; a failed adoption
is never advertised. Corrupt snapshot JSON or trusted definitions fail startup
with `STATE_INVALID` (500). Correct the cause and retry the exact definition.

`service.getRepositoryConfig(name)` returns a defensive normalized config
or `null`. `service.getRepositoryCatalog()` returns a plain object keyed by
alias containing defensive configs: `remote`, `upstream`, `sandbox`,
`adopt` and `credentialKey` when configured. These are embedding APIs;
the HTTP list does not expose credential references. Existing configured
repos need not have a credential reference.
`service.getAddedRepositories()` returns the sorted names of the repos added
at run time (`POST /v1/repos`, a first clone or a gateway's first use), which
an embedding application's own catalog doesn't name; `GET /v1/repos` marks
them `added`.

A token callback receives `{ repo, url, config }`, with a defensive current
config, so it can resolve a credential reference at request time instead of
capturing a startup-only catalog. Existing callbacks taking just `repo`
and `url` still work. Tokens are never put in service state.
`GET /v1/repos` includes `defaultBranch` read from each actual mirror HEAD,
or `null` when unavailable; it never guesses `main` or `master`.

### Moving a repository to another credential reference

A served repository, configured or adopted, can move to another credential
reference without restarting the service: the next token or mirror fetch
resolves the new reference, and nothing else about the repository changes.
The move has two phases around the embedding application's own
configuration update, so a crash between them is recoverable. Like adoption,
these are trusted **programmatic** seams for the embedding application, not
HTTP endpoints or agent tools; verify the new reference before beginning.

```js
// 1. Record the rebind. expectedCredentialKey is an optional compare-and-swap.
await service.beginCredentialRebind("app", {
    credentialKey: "shared-credential",
    expectedCredentialKey: "repository-credential",
});
// { repo: "app", from: "repository-credential", to: "shared-credential", pending: true }

// 2. Update the configuration the service starts from, then:
await service.commitCredentialRebind("app", { credentialKey: "shared-credential" });
// { repo: "app", credentialKey: "shared-credential", changed: true }

// Or, if the configuration update failed:
await service.abortCredentialRebind("app", { credentialKey: "shared-credential" });
// { repo: "app", aborted: true }
```

- **Begin** records `{ from, to }` under the name in the state file
  (`credentialRebinds`); the live configuration doesn't change. An exact
  retry returns the recorded rebind; another target while one is pending,
  or an adoption, addition or gateway settings change of the name in
  progress, is refused. Asking for
  the reference the repository already uses returns `pending: false`
  without writing state. An adoption of a name with a pending rebind is
  refused.
- **Commit** writes the new definition (to `trustedRepositories` for an
  adopted repository) and removes the record in the same snapshot, then
  switches the live configuration. A retry after a commit returns
  `changed: false`.
- **Abort** removes the record and keeps the old reference; without a
  pending rebind it returns `aborted: false`.
- A restart settles a record left by a crash before serving: when the
  startup configuration names the new reference the rebind completes, when
  it names the old one it is rolled back, and any other reference fails
  startup with `STATE_INVALID`. An adopted repository the startup
  configuration omits keeps its trusted definition; a repository that is no
  longer served drops its record. The settled state is written at once.
- The embedding application owns its configuration: a configured
  repository's startup definition must name the new reference after the
  commit, or the next start uses the old one.

Errors: `BAD_REQUEST` (400) for an invalid request; `REPO_UNKNOWN` (404);
`REPO_NO_CREDENTIAL` for a sandbox repository or one without an opaque
credential reference (letters, digits, `.`, `_`, `:` and `-`, starting with
a letter or digit, at most 128 characters), `STATE_REQUIRED`, `REPO_BUSY`,
`REPO_CHANGED` when `expectedCredentialKey` doesn't match,
`REBIND_NOT_PENDING` when a commit or abort names no pending rebind of that
reference, and `STATE_CONFLICT` (409).

### Adding repos at run time

With `REPO_SERVICE_REGISTER_PREFIXES` set, an agent (or anyone who reaches the
service's port) can serve one more repo: `add_repo({ url })`, which calls
`POST /v1/repos { upstream, name? }`, or a clone of a repo not served yet,
`create_session_clone({ repo, url })` (below). `list_repos` (`GET /v1/repos`)
shows the served repos, the ones being added, the failed adds and the allowed
prefixes.

- The URL must start with one of the prefixes. Each prefix ends with `/`, so
  `https://github.com/acme/` does not let `https://github.com/acme-other/` in.
  A URL with a password, a query or a fragment is refused; an Azure DevOps
  `org@` user name is dropped.
- The service mirrors the URL with **its own** git credentials. Anyone who can
  reach the port can therefore have it mirror any repo those credentials read
  under the prefixes: list narrow prefixes (an organization, not a host) in a
  shared deployment.
- An added repo gets a sandbox remote, so pushes from its clones never reach
  the URL. With the [push gateway](#the-push-gateway-opt-in) on for every
  repo (`REPO_SERVICE_GATEWAY=on`) it is a gateway repo instead, whose
  gateway settings can change later like a configured repo's. It adopts what
  `REPO_SERVICE_REGISTER_ADOPT` lists (`agents`, `skills`, `instructions`,
  comma-separated; [what `adopt` does](#what-adopt-does)) and nothing else:
  without the setting its agents, skills and instructions are not loaded,
  whatever its files say.
- The call waits up to two minutes for the first mirror, then answers
  `status: "mirroring"` and goes on in the background; the same call again
  waits for it. A clone of the repo is refused with `REPO_PREPARING` until
  then. A failed first mirror is removed and listed under `failed`.
- Added repos are kept in the state file and served again after a restart,
  even with adding turned off later, with what they adopt and their pull
  request targets (`REPO_SERVICE_REGISTER_PR_TARGETS`, in
  [gateway mode](#submodules-and-first-use)): a later change of either
  setting leaves them as they were added. A record kept without them, such as
  one added before they were set, takes the current settings when the service
  starts, and keeps them from then on. The configured repos win a name clash.
  There is no route to remove one: clones borrow the mirror's objects. To
  remove one, stop the service, delete it from `registeredRepos` in the state
  file and remove its mirror and sandbox after its clones are gone.

`create_session_clone({ repo, url })` adds a repo on its first clone: it
calls `POST /v1/clones { rootSessionId, repo, upstream }`, which answers with
the clone's workspace record and `repo`, the name of the repo cloned. Without
`url` (`upstream`) the tool and the endpoint work exactly as before. The first
row that fits decides:

| The call | Answer |
|---|---|
| `repo` is served from `upstream` | Its clone, as without `upstream` |
| `repo` is served from another URL | `409 REPO_CONFLICT`; nothing is added |
| `upstream` is served under another name | That repo's clone; the answer's `repo` names it, and nothing is added |
| `repo` is being added from another URL | `409 REPO_CONFLICT`; nothing is added |
| `repo` or `upstream` is being added | That add is joined, and the clone follows once its first mirror is ready |
| Anything else | `repo` is added from `upstream` as `add_repo` adds it (`{ upstream, name: repo }`: under the prefixes only, else `403 REGISTER_NOT_ALLOWED`, or `403 REGISTER_DISABLED` with adding off; within `REPO_SERVICE_REGISTER_MAX`), and the clone follows once its first mirror is ready |

A first mirror that takes longer than two minutes answers `409 REPO_PREPARING`
(`"<repo>" is being mirrored; retry shortly`), and the same call again waits
for that add; a failed one answers as `add_repo` does. An `https` URL names a
repo as the gateway names repositories (`.git`, a trailing `/` and a user name
aside; [Submodules and first use](#submodules-and-first-use) lists the forms
that name one repository), any other URL as `add_repo` compares it. The tool
waits up to three minutes with `url`.

Attacher (`attacher.mjs`):

```text
ATTACHER_ROOTS=a=repo-cache.pilotswarm.svc.cluster.local:/ws/a,shared=repo-cache.pilotswarm.svc.cluster.local:/ws/shared,home=repo-cache.pilotswarm.svc.cluster.local:/ws/home
ATTACHER_MOUNT_BASE=/mnt/ps
ATTACHER_SOCKET=/run/pilotswarm-attacher/sock
```

## The push gateway (opt-in)

With a real remote, a session clone otherwise pushes straight to the
repository with an upstream token from `/v1/token`, and any session can ask
for any served repo's token. The push gateway takes the token out of the
sessions' hands: a gateway repo's clones push to the repo service, which
checks each push and forwards it to the repository with the deployment's
own credentials, and opens pull requests for the branches a clone pushed.

It is off unless the deployment turns it on, per repo with `"gateway": true`
in its definition (configured or adopted), or for every repo with a real
remote with `REPO_SERVICE_GATEWAY=on`. Sandbox repos never push upstream and
stay sandbox repos; a definition with both is refused at start. The gateway
needs `REPO_SERVICE_PUBLIC_URL`. Without it nothing below happens: clones,
tokens, state and routes are as before.

```text
session clone                    repo service (repo pod)                 repository
  git push origin fix/x    --->  /git/<repo>.git  (push token, this repo)
                                 gateway repo's pre-receive hook
                                   one branch, not a protected one, no deletion
                                   intent written to the state file
                                   forwardPush: git push --porcelain <remote> <new>:<ref>  --->
                                   outcome; unclear: read the remote's ref        <---
                                   record, then fetch the branch into the mirror
  remote: forwarded ...    <---
```

### Clones and tokens

- `POST /v1/clones` gives a gateway clone a credential of its own: 32
  random bytes in `.git/repo-service/credential` (mode 0600, the clone's
  uid). The service keeps only its SHA-256, in the clone's record. The
  clone's `origin`, for fetch and push, is `<public URL>/git/<repo>.git`.
  `POST /v1/clones/restore` gives the new clone a new credential; the old
  one and the push tokens given for it stop working.
- The credential helper sends the clone's credential to `POST /v1/token`.
  For a gateway repo the service checks it against the clones of the repo
  the path names, comparing SHA-256 digests in constant time, and answers
  `{ username: "x-clone", password }`: a random push token for 15 minutes,
  bound to that clone and repo. A missing or another repo's credential is
  refused (403, with a reason git shows). A gateway repo's own remote never
  gets an upstream token.
- A clone follows its repo onto or off the gateway at its next lease (a
  session's next turn), as the clone's uid. A clone made before its repo
  moved to the gateway gets a credential and the gateway as origin, so the
  commits it has not pushed yet go through the gateway; until then git shows
  a message saying so. A clone of a repo that left the gateway gets the
  repository back as origin (`remote.origin.url` and `remote.origin.fetch`,
  written whole, so a renamed origin moves too), and its credential stops
  working. Such a clone need not wait for a lease: its old gateway remote
  answers git with 401 while clones made through the gateway are left, the
  credential helper's token request moves it at once, also when no gateway
  repo is left, and git fails once with "Run the command again". While the
  clone is being made, removed or recovering locks, that request moves
  nothing and answers `CLONE_BUSY` (409, "run the command again shortly");
  a removal waits for a move that started first. A clone whose folder or
  `.git` is a link is not moved (`clone.migrate_failed`); a move that fails
  is tried again at the next lease (`clone.migrated` when done).
- `REPO_SERVICE_UPSTREAM_TOKENS=off` refuses minted upstream tokens for
  every repo, so none leaves the service. Sandbox tokens are not upstream
  tokens and are given as before.
- The gateway's git smart HTTP takes a push token for its own repo only; a
  sandbox token, or another repo's push token, gets 401. Only git's smart
  protocol is served.

### Forwarding

A gateway repo has a bare repository of its own, `gateways/<repo>.git` next
to the sandbox remotes, with the mirror as its alternate. A missing one is
made as a bare clone of the mirror that shares its objects, in a folder next
to it (`.<repo>.git.new`) that is renamed into place once whole, so its
branches and tags arrive packed, in one file: a fetch into an empty
repository would write a file per ref, which takes many minutes for a large
repository on a network file system. Its branches and tags follow the
mirror at start and at each refresh, pruned like the mirror's. It refuses
deletions; the fast-forward rule is the upstream's, because its own refs can
lag the upstream and it never forces.

Each start sets every gateway repository up again in the background: its
settings and hook are rewritten and its refs brought to the mirror's, which
takes minutes for a large repository on a network file system. The service
takes requests meanwhile, and each use of a repo waits for that repo's
set-up: a push token, git's smart HTTP (and so a push), a clone or its
restore, a submodule's or a branch fetch's request, and the mirror's
refresh, since the set-up is one of the mirror's full git operations. The
intents a restart left are settled once every set-up has ended. A set-up
logs `gateway.ready` (`made`, `durationMs`) when it ends; one that fails is
logged (`gateway.not_ready`) and tried again at the repo's next use.
`service.prepared()` resolves once this background work has ended.

The gateway repository's `pre-receive` hook (`gateway-pre-receive.mjs`,
rewritten at each start) hands each push to the service over a loopback port
worker pods never reach, with a one-time key bound to the pushing clone. The
key travels in a header and is checked before the request's body is read; a
body over 256 KiB is refused unread:

1. Sessions name their branches as a developer does. A push is refused
   before anything leaves when it updates more than one ref, deletes one,
   or names anything but a branch, or one of the protected branches: the
   repo's default branch, `main`, `master` and `release/*`, in any letter
   case. The default branch is the one the mirror's `HEAD` names, read at
   each push; each refresh points that `HEAD` where the repository's own
   points (adopted repos too), and while it names no branch the mirror has,
   no push is taken. A deployment may also limit pushes to the branches under
   `REPO_SERVICE_GATEWAY_BRANCH_PREFIX` (such as `agent/`; unset or empty:
   no limit). Any other branch can be pushed, also one someone else made,
   such as an automation's pull request branch: a commit on top of it is a
   fast-forward, and the upstream takes nothing else.
2. One forward per repo and branch runs at a time, and a push the gateway
   takes keeps its branch's lock until receive-pack has updated the gateway
   repository's ref and exited. Its intent
   `{ opId, cloneId, rootSessionId, repo, ref, old, new }` is written to the
   state file first.
3. `forwardPush` forwards it: by default `git push --porcelain <remote>
   <new>:<ref>`, run in the push's quarantine, so the pushed objects are
   read where they are and sent once. It pushes to the URL, never to a named
   remote, and never with `--atomic` or force: git updates no ref while the
   objects are in quarantine, and the upstream refuses what is not a
   fast-forward.
4. A definite refusal (`[rejected]`, `[remote rejected]`) fails the push
   with the upstream's own messages and keeps nothing. Not a fast-forward
   (`[rejected]`): the branch is fetched into the mirror and the gateway
   repository first, so the session's next `git fetch` brings the commits
   its push did not have, to merge or rebase onto.
5. A timeout (`REPO_SERVICE_GATEWAY_FORWARD_TIMEOUT_S`, 10 minutes) or any
   unclear outcome reads the remote's ref: when it holds the pushed commit
   the push succeeded, otherwise it fails. When the remote cannot be read,
   the intent stays; the next start, and each refresh, settle every intent
   left that way, as they settle those a restart cut short.
6. A push that landed is recorded `{ cloneId, rootSessionId, repo, ref, sha,
   identity, forwardedAt }` (the newest per branch, at most 5,000) and its
   branch is fetched into the mirror. Pull requests trust these records only.

A push to a branch B the session may not push to itself, refused by the
gateway (a protected branch, or one outside the prefix) or by the upstream
for a permission or a policy (`[remote rejected]`), ends with the way on:

```text
remote: push-gateway: B takes no direct push from this session. Ask the person first; if they agree:
remote: push-gateway:   1. create a new branch from B,
remote: push-gateway:   2. commit there, and push that branch,
remote: push-gateway:   3. open a pull request from it into B,
remote: push-gateway:   4. merge it into B by asking for auto-complete; B's policies still decide.
```

The deployment injects the forward. `forwardPush(request)` gets `{ repo,
url, config, ref, oldSha, newSha, cloneId, args, cwd, env, timeoutMs,
signal, run }` and resolves git's `{ code, stdout, stderr }` and, optionally,
an opaque, non-secret `identity` for the record. `run(args, extraEnv)` runs
git in the quarantine and stops at the timeout, so an adapter can add its
credential to the push. A credential goes in `extraEnv` only, as git
configuration from the environment: any process in the container can read a
command line. `run` refuses arguments with a URL password anywhere in them,
and configuration values given with `-c` or `--config` that set an HTTP
header (`http.extraHeader`) or hold an authorization; `--config-env`
(`--config-env=http.extraHeader=VARIABLE`, with the value in `extraEnv`) is
fine. The refspec, which may name any branch, is never looked at.

```js
createRepoService({
    // ...
    forwardPush: async (request) => request.run(request.args, {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraHeader",
        GIT_CONFIG_VALUE_0: `Authorization: Bearer ${await deploymentToken(request.config)}`,
    }),
});
```

The service reads remote refs and fetches mirrors with its own `runGit`, as
it always did; a deployment's `runGit` keeps credentials out of git's
arguments the same way, and for the gateway's read of a remote ref and its
fetch of a forwarded branch the service applies `run`'s rule too. What the
service answers a caller never carries a git command line or a hook's own
text: those go to the log, git's part as what git wrote on stderr. Any
failure the service did not foresee, on any endpoint, is answered
`INTERNAL` (500) with fixed text and logged as `request.failed`.

### Pull requests

`POST /v1/pull-requests { cloneCredential, sourceRef, targetRef?, title,
description?, isDraft?, autoComplete?, workItemIds?, requestedBy? }`, with
the deployment's `createPullRequest` hook (without one it answers 403):

| Check | Refusal |
|---|---|
| The credential is a gateway clone's | 403 `CLONE_CREDENTIAL_INVALID` |
| This clone forwarded `sourceRef` through the gateway | 403 `PR_SOURCE_NOT_PUSHED` |
| Its recorded commit is still the remote's tip | 403 `PR_SOURCE_MOVED` |
| `targetRef` is a branch the repository has (read from the remote with the source's tip), other than `sourceRef`; none named: the repo's default branch | 404 `PR_TARGET_NOT_FOUND`, 400 `BAD_REQUEST` |
| When the entry lists `prTargets`, an allow-list, `targetRef` is one of them; none named and the default branch not among them: name one | 400 `PR_TARGET_NOT_ALLOWED`, `PR_TARGET_REQUIRED` |
| The clone has asked for at most three pull requests, then one per 10 s ([limits](#a-sessions-helper-repo-branch)) | 429 `RATE_LIMITED` |

The service appends a footer naming the session tree, and `requestedBy`
when given, to the description (the two together may have at most 4,000
characters, a common provider limit), then calls `createPullRequest({ repo, url,
config, sourceRef, targetRef, title, description, isDraft, autoComplete,
workItemIds, cloneId, rootSessionId, requestedBy? })`. With `autoComplete`
the hook sets the pull request to complete, and so merge, once the target's
branch policies pass; the policies still decide. The hook returns
`{ pullRequestId, url, createdBy }`, or the active pull request for the same
source and target with `existing: true`; the service answers that, with the
`targetRef` it chose. Two requests for the same one at once call it once.
There is no endpoint to comment on, vote on or complete a pull request.

### A session's helper: repo-branch

In a gateway clone, or a folder inside it, with `REPO_SERVICE_URL` set as in
the worker:

```text
node /app/packages/sdk/examples/repo-workspaces/repo-branch.mjs fetch <branch>
node /app/packages/sdk/examples/repo-workspaces/repo-branch.mjs pull-request <branch> --title <text>
    [--into <branch>] [--description <text> | --description-file <file>] [--draft]
    [--auto-complete] [--requested-by <who>] [--work-item <id>]...
```

- `fetch` is for a branch someone else pushed since the service last
  fetched, such as an automation's pull request branch a session is to add
  a correction to. `POST /v1/branches/fetch { cloneCredential, branch }`
  reads the branch from the remote (404 `BRANCH_NOT_FOUND` when the
  repository has none), fetches it into the mirror and the gateway
  repository, not while a push of it is forwarded or receive-pack still
  takes it, and answers
  `{ repo, branch, sha }`; the helper then fetches it into the clone as
  `origin/<branch>`. Any session can clone any served repo, and each
  refresh fetches every branch, so this adds no reach.
- `pull-request` opens a pull request (above) from a branch the clone
  pushed. `--auto-complete` is the last step of the way on after a refused
  push ([Forwarding](#forwarding)).

Both read the clone's credential from its git directory and print the
service's answer as JSON. The `repo-coder` agent's instructions describe
the way on after a refused push, asking the person first, and the starter
`AGENTS.md` a person's folder gets says to ask.

Branch fetches and pull requests reach the repository with the
deployment's identity, so they are limited. Each clone may ask for one
branch fetch every 10 s, three at once, and, on a budget of its own, for
one pull request the same way (`cloneRequestLimit`); beyond that the
service answers 429 `RATE_LIMITED`, with `Retry-After` and
`retryAfterSeconds`, and the helper prints when to try again. At most four
branch fetches run at once, for all clones together (429 `TOO_BUSY`), and a
branch the repository does not have is answered from memory for 30 s, until
a push through the gateway makes it.

### Submodules and first use

The gateway also serves a repo by its URL: `/git/by-url/<host>/<path>`.
Every Azure DevOps form, `https://dev.azure.com/<org>/<project>/_git/<repo>`,
`https://<org>@dev.azure.com/...` and `https://<org>.visualstudio.com/[DefaultCollection/]...`,
names the same repo, ignoring case. A URL resolves to a served gateway repo;
with the gateway on for every repo, a URL under `REPO_SERVICE_REGISTER_PREFIXES`
is mirrored on first use, and git reports `being mirrored; retry shortly`
until it is ready; anything else is not found.

A submodule's clone never passes through `POST /v1/clones`, and the parent's
credential works for the parent's repo only. In the clone, run

```text
node /app/packages/sdk/examples/repo-workspaces/repo-submodule.mjs init <path>
```

1. It calls `POST /v1/clones/submodules { cloneCredential, path }`. The
   service reads the path's URL from `.gitmodules` at the clone's HEAD (a
   relative URL is taken from the parent's remote), resolves it as above,
   and records a child clone bound to the session tree and the submodule's
   repo, with a credential of its own. Any session can clone any served
   repo already, so this adds no reach. While a first mirror is made it
   answers `REPO_PREPARING`, and the helper tries again for up to ten minutes.
2. It points the parent's `submodule.<name>.url` at the submodule repo's
   gateway remote (the service returns both; a relative URL in `.gitmodules`
   would otherwise name the parent's gateway), then runs
   `git submodule update --init <path>` with the gateway's
   credential helper and URL rewrites (`url.<gateway>/git/by-url/dev.azure.com/<org>/.insteadOf`
   for each form of each organization the service knows) on the command
   line, which git hands to the submodule's own git processes. A path not
   checked out yet gets `--checkout` too: `git submodule update` skips a
   path whose update mode is `none` and still exits 0, even for a path named
   on its command line (a `.gitmodules` may set `update = none`, so that a
   plain update leaves a large submodule out). A submodule checked out
   already keeps its own update mode.
3. It checks that git checked the path out, as a work tree of its own, then
   writes the child credential, the helper, the rewrites,
   `protocol.file.allow=never` and `submodule.recurse=false` into the
   submodule's git directory, so later fetches and pushes there work without
   global credentials. Pushes go through the gateway like the parent's. When
   git checked nothing out (it skips an unmerged path too, and exits 0), git
   in the empty folder would find the parent clone, so nothing is written
   and the command fails: the parent's credential and settings stay as they
   were, and the child credential, kept in the parent's git directory while
   the submodule is cloned, is removed.

Removing the parent clone removes its child clones' records. A child clone
whose repo leaves the gateway (or is no longer served) moves back with its
session clone, at that clone's next lease or at the submodule's own first
token request at its old gateway remote, as the clone's uid: the
submodule's origin names the repository, its by-url rewrites go, its
parent's `submodule.<name>.url` names the repository too, and the child's
record, and so its credential, goes. A submodule of a submodule, registered
with that submodule's own credential, moves the same way. The service finds
each submodule's git directory at `modules/<name>` inside its parent's (the
session clone's `.git` at the top), with the name from `.gitmodules` at the
parent's HEAD; when it cannot (no such directory, a link, or a name with
`..` or `\`), only the record goes. A child whose repo is still a gateway
repo stays as it is, also when its parent's repo leaves.

A repo added in gateway mode, by `POST /v1/repos`, a first clone or a first
use, gets the credential reference `REPO_SERVICE_REGISTER_CREDENTIAL_KEY` and
the gateway, kept in the state file and restored after a restart, also with
the gateway or adding turned off later. Without
`REPO_SERVICE_REGISTER_PR_TARGETS` it gets no `prTargets`, so its pull
requests may target any branch it has. With
`REPO_SERVICE_REGISTER_PR_TARGETS=default-branch` (the only value) its
`prTargets` are its default branch, as its first mirror names it; a repository
with no default branch yet, such as an empty one, is not added
(`409 REPO_NO_DEFAULT_BRANCH`). A record kept without `prTargets` takes its
mirror's default branch when the service starts; while that cannot be read,
its clones' pull requests are refused with `409 REPO_NO_DEFAULT_BRANCH`. A
record written with `prTargets` keeps them. A
[gateway settings change](#changing-a-repos-gateway-settings) can set or
change its `prTargets` or take it off the gateway; its record keeps that as
well (`gateway: false` off the gateway), and off the gateway it is restored
as a real remote, its upstream, that gets upstream tokens, never as a
sandbox. A change that removes an added repo's `prTargets` lasts until the
next start while `REPO_SERVICE_REGISTER_PR_TARGETS` is set: its record is
then one kept without them.
`REPO_SERVICE_REGISTER_MAX` bounds adds as before, and gateway-mode adds are
refused once the repo volume is `REPO_SERVICE_REGISTER_VOLUME_PERCENT` full
(80 by default).

### Changing a repo's gateway settings

A configured or adopted repo, or one added in gateway mode, can move onto or
off the gateway, or change its `prTargets`, without a restart, in the same
two phases as a
[credential rebind](#moving-a-repository-to-another-credential-reference)
around the embedding application's own configuration update (design rollback:
the entry's `gateway` off). These are programmatic seams too, not HTTP
endpoints or agent tools.

```js
// 1. Record the change; the live configuration doesn't change yet.
await service.beginGatewayChange("app", { gateway: false });
// { repo: "app", from: { gateway: true, prTargets: ["main"] }, to: { gateway: false }, pending: true }

// 2. Update the configuration the service starts from, then:
await service.commitGatewayChange("app", { gateway: false });
// { repo: "app", gateway: false, changed: true }

// Or, if the configuration update failed:
await service.abortGatewayChange("app", { gateway: false });
// { repo: "app", aborted: true }
```

- The request is the entry's new settings: `gateway` (true or false) and
  optional `prTargets`, an allow-list of pull request targets; without it a
  pull request may target any branch the repository has. Begin records
  `{ from, to }` (`gatewayChanges` in the state file).
  An exact retry joins it; another target, or a credential rebind, adoption
  or addition of the name meanwhile, is refused. Commit writes the new
  definition (to `trustedRepositories` for an adopted repo, to its
  `registeredRepos` record for an added one) and removes the record in the
  same snapshot, then switches the live configuration; abort removes the
  record. Retries after either write nothing.
- A restart settles a record left by a crash as it settles a rebind: the
  startup configuration's settings complete or roll it back, other settings
  fail startup with `STATE_INVALID`, an adopted repo the configuration omits
  keeps its trusted settings, and a repo no longer served drops its record.
  An added repo settles from its restored record: since its commit writes
  that record in the snapshot that removes the change, a change left behind
  rolls back.
- A repo leaving the gateway loses its push tokens at once and gets upstream
  tokens again. With `REPO_SERVICE_UPSTREAM_TOKENS=off` it would get no
  token at all, so a request to take it off the gateway is refused
  (`UPSTREAM_TOKENS_OFF`): turn repository tokens on first. Its clones
  follow at their next lease ([Clones and tokens](#clones-and-tokens)).
- Errors: `BAD_REQUEST` (400); `REPO_UNKNOWN` (404); `REPO_SANDBOX` (a
  sandbox repo, configured or added without the gateway), `GATEWAY_FOR_ALL`
  (`gateway: false` while `REPO_SERVICE_GATEWAY=on`), `UPSTREAM_TOKENS_OFF`
  (`gateway: false` while `REPO_SERVICE_UPSTREAM_TOKENS=off`),
  `STATE_REQUIRED`, `REPO_BUSY`, `CHANGE_NOT_PENDING` and `STATE_CONFLICT`
  (409).

### State and records

The gateway's records share the service's state file and its single-writer
rules: `childClones`, `gatewayIntents`, `gatewayForwards` and
`gatewayChanges`, each written only once there is one. Credentials and push
tokens are never written;
clone records keep `credentialHash`, which `GET /v1/clones` does not show.
Log lines: `gateway.push_forwarded`, `gateway.push_rejected`,
`gateway.push_failed`, `gateway.push_unknown`, `gateway.intent_reconciled`,
`gateway.pull_request`, `gateway.ready`, `gateway.not_ready` and
`clone.submodule_registered`, among others.

### Deployment settings with the gateway on

With the gateway on, the repo service's pod holds the deployment's write
credentials, while git and other commands on session files run in that same
pod as the clone uid (1000), on configuration a session wrote. The service
keeps those processes away from its credentials (a fixed environment, no
credential on a command line, a key-checked hook port); the deployment must
keep the pod's own credentials away from that uid too:

- **Workload identity token.** Kubernetes writes the projected service
  account token that workload identity exchanges with mode 0600 only when
  every container in the pod has the same `runAsUser`. Otherwise the file is
  0644, and uid 1000 could read it and exchange it for the write identities.
  Give every container in the repo service's pod the same `runAsUser`.
- **Instance metadata.** Deny pods egress to the instance metadata endpoint
  (169.254.169.254), so no process in them gets a node's identity.
- **Egress allow-lists.** Let the repo service's pod reach DNS, the identity
  provider's endpoints (Microsoft Entra ID) and the upstream repository hosts,
  and nothing else.
- **Service account token.** Set `automountServiceAccountToken: false` on the
  pod; the repo service does not call the Kubernetes API.
- **Operator socket.** An embedding application that takes adoptions,
  credential rebinds or gateway settings changes over a local socket keeps
  that socket root-only: owned by root, mode 0600, in a folder only root can
  enter.
- **The forwarding identity.** Gateway pushes are not confined to a branch
  prefix unless `REPO_SERVICE_GATEWAY_BRANCH_PREFIX` names one: a session can
  update any branch but the protected ones, including branches people and
  automations push to. The repository's branch policies guard the rest, so
  the identity `forwardPush` and `createPullRequest` use must not be able to
  bypass branch policies, force-push or delete branches upstream.

## What `adopt` does

`adopt` is set per repo, in `REPO_SERVICE_REPOS`, by the deployment, and for
the repos added at run time by `REPO_SERVICE_REGISTER_ADOPT`. A file in
the repo cannot turn it on. The service returns it with every lease, the
provider hands it to PilotSwarm, and PilotSwarm then adopts the repo's
`.github/agents`, `.github/skills` and instruction files (`AGENTS.md` and the
like) for sessions whose working folder is in that repo's clone. Only an exact
`true` counts; a repo with no `adopt` adopts nothing. Repo MCP servers and
hooks never run, whatever it says. Proposal section 4.6 has the rules.
duroxide has `.github/copilot-instructions.md` and a skill, so a session in a
duroxide clone gets both. tfenv adds agents. An adopted agent runs as a native
task on the session's model (its own `model` line is dropped). Native tasks
are always on: workers run with `PILOTSWARM_NATIVE_SUBAGENTS=sync` (an `off`
is ignored) and the `copilot.native_tasks` feature flag is always on. Agents that work through GitHub
issues or `gh` cannot do their job against the sandbox remote.

## Each person's own folder

With `PS_HOME_ROOT`, every session gets its person's folder, and the plain
roots in `PS_DEFAULT_EXTRAS` as extra folders. Where the working folder is:

```text
The session has no workspace      ->  cwd = /ws/home/users/<person>
                                      extra folders: shared
The session works in a repo clone ->  cwd = the clone
                                      extra folders: home (= /ws/home/users/<person>), shared
```

Folder names: a signed-in person's email, lowercased, with other characters
as `_` (`Ada@Example.com` -> `ada_example.com`); `_anon` for a portal without
sign-in (everyone shares it). System sessions and their sub-agents get no
default folders: they run as before.

What the person's folder gives the session, also while it works in a clone:

| File | What happens |
|---|---|
| `AGENTS.md` | Instructions for every session. The CLI reads it when the folder is the working folder; in a clone, PilotSwarm adds it to the system message, before the repo's |
| `.github/agents/*.agent.md` | Agents, run as native tasks. The repo's agent wins a name clash |
| `.github/skills/<name>/SKILL.md` | Skills. The repo's skill wins a name clash |

The owner rule: a session may attach only its own person's folder. This is a
path rule against mistakes, not a wall: every session runs as uid 1000.

## Loading an agent or a skill by path

Any agent or skill file in the session's folders can be loaded without
moving there (proposal section 4.12):

```text
load_agent({ path: "notes/tools/finder.agent.md" })     the turn ends; the next turn
                                                         runs it through the task tool
load_skill({ path: "/ws/shared/.github/skills/share-a-file" })   the body at once
load_agent({ unload: "finder" }), load_skill({ unload: "share-a-file" })
```

A relative path starts at the working folder. A load is saved with the
session and read again every turn, so edits take effect. It wins over the
repo's and the person's own agent or skill of the same name. The starter
agent and skill in `/ws/shared` are there to be loaded this way.

## How an agent works

Start working in a repo:

```text
1. create_session_clone({ repo: "duroxide" })   -> { workspace: { root: "a", folder: "sessions/<tree>/duroxide" } }
2. set_session_workspace(workspace)             -> this turn ends; the next one runs in the clone
   or spawn_agent({ task, workspace })          -> a sub-agent works there
3. git switch -c agent/<topic>; edit; commit
4. git push -u origin agent/<topic>             -> the sandbox remote; the helper supplies a token
```

In a clone of a [push gateway](#the-push-gateway-opt-in) repo, step 4
reaches the repository itself, to any branch but the protected ones, and
`repo-branch.mjs` fetches a branch someone else pushed and opens pull
requests ([A session's helper](#a-sessions-helper-repo-branch)).

A repo the service does not serve yet: in step 1,
`create_session_clone({ repo, url })` adds it first where adding is on
([Adding repos at run time](#adding-repos-at-run-time)).

Add the shared folder next to the clone, as an extra folder (section 4.10).
With `PS_DEFAULT_EXTRAS=shared` (the release stamp) every session has it
already; the record's own entry then takes its place:

```text
set_session_workspace({ extra: { shared: { root: "shared" } } })
                                              -> ready in this turn at /ws/shared;
                                                 the working folder stays the clone
set_session_workspace({ extra: { shared: null } })  -> removes it again
```

`createWorkspaceProvider()` in `index.mjs` combines the plain-root provider
with the repo provider (`combineWorkspaceProviders`). A plain root that has a
repo root's name, or whose path overlaps a repo root's path, stops the worker
at start.

## Keeping mirrors fresh

In the background (`startRefresh`, every `REPO_SERVICE_REFRESH_S`, 5 minutes
by default) the service refreshes each mirror: it fetches every branch and
tag from the repository, pruned, points the mirror's `HEAD` where the
repository's points, packs the mirror's refs, and brings the sandbox or
gateway repository up to date. On a network file system every file git
reads or writes costs round trips, so a large mirror can take minutes.

- **Each mirror on a schedule of its own.** A mirror is due again one
  interval after its last refresh ended. A tick each second starts the
  mirrors that are due, the one that has waited longest first, up to
  `REPO_SERVICE_REFRESH_CONCURRENCY` at once (2). A mirror is never refreshed
  twice at once, and a slow one holds a single slot while the others are
  refreshed on time. A failed refresh is logged
  (`[repo-service] refresh failed: ...` for a configured repo,
  `repo.pass_failed` for an added one), and that mirror is due again one
  interval later. The gateway intents left unsettled are settled on a timer
  of their own, at the same interval, one pass at a time. `service.refresh()`
  still refreshes every mirror once, one after another, then settles the
  intents.
- **One full git operation per mirror at a time.** A refresh,
  `POST /v1/mirrors/fetch`, `POST /v1/maintenance`, a first mirror, the
  fetch of a mirror an added repo finds left from an earlier run, and the
  set-up of its gateway repository (at start, or at its first use) wait for
  one another on the same mirror; other mirrors go on. The background refresh
  leaves a mirror another call holds for a later tick rather than wait in a
  slot. The gateway's one-branch fetches into a mirror (after a forwarded
  push, and `repo-branch fetch`) take no such lock, so a push never waits out
  a refresh; git's own ref locks keep two fetches from writing one ref at
  once. Lock order: a gateway branch's lock may be held while waiting for a
  mirror, never the other way round.
- **The fetch.** Every full fetch of a mirror is

  ```text
  git -C <mirror> -c fetch.showForcedUpdates=false -c fetch.unpackLimit=1 fetch -q --prune --no-write-fetch-head origin
  ```

  What it receives stays one pack: by default git unpacks a fetch of fewer
  than 100 objects into a loose file each. It does not walk the history to
  tell whether a branch was forced, and it writes no `FETCH_HEAD`, which would
  list every ref and which nothing reads in a mirror. A deployment's `runGit`
  still finds the mirror after `-C` and the word `fetch`.
- **Maintenance.** After a successful refresh, still holding the mirror, the
  service maintains it when it has no multi-pack index or no commit graph,
  has `REPO_SERVICE_MAINTENANCE_PACKS` packs or more (16), or
  `REPO_SERVICE_MAINTENANCE_HOURS` (24) have passed since its last
  maintenance, or since the service started (this is kept in memory):

  ```text
  git -C <mirror> -c gc.pruneExpire=never -c pack.threads=2 -c pack.windowMemory=256m repack -d -q --geometric=2 --write-midx
  git -C <mirror> commit-graph write --reachable --split --no-progress
  ```

  The repack runs at most two threads with a 256 MiB delta window each, so the
  first repack of a large mirror that was never maintained stays within a
  small pod's memory; it holds that mirror and one refresh slot while it runs.
  Without a multi-pack index git looks for each object pack by pack, and
  without a commit graph it reads each commit out of its pack: a fetch's
  connectivity check and ref updates then take minutes on a large mirror.
  Each run logs `mirror.maintained` (`reason`, `packsBefore`, `packsAfter`,
  `durationMs`) or `mirror.maintenance_failed` (`reason`, `message`). A failure
  leaves the mirror valid and the refresh done, and that mirror is tried again
  after `REPO_SERVICE_MAINTENANCE_HOURS`. `REPO_SERVICE_MAINTENANCE=off` turns
  maintenance off; the refresh is then as before.
- **No object is ever dropped.** Session clones borrow the mirror's objects
  through their alternates, reachable from a mirror ref or not, so
  maintenance never removes one. A geometric repack writes the loose objects
  and the smaller packs, whole, into one new pack, whatever reaches them, and
  deletes only the packs and loose files that pack now holds; it never prunes.
  The commit graph writes files of its own. Nothing runs `gc`, `prune` or an
  expiry. The named operations of `POST /v1/maintenance` follow the same rule
  (proposal section 5.1).

## Idle cleanup

A clone that no session has used for `REPO_SERVICE_IDLE_CLONE_HOURS` is
removed. "Used" means a session took or released a lease on it: every turn
takes one, and a session releases it when it leaves the worker. A clone with
a live lease entry is never removed. Pushed branches live in the remote, so
they outlast the clone; uncommitted and unpushed work does not.

```text
Every 1 to 15 minutes (a twelfth of the idle time):
1. For each clone idle longer than the limit, with no live lease entry:
   a. look inside it, as the session uid: branch, commit, uncommitted
      changes, commits no remote has
   b. delete it (and its tree folder, when it was the last clone there)
   c. keep a removal record, and log one JSON line: event "clone.removed"

When a session of that tree next runs a turn in the clone:
2. The provider finds the folder missing -> POST /v1/clones/restore
3. The service makes a fresh clone at the same path (only after an idle
   removal; a clone removed on request stays removed) -> "clone.restored"
4. The turn runs. Each session that used the old clone gets one note in
   its prompt: when and why it was removed, what was lost, the last branch
   and commit, and how to get a pushed branch back. The note is also in
   the session's history.
```

Checks never restore: the check behind `set_session_workspace` or
`spawn_agent` attaches with `purpose: "check"` and gets `WORKSPACE_FOLDER_MISSING`.
The agent can then call `create_session_clone`, whose answer shows the old
removal.

Looking inside a clone (step 1a, and the same look before a removal on
request) runs git next to the service, on files the session wrote, so it
runs nothing the clone's configuration names. The status that finds
uncommitted work uses the clone's work tree, index and objects with a git
directory the service makes for it outside the exports: a `HEAD` at the
clone's commit and a configuration of the service's own, taken from the
mirror (what git found the volume can do, the object format). The clone's
own configuration and `info/attributes`, which could name a filter or a file
system monitor, and which the session could change while git reads them,
are never read for it. Submodules are not looked into, and a missing object
is never fetched (`GIT_NO_LAZY_FETCH`, git 2.44 or later). Untracked files
that only the clone's `info/exclude` ignores count as uncommitted work.
Every command the service runs on a clone, git or not, runs as the clone's
uid with a fixed environment: `PATH`, no home, no global or system git
configuration. Git there never goes through the deployment's `runGit`,
which may add credentials.

Where to look afterwards:

```text
list_session_clones()          this tree's clones (last use, when each goes) and removed clones
GET /v1/clones?rootSessionId=  the same, from the repo service
the repo pod's log             one JSON line per clone.created, clone.removed, clone.restored,
                               clone.remove_failed; kept by the cluster's log collector
```

On the Azure stamp, the log lines are in Log Analytics, table `ContainerLogV2`
(kept 30 days by default). Each line is stored as parsed JSON, so its fields
can be queried directly:

```kusto
ContainerLogV2
| where ContainerName == "repo-service" and tostring(LogMessage.event) startswith "clone."
| project TimeGenerated, Event = tostring(LogMessage.event), Checkout = tostring(LogMessage.checkout),
          Reason = tostring(LogMessage.reason), Branch = tostring(LogMessage.branch),
          Unpushed = toint(LogMessage.unpushedCommits), Dirty = tobool(LogMessage.dirty)
```

The removal records stay in the service's state file for a year.

## Run it on your laptop

`scripts/local-pilotswarm.sh` runs the whole platform on one machine, this
example included, with no NFS and no Kubernetes:

| Piece | Where |
|---|---|
| PostgreSQL | the `pilotswarm-pg` container (`DATABASE_URL` in `.env`), started if it is stopped |
| Portal | `http://localhost:3001`, with dev sign-in (pick Ada, Alice, Bob, Carol or Dave) and 2 workers inside the portal process |
| Repo service | `http://127.0.0.1:8080`, with the same two repos as the release environment. Agents can add more with `add_repo` from GitHub and Azure DevOps URLs, fetched with your own git credentials (`PS_LOCAL_REPO_PREFIXES`; empty turns it off). The Azure deployment leaves adding off |
| Folders | `~/pilotswarm-local/ws/a`, `shared` and `home`: plain folders with the marker, in place of the NFS exports |

```text
scripts/local-pilotswarm.sh up        start everything
scripts/local-pilotswarm.sh restart   after a code change
scripts/local-pilotswarm.sh down      stop; `reset` also deletes the folders; `logs` follows the logs
```

It needs `.env` with `DATABASE_URL` (local PostgreSQL) and `GITHUB_TOKEN` (a
GitHub Copilot token). Everything runs as you, so nothing is root-owned: the
shared folder's starter files are read-only only by their mode. NFS itself
(mounts, stale mounts, root squash) is not covered.

## Deploying it

For an opt-in Linux deployment without the repo pod's NFS server or the node
attacher, see [managed NFS workspaces](../../../../deploy/providers/azure/managed-workspaces.md).
The managed profile uses retained claims, preserves the worker and portal
paths and repo service URL, and keeps sandbox remotes on its private writer
export. It does not automatically replace a failed writer. The following
deployment instructions describe the legacy backend.

The Azure deployment ships this example when `WORKSPACES_ENABLED=true` is in
the environment settings (default `false`). Set `USER_POOL_MIN_COUNT=2` too,
so cross-node tests have two worker nodes:

```text
deploy/Dockerfile.repo-cache                        the repo pod image: git, the NFS server, this folder
deploy/Dockerfile.worker                            + git, nfs-common, this folder
deploy/Dockerfile.portal                            + plugin/, git (canvas commands)
deploy/providers/azure/services/repo-cache/         the repo-cache service (bicep: manifest container + Flux)
deploy/providers/azure/services/base-infra/bicep/aks.bicep   the `repocache` node pool: one node, no
                                                    autoscaling, tainted so only the repo pod runs there
deploy/providers/azure/gitops/repo-cache/           the repo pod: Deployment (init layout, repo-service,
                                                    privileged nfs), disk, Service (2049, 8080),
                                                    NetworkPolicy (8080 from worker pods only)
deploy/providers/azure/gitops/worker/components/workspaces/   the attacher DaemonSet and the worker patch
deploy/providers/azure/gitops/portal/components/workspaces/   the portal's PLUGIN_DIRS, the Workspace tab
                                                    (the roots at /ws), and canvas commands on
deploy/scripts/lib/workspaces.mjs                   the switch: deploy repo-cache, and add the two
                                                    components to the staged worker and portal overlays
```

The nodes need the kernel NFS server module (`nfsd`); Azure Linux has it. The
NFSv4 root of the repo pod's server is a small in-memory folder with the disk
mounted under it: the kernel cannot export a container's own root (overlayfs).

Turning the switch off later stops deploying these parts but does not remove
what is running: Flux keeps the repo pod from its last upload, and the node
pool stays. To remove them, delete the `repo-cache` Flux configuration
(`az k8s-configuration flux delete`; Flux then deletes the pod and its disk)
and the node pool (`az aks nodepool delete --name repocache`).

What a copy with real repos changes: its repo list and `adopt` per repo, real
remotes with a token minter that uses the deployment identity, server-side
branch rules in its git servers instead of the sandbox hook, and the worker
registry the lease rules read (`isWorkerAlive`). Without `isWorkerAlive`, only
an entry's age decides. Proposal section 12.2 has the list. A copy that turns
the push gateway on also needs its
[deployment settings](#deployment-settings-with-the-gateway-on).

## Tests

- `test/unit/repo-workspaces-example.test.mjs`: the service rules, and its
  mirrors: every full fetch keeps a pack and writes no `FETCH_HEAD`, a mirror's
  full git operations run one at a time, maintenance runs when due and only
  then, and, with a real git, rolls many packs into few and keeps an object no
  ref reaches that a clone borrows.
- `test/unit/repo-workspaces-pass-timer.test.mjs`: the background passes: the
  idle pass and the settling of gateway intents, one pass at a time, and each
  mirror's refresh schedule (a slow mirror holds one slot, never twice at once,
  due one interval after its refresh ended, at most `refreshConcurrency` at once).
- `test/unit/repo-workspaces-phase3.test.mjs`: the sandbox remote, adding
  repos at run time (`add_repo`, and a first clone with a `url`: the add and
  its wait, `REPO_PREPARING`, `REPO_CONFLICT`, `REGISTER_NOT_ALLOWED`, a URL
  served under another name), what added repos adopt and their pull request
  targets (kept, restored, and taken by a record kept without them), clones
  made as another uid than the mirror's owner, the attacher, the plain-root
  provider.
- `test/unit/repo-workspaces-managed.test.mjs`: managed NFS layout checks,
  exclusive writer admission and private sandbox storage (local fixtures only).
- `test/unit/repo-workspaces-credential-rebind.test.mjs`: moving a repository to
  another credential reference, its refusals, and settling an interrupted
  rebind at the next start.
- `test/unit/repo-workspaces-gateway.test.mjs`: the push gateway's clone
  credentials and push tokens, forwarding and its refusals, a developer's
  branch rules (any branch but the protected ones, a correction on someone
  else's branch, a branch refused as not a fast-forward fetched for the
  session, a prefix as a deployment's limit), pull requests (into any
  branch the repository has, its default branch when none is named,
  `prTargets` as an allow-list, auto-complete passed to the hook), the
  `repo-branch` helper (a branch fetched now, a pull request opened, and
  their limits),
  adoption with the gateway, changing a repo's gateway settings (and settling
  an interrupted change at the next start), clones following their repo onto
  and off the gateway, unchanged behaviour without it, and, on Windows, a
  service root given by its 8.3 short name while git reports long ones.
- `test/unit/repo-workspaces-gateway-recovery.test.mjs`: a start that takes
  requests while a slow gateway repository is set up, each use of that repo
  waiting for it, a new gateway repository's packed refs, unclear and timed-out
  forwards, intents left by a restart, submodules through `repo-submodule`
  (a submodule's own submodule included, one `.gitmodules` marks
  `update = none`, and an unmerged one, which leaves the parent clone as it
  was) and their move when their repo leaves the gateway, and first-use
  mirroring in gateway mode.
- `test/unit/repo-workspaces-idle-cleanup.test.mjs`: idle cleanup, removal
  records, restore and the one-time note (I1 to I8).
- `test/unit/repo-workspaces-home.test.mjs`: the home provider: folder names,
  first use and starter files, the owner rule, the settings (H1 to H5).
- `test/local/repo-workspaces.test.js`: a real worker, including a git clone
  and a log share mounted at once, and a clone removed while idle and made
  again on the next turn (I9).
- `deploy/scripts/test/workspaces.test.mjs`: the switch and the rendered
  Kubernetes objects.
