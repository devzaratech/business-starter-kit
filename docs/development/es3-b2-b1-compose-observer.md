# ES3-B2-B1: read-only Docker observer for the Caddy preflight

`createComposeObserver(options)` in `scripts/edge/worker/` implements the `readRuntime`
port of the [ES3-B2-A preflight](es3-b2-a-caddy-preflight.md). Until now that port had
only synthetic implementations. The observer reads one authorized Docker engine and
changes nothing: no gateway, attachment, activation or persisted state.

ES1, ES2, the renderer and the preflight are unchanged. In particular, `scripts/compose/`
is untouched, so the ES2 runtime evidence still applies to it.

## Operator wiring

```js
const command = createDockerCommand({ executable: '/usr/bin/docker' });
const readRuntime = createComposeObserver({
  source: { installationRef, gatewayRef, sourceRef }, // this worker's own identity
  authorization,                                      // ES2 DockerReader authorization
  readInventory: () => inventory.snapshot(),
  command, verifySecretSource
});
createCaddyPreflight({ scope: { installationRef, gatewayRef, sourceRef, hostRef,
  engineRef: engineRefFor(engineId) }, readRuntime, /* other ports */ });
```

Every option is a worker capability. None may come from a project request. The ES2
authorization still accepts only disposable `bsk-es2-*` contexts, so this code cannot read
a default, Desktop or production engine. Widening that is a separate decision.

## Behavior

| Concern | Behavior |
|---|---|
| Engine identity | Endpoint, engine ID and platform are checked before and after the collection. `engineRef` is a hash of the ID the engine reports, never an echo of the request |
| Scope | Plans resolve only from the validated inventory at the requested revision. The result carries the worker's own identity, and the preflight compares it with its pinned scope |
| One collection | ES2 objects, container addresses and network peers come from the same inspect outputs. Each image ID is inspected once per collection |
| Independent sides | Addresses come from container inspect, peers and subnet from network inspect and IPAM. The preflight still compares them |
| Running state | A paused, restarting or dead container is reported as not running |
| Private data | Labels are reduced to ownership labels, because Compose stores host paths in others. Secret mounts carry a scoped `sourceId`, not a path |
| Commands | Only `context inspect`, `info`, `ls` and `inspect` can reach the engine |
| Time | The whole collection has a 5 second default budget. Each command gets the time left, up to 10 seconds. Docker reads block the event loop, so abort takes effect between commands |
| Failure | Errors carry fixed codes. The preflight reports them as `OBSERVATION_UNAVAILABLE` |

An ingress network with IPv6 or more than one IPAM range is rejected, because B1
supports a single private IPv4 subnet.

`docker-command.mjs` is the only edge file that can start a process. It takes an absolute
executable path, uses no shell, removes ambient Docker, Compose and proxy variables, and
never returns stderr. It does not verify the Docker client's own integrity.

## Verification and limits

Run `npm run edge:test`. The observer tests feed Docker-shaped documents through the real
`DockerReader` and the real preflight. The command tests use Node in place of Docker.

**No real Docker engine was read.** The documents follow Docker's inspect format, but only an
authorized disposable run can prove the normalization against a live engine. Two large
collections may also exceed the preflight's 10 second default. That run must measure it, and the
operator can raise the limit to 30 seconds.

An attached gateway still fails as an extra peer. The [backlog](../engineering/ESX_BACKLOG.md)
lists that policy as ES3-B2-B3, with the remaining steps to activation.

To roll back, revert the commit. Nothing is persisted or migrated.
