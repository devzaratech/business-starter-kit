import { DockerReader } from '../../compose/lib/docker.mjs';
import { hash } from '../lib/model.mjs';

const kinds = ['container', 'network', 'volume'];
const scopeFields = ['installationRef', 'hostRef', 'gatewayRef', 'engineRef', 'sourceRef',
  'registryGeneration', 'candidatePlanId', 'inventoryRevision', 'renderId'];
const reference = /^[a-zA-Z0-9_-]{1,256}$/;
const imageId = /^sha256:[a-f0-9]{64}$/;
const objectId = /^[a-f0-9]{64}$/;

function fail(code) { throw Object.assign(new Error(`Runtime observation failed: ${code}.`), { code }); }
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const exact = (value, names) => record(value) && Object.keys(value).length === names.length &&
  names.every(name => Object.hasOwn(value, name));

/** Scope identifier derived from the ID that the engine itself reports. */
export function engineRefFor(engineId) {
  if (typeof engineId !== 'string' || !engineId || engineId.length > 256) fail('ENGINE_IDENTITY');
  return `engine-${hash({ engineId })}`;
}

// Defense in depth around the injected command: this collection can only read.
function readOnly(args, context) {
  if (args[0] === 'context') return args[1] === 'inspect' && args[2] === context;
  if (args[0] !== '--context' || args[1] !== context) return false;
  const [kind, verb] = args.slice(2);
  return kind === 'info' || (kinds.includes(kind) && ['ls', 'inspect'].includes(verb)) || (kind === 'image' && verb === 'inspect');
}

function octets(value) {
  if (typeof value !== 'string' || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) return null;
  const parts = value.split('.').map(Number);
  return parts.every(n => n <= 255) ? parts : null;
}
// The container's own view of its subnet. An unusable address yields no subnet, so B1 rejects it.
function containerSubnet(ipv4, prefix) {
  const parts = octets(ipv4);
  if (!parts || !Number.isSafeInteger(prefix) || prefix < 1 || prefix > 32) return '';
  const size = 2 ** (32 - prefix);
  const address = parts.reduce((n, p) => n * 256 + p, 0);
  const base = address - address % size;
  return `${[24, 16, 8, 0].map(shift => Math.floor(base / 2 ** shift) % 256).join('.')}/${prefix}`;
}

function networkPeers(network) {
  const configs = network.IPAM?.Config;
  if (network.EnableIPv6 === true || !Array.isArray(configs) || configs.length !== 1 ||
    typeof configs[0]?.Subnet !== 'string') fail('IPAM');
  const subnet = configs[0].Subnet;
  const prefix = subnet.split('/')[1];
  return Object.entries(network.Containers ?? {}).map(([containerId, peer]) => {
    const [ipv4, length, ...rest] = String(peer?.IPv4Address ?? '').split('/');
    if (!octets(ipv4) || length !== prefix || rest.length) fail('IPAM');
    return { containerId, networkId: network.Id, ipv4, subnet };
  });
}

// Compose stores host paths in some labels. Only ownership evidence leaves the worker.
const ownershipLabels = labels => Object.fromEntries(Object.entries(labels).filter(([name]) =>
  name.startsWith('dev.bsk.') || ['com.docker.compose.project', 'com.docker.compose.service'].includes(name)));

/**
 * Implements the Caddy preflight `readRuntime` port on one explicitly authorized
 * disposable engine, reusing the ES2 DockerReader. Operator wiring only: every option
 * is a worker capability and none may originate from a project request.
 *
 * @param {object} options
 * @param {{installationRef: string, gatewayRef: string, sourceRef: string}} options.source This worker's own identity.
 * @param {object} options.authorization ES2 DockerReader authorization; pins context, endpoint, engine ID and host.
 * @param {(signal?: AbortSignal) => unknown} options.readInventory Validated ES2 `Inventory.snapshot()` of this host.
 * @param {(args: string[], timeoutMs: number) => string} options.command See createDockerCommand.
 * @param {Function} [options.verifySecretSource] ES2 secret source verifier. Without it secret binds are rejected.
 * @param {() => number} [options.now] Must be the clock given to the preflight.
 * @param {number} [options.timeoutMs] Budget of one whole collection.
 * @returns {(query: {scope: import('../adapters/caddy/ports.d.ts').PreflightScope,
 *   plans: Array<{planId: string, serviceRef: string}>}, signal?: AbortSignal) =>
 *   Promise<import('../adapters/caddy/ports.d.ts').RuntimeObservation>}
 */
