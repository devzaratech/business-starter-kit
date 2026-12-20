import test from 'node:test';
import assert from 'node:assert/strict';
import { caddyFixture, recandidate, rebuild } from '../test-support/caddy.mjs';
import { secretMounts, validateSecretMount } from '../../compose/lib/secrets.mjs';
import { hash } from '../lib/model.mjs';
import { runtimeObjects } from '../../compose/test-support/runtime.mjs';
import { createCaddyPreflight } from '../adapters/caddy/preflight.mjs';
import { renderCaddy } from '../adapters/caddy/render.mjs';

function setup(f = caddyFixture()) {
  const calls = [];
  const scope = { ...f.runtime.target, engineRef: f.runtime.engineRef, sourceRef: 'synthetic-host-worker' };
  const inventory = f.inventory;
  const deployments = f.runtime.deployments.map(({ entry, objects, addresses }) => ({ planId: entry.plan.planId,
    objects, addresses, ingressPeers: addresses.map(({ running, imageRef, ...peer }) => peer),
    containers: objects.filter(o => o.kind === 'container').map(c => {
      const imageRef = entry.plan.workloads.find(w => w.name === c.labels['dev.bsk.service']).image;
      const imageId = `sha256:${c.id}`;
      return { containerId: c.id, imageId, inspectedImageId: imageId, imageRef, repoDigests: [imageRef], running: true,
        networks: c.networks.map(name => ({ name, id: objects.find(o => o.kind === 'network' && o.name === name).id })) };
    }) }));
  let time = 50_000;
  const options = { scope, now: () => time, readRegistry: () => { calls.push('registry'); return f.snapshot; },
    readInventory: () => { calls.push('inventory'); return inventory; },
    readRuntime: query => {
      calls.push('runtime');
      assert.deepEqual(query.plans.map(p => p.planId).sort(), deployments.map(d => d.planId).sort());
      return { scope: query.scope, collectedAt: time, deployments };
    },
    validator: {
      version: () => { calls.push('version'); return 'v2.10.2'; },
      validate: query => {
        calls.push('validate');
        assert.equal(JSON.parse(query.configJson).admin.disabled, true);
        assert.match(query.scope.renderId, /^[a-f0-9]{64}$/);
        assert.equal(query.scope.candidatePlanId, f.candidate.planId);
        return true;
      }
    } };
  return { ...f, fixture: f, options, inventory, deployments, calls, tick: n => { time += n; },
    run: () => createCaddyPreflight(options)(f.candidate) };
}

async function rejected(s, code, validation = 'not-performed') {
  const result = await s.run();
  assert.equal(result.state, 'rejected');
  assert.equal(result.validation, validation);
  assert.deepEqual(result.diagnostics, [code]);
  assert.equal(result.applied, null);
  assert.equal(result.observed, null);
  return result;
}

test('preflight uses only worker capabilities, binds the render, and rechecks live reads', async () => {
  const s = setup();
  const before = structuredClone([s.candidate, s.snapshot, s.inventory, s.deployments]);
  const result = await s.run();
  assert.deepEqual(s.calls, ['registry', 'inventory', 'runtime', 'version', 'validate', 'version', 'inventory', 'runtime', 'inventory', 'registry']);
  assert.deepEqual([s.candidate, s.snapshot, s.inventory, s.deployments], before);
  assert.equal(result.state, 'passed');
  assert.equal(result.validation, 'valid');
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.scope, { ...s.options.scope, registryGeneration: 7,
    candidatePlanId: s.candidate.planId, inventoryRevision: 3, renderId: result.scope.renderId });
  assert.match(result.scope.renderId, /^[a-f0-9]{64}$/);
  assert.equal(result.applied, null);
  assert.equal(result.observed, null);
  assert.equal(result.collection.firstAt, 50_000);
  assert.equal(result.collection.lastAt, 50_000);
  assert.match(result.collection.observationId, /^[a-f0-9]{64}$/);
  assert.deepEqual(await s.run(), result);
  s.deployments.reverse();
  for (const d of s.deployments) { d.objects.reverse(); d.containers.reverse(); }
  assert.deepEqual(await s.run(), result);
});

test('project-supplied runtime and candidate tampering cannot reach the runtime reader', async () => {
  const s = setup();
  s.candidate.runtime = s.runtime;
  await rejected(s, 'CANDIDATE');
  assert.deepEqual(s.calls, ['registry']);
});

