import { authorization } from '../../compose/test-support/runtime.mjs';
import { secretMounts } from '../../compose/lib/secrets.mjs';
import { caddyFixture } from './caddy.mjs';

/** Synthetic `docker inspect` documents for the caddyFixture deployments. Not a Docker daemon. */
export function engineFixture(f = caddyFixture()) {
  const auth = { ...authorization(), hostRef: f.inventory.host.hostRef };
  const engine = { endpoint: auth.endpoint, info: { ID: auth.engineId, OSType: 'linux' } };
  const raw = { container: [], network: [], volume: [], image: [] };
  for (const [i, { entry: { plan }, objects, addresses }] of f.runtime.deployments.entries()) {
    const networks = objects.filter(o => o.kind === 'network');
    const subnet = n => `172.${(n.name.endsWith('ingress') ? 20 : 30) + i}.0.0/24`;
    const address = (c, n) => addresses.find(a => a.containerId === c.id && a.networkId === n.id)?.ipv4 ??
      subnet(n).replace('0/24', String(50 + n.attachments.indexOf(c.id)));
    for (const o of objects) {
      // Real Compose labels include host paths that must stay inside the worker.
      const labels = { ...o.labels, 'com.docker.compose.project.working_dir': '/srv/host-path-canary' };
      if (o.kind === 'volume') raw.volume.push({ Name: o.name, Labels: labels });
      else if (o.kind === 'network') {
        raw.network.push({ Id: o.id, Name: o.name, Labels: labels, Internal: true, Driver: 'bridge', EnableIPv6: false,
          IPAM: { Config: [{ Subnet: subnet(o), Gateway: subnet(o).replace('0/24', '1') }] },
          Containers: Object.fromEntries(o.attachments.map(id => [id, { IPv4Address: `${address({ id }, o)}/24`, IPv6Address: '' }])) });
      } else {
        const service = o.labels['dev.bsk.service'];
        const image = plan.workloads.find(w => w.name === service).image;
        const imageId = `sha256:${image.split('@sha256:')[1]}`;
        if (!raw.image.some(r => r.Id === imageId)) raw.image.push({ Id: imageId, RepoDigests: [image] });
        raw.container.push({ Id: o.id, Name: `/${o.name}`, Image: imageId, Config: { Image: image, Labels: labels },
          State: { Running: true, Paused: false, Restarting: false, Dead: false },
          HostConfig: { NanoCpus: o.limits.cpuMillis * 1e6, Memory: o.limits.memoryBytes, PidsLimit: o.limits.pids,
            Privileged: false, NetworkMode: o.networks[0] },
          NetworkSettings: { Ports: { '8080/tcp': null }, Networks: Object.fromEntries(networks.filter(n => o.networks.includes(n.name))
            .map(n => [n.name, { NetworkID: n.id, IPAddress: address(o, n), IPPrefixLen: 24 }])) },
          Mounts: [...o.mounts.map(Name => ({ Type: 'volume', Name })), ...secretMounts(plan, service).map(m =>
            ({ Type: 'bind', Source: m.source, Destination: m.target, RW: false }))] });
      }
    }
  }
  const calls = [];
  const command = (args, timeoutMs) => {
    calls.push({ args, timeoutMs });
    if (args[0] === 'context') return JSON.stringify(engine.endpoint);
    const [, , kind, verb] = args;
    if (kind === 'info') return JSON.stringify(engine.info);
    if (verb === 'ls') {
      const scope = args[args.indexOf('--filter') + 1].split('=').at(-1);
      return raw[kind].filter(o => (o.Labels ?? o.Config.Labels)['com.docker.compose.project'] === scope)
        .map(o => o.Id ?? o.Name).join('\n');
    }
    const found = raw[kind].filter(o => o.Id === args[4] || o.Name?.replace(/^\//, '') === args[4]);
    if (!found.length) throw new Error('not found /srv/host-path-canary');
    return JSON.stringify(found);
  };
  return { ...f, fixture: f, auth, engine, raw, calls, command };
}