export function createComposeObserver({ source: configured, authorization, readInventory, command, verifySecretSource,
  now = Date.now, timeoutMs = 5_000 }) {
  const source = structuredClone(configured);
  if (!exact(source, ['installationRef', 'gatewayRef', 'sourceRef']) ||
    !Object.values(source).every(v => typeof v === 'string' && reference.test(v)) ||
    typeof readInventory !== 'function' || typeof command !== 'function' || typeof now !== 'function' ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) fail('WORKER_CONFIGURATION');
  const pinned = structuredClone(authorization);
  new DockerReader(pinned, command, verifySecretSource); // Reject unsafe contexts at setup, before any read.

  return async function readRuntime(query, signal) {
    const deadline = performance.now() + timeoutMs;
    const captured = { container: new Map(), network: new Map() };
    const run = args => {
      const remaining = deadline - performance.now();
      // DockerReader reports every failure here as DOCKER_READ, without details.
      if (signal?.aborted || remaining < 1 || !readOnly(args, pinned.context)) fail('DOCKER_READ');
      const output = command(args, remaining);
      // Keep the exact inspections that DockerReader normalizes, so all evidence shares one collection.
      if (Object.hasOwn(captured, args[2]) && args[3] === 'inspect') {
        for (const object of JSON.parse(output)) {
          if (!captured[args[2]].has(object.Id)) captured[args[2]].set(object.Id, object);
        }
      }
      return output;
    };
    const reader = new DockerReader(pinned, run, verifySecretSource);
    const json = args => { try { return JSON.parse(reader.call(args)); } catch { fail('DOCKER_READ'); } };
    // Independent of any deployment, so a candidate without routes still proves the engine.
    const identify = () => {
      const endpoint = json(['context', 'inspect', pinned.context, '--format', '{{json .Endpoints.docker.Host}}']);
      if (endpoint !== pinned.endpoint) fail('CONTEXT_MISMATCH');
      const info = json(['--context', pinned.context, 'info', '--format', '{{json .}}']);
      if (info?.ID !== pinned.engineId || info.OSType !== 'linux') fail('CONTEXT_MISMATCH');
      return engineRefFor(info.ID);
    };

    if (!exact(query, ['scope', 'plans']) || !exact(query.scope, scopeFields) || !Array.isArray(query.plans) ||
      query.plans.length > 1000 || !query.plans.every(p => exact(p, ['planId', 'serviceRef'])) ||
      new Set(query.plans.map(p => p.planId)).size !== query.plans.length) fail('QUERY');
    const inventory = await readInventory(signal);
    if (inventory?.host?.hostRef !== pinned.hostRef || !Array.isArray(inventory.entries) ||
      inventory.revision !== query.scope.inventoryRevision) fail('INVENTORY');
    const plans = query.plans.map(({ planId, serviceRef }) => {
      const plan = inventory.entries.find(entry => entry?.plan?.planId === planId)?.plan;
      if (!plan || plan.target.installationRef !== source.installationRef ||
        !plan.workloads.some(w => w.role === 'http' && w.serviceRef === serviceRef)) fail('INVENTORY');
      return plan;
    });

    const images = new Map();
    const inspectImage = id => {
      if (typeof id !== 'string' || !imageId.test(id)) fail('IMAGE');
      if (!images.has(id)) {
        const values = json(['--context', pinned.context, 'image', 'inspect', id]);
        if (!Array.isArray(values) || values.length !== 1 || !Array.isArray(values[0]?.RepoDigests)) fail('IMAGE');
        images.set(id, { id: values[0].Id, repoDigests: values[0].RepoDigests });
      }
      return images.get(id);
    };

    const collect = plan => {
      const objects = reader.resources(plan).map(object => ({ ...object, labels: ownershipLabels(object.labels),
        ...(object.secretMounts ? { secretMounts: object.secretMounts.map(({ source: path, ...mount }) => ({ ...mount,
          sourceId: hash({ planId: plan.planId, service: object.labels['dev.bsk.service'], containerId: object.id, source: path }) })) } : {}) }));
      const ingressName = plan.compose.networks.ingress.name;
      const addresses = []; const containers = [];
      for (const { id } of objects.filter(o => o.kind === 'container')) {
        const raw = captured.container.get(id);
        const state = raw.State;
        if (!record(state) || typeof state.Running !== 'boolean' || typeof raw.Config?.Image !== 'string') fail('CONTAINER');
        const running = state.Running && !state.Paused && !state.Restarting && !state.Dead;
        const image = inspectImage(raw.Image);
        const imageRef = raw.Config.Image;
        const attachments = Object.entries(raw.NetworkSettings.Networks ?? {});
        containers.push({ containerId: id, imageId: raw.Image, inspectedImageId: image.id, imageRef,
          repoDigests: [...image.repoDigests], running, networks: attachments.map(([name, n]) => ({ name, id: n?.NetworkID ?? '' })) });
        const ingress = attachments.find(([name]) => name === ingressName)?.[1];
        if (ingress) addresses.push({ containerId: id, networkId: ingress.NetworkID ?? '', ipv4: ingress.IPAddress ?? '',
          subnet: containerSubnet(ingress.IPAddress, ingress.IPPrefixLen), running, imageRef });
      }
      const ingress = objects.filter(o => o.kind === 'network' && o.name === ingressName);
      if (ingress.length !== 1 || !objectId.test(ingress[0].id)) fail('INGRESS');
      return { planId: plan.planId, objects, addresses, containers,
        ingressPeers: networkPeers(captured.network.get(ingress[0].id)) };
    };

    const engineRef = identify();
    const deployments = [];
    for (const plan of plans) {
      // Docker reads are synchronous. Yield so that the caller's abort can be delivered.
      await new Promise(resolve => setImmediate(resolve));
      deployments.push(collect(plan));
    }
    if (identify() !== engineRef) fail('CONTEXT_MISMATCH');
    const { registryGeneration, candidatePlanId, renderId } = query.scope;
    // Identities are this worker's own. The preflight compares them with its pinned scope.
    return { scope: { ...source, hostRef: pinned.hostRef, engineRef, registryGeneration, candidatePlanId,
      inventoryRevision: inventory.revision, renderId }, collectedAt: now(), deployments };
  };
}