test('stale registry generation and unsupported listeners fail before observation', async () => {
  const s = setup();
  s.snapshot.generation++;
  await rejected(s, 'STALE_GENERATION');
  s.snapshot.input.gateways[0].spec.listenerPorts = [80, 443];
  recandidate(s.fixture);
  await rejected(s, 'LISTENERS_UNSUPPORTED');
  assert.deepEqual(s.calls, ['registry', 'registry']);
});

test('scope and freshness are checked independently from worker authority', async () => {
  for (const field of ['sourceRef', 'engineRef', 'installationRef', 'hostRef', 'gatewayRef', 'candidatePlanId', 'registryGeneration', 'inventoryRevision', 'renderId']) {
    const s = setup();
    const read = s.options.readRuntime;
    s.options.readRuntime = q => ({ ...read(q), scope: { ...q.scope, [field]: 'other' } });
    await rejected(s, 'OBSERVATION_SCOPE');
  }
  for (const collectedAt of [49_999, 50_001, null]) {
    const s = setup();
    const read = s.options.readRuntime;
    s.options.readRuntime = q => ({ ...read(q), collectedAt });
    await rejected(s, 'OBSERVATION_STALE');
  }
  const s = setup();
  s.options.readRuntime = undefined;
  await rejected(s, 'OBSERVATION_UNAVAILABLE');
});

test('missing admission, foreign ownership and ambiguous identities are rejected', async () => {
  const missing = setup(); missing.inventory.entries.pop();
  await rejected(missing, 'DEPLOYMENT_MISSING');
  const foreign = setup(); foreign.deployments[0].objects[0].labels['dev.bsk.project'] = 'foreign';
  await rejected(foreign, 'OWNERSHIP');
  const ambiguous = setup(); ambiguous.deployments[0].containers.push(ambiguous.deployments[0].containers[0]);
  await rejected(ambiguous, 'OBSERVATION_CONTRADICTORY');
  const networks = setup();
  const [a, b] = networks.deployments.map(d => d.objects.filter(o => o.kind === 'network'));
  a[0].id = b[0].id;
  await rejected(networks, 'OWNERSHIP');
});

test('incomplete links, unexpected ingress peers and data-network leaks fail closed', async () => {
  const missing = setup(); missing.deployments[0].containers[0].networks.pop();
  await rejected(missing, 'OBSERVATION_CONTRADICTORY');
  const missingPeer = setup();
  missingPeer.deployments[0].objects.find(o => o.kind === 'network' && o.name.endsWith('data')).attachments.pop();
  await rejected(missingPeer, 'OBSERVATION_CONTRADICTORY');
  const foreign = setup(); foreign.deployments[0].objects.find(o => o.kind === 'network').attachments.push('a'.repeat(64));
  await rejected(foreign, 'RUNTIME_POLICY');
  const leak = setup();
  const d = leak.deployments[0];
  const data = d.objects.find(o => o.kind === 'container' && o.labels['dev.bsk.service'] === 'db');
  const ingress = d.objects.find(o => o.kind === 'network' && o.name.endsWith('ingress'));
  data.networks.push(ingress.name); ingress.attachments.push(data.id);
  await rejected(leak, 'RUNTIME_POLICY');
});

test('unsafe endpoints and images with no matching immutable reference are rejected', async () => {
  const unsafe = setup(); unsafe.deployments[0].addresses[0].ipv4 = '8.8.8.8';
  await rejected(unsafe, 'ENDPOINT_POLICY');
  const wrongImage = setup(); wrongImage.deployments[0].containers[0].repoDigests = ['fixture/not-admitted'];
  await rejected(wrongImage, 'ARTIFACT_MISMATCH');
  const wrongImageId = setup(); wrongImageId.deployments[0].containers[0].inspectedImageId = `sha256:${'b'.repeat(64)}`;
  await rejected(wrongImageId, 'ARTIFACT_MISMATCH');
});

for (const otherDeployment of [0, 1]) {
  test(`shared image evidence must agree ${otherDeployment ? 'across deployments' : 'within a deployment'}`, async () => {
    const s = setup();
    const a = s.deployments[0].containers[0];
    const b = s.deployments[otherDeployment].containers[1];
    assert.notEqual(a.imageRef, b.imageRef);
    b.imageId = b.inspectedImageId = a.imageId;
    await rejected(s, 'OBSERVATION_CONTRADICTORY');
    assert.ok(!s.calls.includes('validate'));

    a.repoDigests = [a.imageRef, b.imageRef];
    b.repoDigests = [b.imageRef, a.imageRef];
    const result = await s.run();
    assert.equal(result.state, 'passed');
    b.repoDigests.push(a.imageRef);
    assert.deepEqual(await s.run(), result);
  });
}

