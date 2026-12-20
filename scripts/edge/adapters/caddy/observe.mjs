import { isDeepStrictEqual } from 'node:util';
import { canonical, compare, hash } from '../../lib/model.mjs';
import { inspectAddress, reject } from './resolve.mjs';

const targetKey = t => JSON.stringify([t?.installationRef, t?.projectRef, t?.environmentRef, t?.deploymentRef]);
const digest = /^sha256:[a-f0-9]{64}$/;
const equal = (a, b) => isDeepStrictEqual(canonical(a), canonical(b));
export const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));

export function selectAdmissions(inventory, candidate) {
  if (!fields(inventory, ['version', 'host', 'revision', 'entries']) || inventory.version !== 1 ||
    inventory.host?.hostRef !== candidate.target.hostRef || !Number.isSafeInteger(inventory.revision) ||
    inventory.revision < 0 || !Array.isArray(inventory.entries) || inventory.entries.length > 1000) reject('INVENTORY_SCOPE');
  // ES3-A validates that all routes for one deployment select the same service.
  const wanted = new Map(candidate.desired.routes.map(r => [targetKey(r.upstream), r.upstream.serviceRef]));
  const entries = new Map();
  for (const entry of inventory.entries) {
    const key = targetKey(entry?.plan?.target);
    if (!wanted.has(key)) continue;
    if (entries.has(key)) reject('DEPLOYMENT_AMBIGUOUS');
    if (entry.plan.target.hostRef !== candidate.target.hostRef) reject('OWNERSHIP');
    entries.set(key, { entry, serviceRef: wanted.get(key) });
  }
  if (wanted.size !== entries.size) reject('DEPLOYMENT_MISSING');
  return [...entries.values()].sort((a, b) => compare(a.entry.plan.planId, b.entry.plan.planId));
}

// Restore the ES2 representation only in the private B1 input. The worker has
// already authorized the actual bind with validateSecretMount on this engine.
function composeObject(plan, object) {
  if (object?.kind !== 'container' || !Object.hasOwn(object, 'secretMounts')) return object;
  const service = object.labels?.['dev.bsk.service'];
  const bindings = plan.compose.services[service]?.secrets ?? [];
  if (!Array.isArray(object.secretMounts) || object.secretMounts.length !== bindings.length) reject('RUNTIME_POLICY');
  const secretMounts = object.secretMounts.map(m => {
    if (!fields(m, ['ref', 'sourceId', 'target', 'readOnly'])) reject('RUNTIME_POLICY');
    const binding = bindings.find(b => b.target === m.ref);
    const source = binding && plan.compose.secrets[binding.source]?.file;
    if (!source || m.sourceId !== hash({ planId: plan.planId, service, containerId: object.id, source })) reject('RUNTIME_POLICY');
    // Preserve the observed fields for inspectLimits' exact comparison.
    return { ref: m.ref, source, target: m.target, readOnly: m.readOnly };
  });
  return { ...object, secretMounts };
}

export function runtimeBundle(sample, candidate, scope, selections, started, finished) {
  if (!fields(sample, ['scope', 'collectedAt', 'deployments']) || !Array.isArray(sample.deployments) ||
    sample.deployments.length !== selections.length) reject('OBSERVATION_INCOMPLETE');
  if (!equal(sample.scope, scope)) reject('OBSERVATION_SCOPE');
  if (![sample.collectedAt, started, finished].every(n => Number.isSafeInteger(n) && n >= 0) || sample.collectedAt < started ||
    sample.collectedAt > finished) reject('OBSERVATION_STALE');
  if (Buffer.byteLength(JSON.stringify(sample)) > 32 * 1024 * 1024) reject('OBSERVATION_INCOMPLETE');
  const byPlan = new Map();
  for (const deployment of sample.deployments) {
    if (!fields(deployment, ['planId', 'objects', 'addresses', 'containers', 'ingressPeers']) ||
      !Array.isArray(deployment.containers) || deployment.containers.length > 1000 ||
      !Array.isArray(deployment.ingressPeers) || deployment.ingressPeers.length > 1000 ||
      byPlan.has(deployment.planId)) reject('OBSERVATION_CONTRADICTORY');
    byPlan.set(deployment.planId, deployment);
  }
  const deployments = selections.map(({ entry, serviceRef }) => {
    const d = byPlan.get(entry.plan.planId);
    if (!d) reject('OBSERVATION_INCOMPLETE');
    if (!Array.isArray(d.objects) || d.objects.length > 2200 ||
      !Array.isArray(d.addresses) || d.addresses.length > 1000) reject('RUNTIME_INPUT');
    const workload = entry.plan.workloads.find(w => w.role === 'http' && w.serviceRef === serviceRef);
    if (!workload) reject('ROLE_UNSUPPORTED');
    const objects = d.objects.map(o => composeObject(entry.plan, o));
    const selected = new Set(objects.filter(o => o?.kind === 'container' &&
      o.labels?.['dev.bsk.service'] === workload.name).map(o => o.id));
    // Only B1's address list is projected. Keep all objects and the full sample for ownership checks.
    return { entry, objects, addresses: d.addresses.filter(a => selected.has(a?.containerId)) };
  });
  return { apiVersion: 'bsk.caddy.runtime/v0alpha1', candidatePlanId: candidate.planId,
    registryGeneration: candidate.registryGeneration,
    target: { installationRef: scope.installationRef, gatewayRef: scope.gatewayRef, hostRef: scope.hostRef },
    engineRef: scope.engineRef, deployments };
}