function withSecret() {
  const s = setup();
  const deployment = s.runtime.deployments[0];
  const { request } = deployment.entry;
  const { installationRef, projectRef, environmentRef } = request.target;
  for (const declarations of [request.declarations, s.snapshot.input.declarations]) {
    declarations.resources.find(r => r.kind === 'Service' && r.metadata.projectRef === projectRef).spec.secretRefs = ['token'];
  }
  request.secretProvider = { kind: 'disposable-synthetic', bindings: [
    { installationRef, projectRef, environmentRef, serviceRef: 'http', ref: 'token' }
  ] };
  rebuild(deployment);
  const { plan } = deployment.entry;
  const d = s.deployments[0];
  d.planId = plan.planId;
  const http = d.objects.find(o => o.kind === 'container' && o.labels['dev.bsk.service'] === 'http');
  const [expected] = secretMounts(plan, 'http');
  const raw = { Type: 'bind', Source: expected.source, Destination: expected.target, RW: false };
  const approved = validateSecretMount(plan, 'http', raw, (p, service, mount) =>
    p === plan && service === 'http' && mount.source === expected.source);
  const { source, ...mount } = approved;
  const sourceId = hash({ planId: plan.planId, service: 'http', containerId: http.id, source });
  http.secretMounts = [{ ...mount, sourceId }];
  return { s, http, approved };
}