// Call after the B1 renderer verifies ES2 object ownership and expected topology.
export function verifyTopology(sample, runtime) {
  const byPlan = new Map(sample.deployments.map(d => [d.planId, d]));
  const images = new Map();
  for (const { entry, objects, addresses: selected } of runtime.deployments) {
    const { containers: facts, ingressPeers, addresses } = byPlan.get(entry.plan.planId);
    const containers = objects.filter(o => o.kind === 'container');
    const networks = objects.filter(o => o.kind === 'network');
    const ingress = networks.find(n => n.name === entry.plan.compose.networks.ingress.name);
    const members = new Set(ingress.attachments);
    const ips = new Set();
    const expectedPeers = addresses.map(a => {
      inspectAddress(a);
      const { containerId, networkId, ipv4, subnet } = a;
      if (!members.delete(containerId) || networkId !== ingress.id || subnet !== selected[0].subnet ||
        ips.has(ipv4)) reject('OBSERVATION_CONTRADICTORY');
      ips.add(ipv4);
      return { containerId, networkId, ipv4, subnet };
    });
    if (members.size) reject('OBSERVATION_CONTRADICTORY');
    if (!equal(canonical(ingressPeers, true), canonical(expectedPeers, true))) reject('OBSERVATION_CONTRADICTORY');
    if (facts.length !== containers.length) reject('OBSERVATION_CONTRADICTORY');
    const ids = new Set();
    for (const fact of facts) {
      if (!fields(fact, ['containerId', 'imageId', 'inspectedImageId', 'imageRef', 'repoDigests', 'running', 'networks']) ||
        ids.has(fact.containerId) || typeof fact.running !== 'boolean' || !Array.isArray(fact.networks) ||
        !Array.isArray(fact.repoDigests) || typeof fact.imageId !== 'string' || !digest.test(fact.imageId)) {
        reject('OBSERVATION_CONTRADICTORY');
      }
      const container = containers.find(o => o.id === fact.containerId);
      if (!container) reject('OBSERVATION_CONTRADICTORY');
      ids.add(fact.containerId);
      const workload = entry.plan.workloads.find(w => w.name === container.labels['dev.bsk.service']);
      if (container.labels['com.docker.compose.service'] !== workload?.name) reject('OBSERVATION_CONTRADICTORY');
      if (!workload || fact.imageId !== fact.inspectedImageId || fact.imageRef !== workload.image ||
        !fact.repoDigests.includes(workload.image)) reject('ARTIFACT_MISMATCH');
      // Normalize the worker-private clone so observation identity also uses set semantics.
      if (fact.repoDigests.some(ref => typeof ref !== 'string' || !ref)) reject('OBSERVATION_CONTRADICTORY');
      fact.repoDigests = [...new Set(fact.repoDigests)].sort();
      const prior = images.get(fact.imageId);
      if (prior && !isDeepStrictEqual(prior, fact.repoDigests)) reject('OBSERVATION_CONTRADICTORY');
      images.set(fact.imageId, fact.repoDigests);
      const expected = networks.filter(n => container.networks.includes(n.name)).map(n => ({ name: n.name, id: n.id }));
      if (!equal(canonical(fact.networks, true), canonical(expected, true))) reject('OBSERVATION_CONTRADICTORY');
      const address = addresses.find(a => a.containerId === fact.containerId);
      if (address && (address.running !== fact.running || address.imageRef !== fact.imageRef)) reject('OBSERVATION_CONTRADICTORY');
    }
    for (const network of networks) {
      const expected = containers.filter(c => c.networks.includes(network.name)).map(c => c.id).sort();
      if (!Array.isArray(network.attachments) || !equal([...network.attachments].sort(), expected)) reject('OBSERVATION_CONTRADICTORY');
    }
  }
  return hash(canonical(sample.deployments, true));
}