test('ES2 verified mounts cross the runtime port without source paths or values', async () => {
  const { s, approved } = withSecret();
  const read = s.options.readRuntime;
  const exchanges = [];
  s.options.readRuntime = q => {
    const sample = read(q);
    exchanges.push(q, sample);
    return sample;
  };
  const result = await s.run();
  assert.equal(result.state, 'passed');
  assert.equal(JSON.stringify([exchanges, result]).includes(approved.source), false);
  s.options.readRuntime = () => { throw new Error(approved.source + ' synthetic-canary'); };
  const failure = await rejected(s, 'OBSERVATION_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(failure), /synthetic-canary|bsk-fixture-secrets/);
});

test('mount evidence rejects raw paths, substitution, wrong destination, write access and service reuse', async () => {
  const { s, http, approved } = withSecret();
  const [mount] = http.secretMounts;
  for (const evidence of [[], [approved], [{ ...mount, sourceId: '0'.repeat(64) }],
    [{ ...mount, target: '/unexpected' }], [{ ...mount, readOnly: false }], [mount, mount]]) {
    http.secretMounts = evidence;
    await rejected(s, 'RUNTIME_POLICY');
  }
  http.secretMounts = [mount];
  s.deployments[0].objects.find(o => o.kind === 'container' && o.labels['dev.bsk.service'] === 'db').secretMounts = [mount];
  await rejected(s, 'RUNTIME_POLICY');
  assert.ok(!s.calls.includes('validate'));
});

test('container-side IP and network-side peer/IPAM evidence must agree', async () => {
  for (const [key, value] of [['ipv4', '172.20.0.3'], ['networkId', 'a'.repeat(64)], ['subnet', '172.20.0.0/25']]) {
    const s = setup();
    s.deployments[0].ingressPeers[0][key] = value;
    await rejected(s, 'OBSERVATION_CONTRADICTORY');
  }
  const missing = setup(); missing.deployments[0].ingressPeers.pop();
  await rejected(missing, 'OBSERVATION_CONTRADICTORY');
});

function multiHttp() {
  const f = caddyFixture();
  const d = f.runtime.deployments[0];
  const { request } = d.entry;
  for (const declarations of [request.declarations, f.snapshot.input.declarations]) {
    const other = structuredClone(declarations.resources.find(r => r.kind === 'Service'));
    other.metadata.name = 'secondary';
    other.spec.port = 9090;
    declarations.resources.push(other);
  }
  const http = request.workloads[0];
  request.workloads.push({ ...structuredClone(http), name: 'aux', serviceRef: 'secondary' });
  http.resources.replicas = 2;
  rebuild(d);
  for (const c of runtimeObjects(d.entry.plan).filter(o => o.kind === 'container' &&
    !d.objects.some(existing => existing.name === o.name))) {
    c.id = hash(c.name);
    d.objects.push(c);
    for (const n of d.objects.filter(o => o.kind === 'network' && c.networks.includes(o.name))) n.attachments.push(c.id);
    const ipv4 = c.labels['dev.bsk.service'] === 'aux' ? '172.20.0.9' : '172.20.0.3';
    d.addresses.push({ ...d.addresses[0], containerId: c.id, ipv4 });
  }
  return setup(f);
}

test('the worker receives the selected service and only its two replicas enter Caddy', async () => {
  const s = multiHttp();
  const read = s.options.readRuntime;
  const selections = [];
  s.options.readRuntime = q => {
    selections.push(q.plans.find(p => p.planId === s.deployments[0].planId).serviceRef);
    return read(q);
  };
  let json;
  s.options.validator.validate = q => { json = q.configJson; return true; };
  const result = await s.run();
  assert.equal(result.state, 'passed');
  assert.deepEqual(selections, ['http', 'http']);
  const routes = JSON.parse(json).apps.http.servers.bsk.routes.filter(r => r.match?.[0].host[0].endsWith('.alpha.test'));
  assert.ok(routes.length > 0);
  for (const r of routes) assert.deepEqual(r.handle.at(-1).upstreams, [{ dial: '172.20.0.2:8080' }, { dial: '172.20.0.3:8080' }]);
  assert.doesNotMatch(json, /172\.20\.0\.9|:9090/);

  const { input } = s.snapshot;
  input.deployments[0].resource.spec.serviceRef = 'secondary';
  for (const r of input.routes.filter(r => r.metadata.projectRef === 'alpha')) r.spec.serviceRef = 'secondary';
  recandidate(s.fixture);
  assert.equal((await s.run()).state, 'passed');
  assert.deepEqual(selections.slice(2), ['secondary', 'secondary']);
  assert.match(json, /172\.20\.0\.9:9090/);
  assert.doesNotMatch(json, /172\.20\.0\.[23]:8080/);
});

test('unselected ingress members still require complete, unique and authorized peer evidence', async () => {
  for (const mutate of [
    (d, i) => d.ingressPeers.splice(i, 1),
    (d, i) => d.ingressPeers.push(d.ingressPeers[i]),
    (d, i) => { d.ingressPeers[i].containerId = 'f'.repeat(64); },
    (d, i) => { d.ingressPeers.splice(i, 1); d.addresses.splice(i, 1); },
    (d, i) => { d.ingressPeers[i].ipv4 = d.addresses[i].ipv4 = '172.20.0.2'; },
    (d, i) => { d.ingressPeers[i].subnet = d.addresses[i].subnet = '172.20.0.0/25'; },
    (d, i) => { d.ingressPeers[i].networkId = d.addresses[i].networkId =
      d.objects.find(o => o.kind === 'network' && o.name.endsWith('data')).id; },
    (d, i) => { d.objects.find(o => o.id === d.addresses[i].containerId).labels['com.docker.compose.service'] = 'http'; }
  ]) {
    const s = multiHttp();
    const d = s.deployments[0];
    mutate(d, d.addresses.findIndex(a => a.ipv4 === '172.20.0.9'));
    await rejected(s, 'OBSERVATION_CONTRADICTORY');
    assert.ok(!s.calls.includes('validate'));
  }
});

test('validator fails closed for invalid config, unavailable tooling, timeouts and version divergence', async () => {
  const invalid = setup(); invalid.options.validator.validate = () => false;
  await rejected(invalid, 'CADDY_CONFIG_INVALID', 'invalid');
  const absent = setup(); absent.options.validator = undefined;
  await rejected(absent, 'CADDY_VALIDATOR_UNAVAILABLE', 'unavailable');
  const unavailable = setup(); unavailable.options.validator.validate = () => { throw new Error('private tool output'); };
  assert.doesNotMatch(JSON.stringify(await rejected(unavailable, 'CADDY_VALIDATOR_UNAVAILABLE', 'unavailable')), /private tool output/);
  const wrong = setup(); wrong.options.validator.version = () => 'v2.10.20';
  await rejected(wrong, 'CADDY_VERSION_MISMATCH', 'version-mismatch');
  assert.ok(!wrong.calls.includes('validate'));
  const swapped = setup();
  let probes = 0;
  swapped.options.validator.version = () => ++probes === 1 ? 'v2.10.2' : 'v2.10.20';
  await rejected(swapped, 'CADDY_VERSION_MISMATCH', 'version-mismatch');
  const hung = setup(); hung.options.timeoutMs = 1000;
  let signal;
  hung.options.validator.validate = (_, s) => { signal = s; return new Promise(() => {}); };
  await rejected(hung, 'PREFLIGHT_TIMEOUT', 'unavailable');
  assert.equal(signal.aborted, true);
});

test('the validator receives the exact B1 JSON bytes and matching render identity', async () => {
  const s = setup();
  const expected = renderCaddy(s.candidate, { snapshot: s.snapshot, runtime: s.runtime });
  let received;
  s.options.validator.validate = query => { received = query; return true; };
  assert.equal((await s.run()).state, 'passed');
  assert.equal(received.configJson, JSON.stringify(expected.config));
  assert.equal(received.scope.renderId, expected.renderId);
});

test('pending reads and version probes receive cancellation at the preflight deadline', async () => {
  await Promise.all(['readRegistry', 'readInventory', 'readRuntime', 'version'].map(async port => {
    const s = setup();
    s.options.timeoutMs = 2000;
    let signal;
    const target = port === 'version' ? s.options.validator : s.options;
    target[port] = (...args) => { signal = args.at(-1); return new Promise(() => {}); };
    await rejected(s, 'PREFLIGHT_TIMEOUT', port === 'version' ? 'unavailable' : 'not-performed');
    assert.equal(signal?.aborted, true, port);
    assert.ok(!s.calls.includes('validate'));
  }));
});

test('non-boolean validator responses cannot authorize a render', async () => {
  for (const response of [0, 'true', { valid: true }, undefined]) {
    const s = setup();
    s.options.validator.validate = () => response;
    await rejected(s, 'CADDY_VALIDATOR_UNAVAILABLE', 'unavailable');
  }
});

test('a same-revision inventory replacement on the third read invalidates validation', async () => {
  const s = setup();
  let reads = 0;
  s.options.readInventory = () => {
    const snapshot = structuredClone(s.inventory);
    if (++reads === 3) snapshot.host.capacity.cpuMillis++;
    return snapshot;
  };
  await rejected(s, 'INVENTORY_CHANGED', 'valid');
  assert.equal(reads, 3);
});

test('individually fresh observations cannot go backwards across validation', async () => {
  const s = setup();
  s.options.validator.validate = () => { s.tick(-1); return true; };
  await rejected(s, 'OBSERVATION_STALE', 'valid');
});

test('equivalent reordering between collections preserves preflight identity', async () => {
  const s = multiHttp();
  const before = await s.run();
  assert.equal(before.state, 'passed');
  s.options.validator.validate = () => {
    for (const d of s.deployments.reverse()) {
      d.addresses.reverse();
      d.ingressPeers.reverse();
      for (const c of d.containers.reverse()) c.networks.reverse();
      for (const o of d.objects.reverse()) o.attachments?.reverse();
    }
    return true;
  };
  assert.deepEqual(await s.run(), before);
});

test('changes during validation invalidate a successful validator response', async () => {
  const changed = setup(); changed.options.validator.validate = () => {
    changed.deployments[0].addresses[0].ipv4 = '172.20.0.3';
    changed.deployments[0].ingressPeers[0].ipv4 = '172.20.0.3';
    return true;
  };
  await rejected(changed, 'OBSERVATION_CHANGED', 'valid');
  const registry = setup(); registry.options.validator.validate = () => { registry.snapshot.generation++; return true; };
  await rejected(registry, 'STALE_GENERATION', 'valid');
  const inventory = setup(); inventory.options.validator.validate = () => { inventory.inventory.revision++; return true; };
  await rejected(inventory, 'INVENTORY_CHANGED', 'valid');
  const contradictoryInventory = setup();
  contradictoryInventory.options.validator.validate = () => { contradictoryInventory.inventory.host.capacity.cpuMillis += 100; return true; };
  await rejected(contradictoryInventory, 'INVENTORY_CHANGED', 'valid');
  const contradictoryRegistry = setup();
  contradictoryRegistry.options.validator.validate = () => {
    contradictoryRegistry.snapshot.input.declarations.resources.find(r => r.kind === 'Project').spec.ownerRef = 'other-owner';
    return true;
  };
  await rejected(contradictoryRegistry, 'REGISTRY_CHANGED', 'valid');
});

test('a replacement image object is detected even when the rendered endpoint stays the same', async () => {
  const s = setup();
  s.options.validator.validate = () => {
    const fact = s.deployments[0].containers[0];
    fact.imageId = fact.inspectedImageId = `sha256:${'f'.repeat(64)}`;
    return true;
  };
  await rejected(s, 'OBSERVATION_CHANGED', 'valid');
});
