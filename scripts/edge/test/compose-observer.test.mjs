import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { engineFixture } from '../test-support/docker-engine.mjs';
import { caddyFixture, rebuild } from '../test-support/caddy.mjs';
import { createComposeObserver, engineRefFor } from '../worker/compose-observer.mjs';
import { createDockerCommand } from '../worker/docker-command.mjs';
import { DockerReader } from '../../compose/lib/docker.mjs';
import { createCaddyPreflight } from '../adapters/caddy/preflight.mjs';
import { planCandidate } from '../lib/plan.mjs';

function setup(f) {
  const e = engineFixture(f);
  const source = { installationRef: e.snapshot.input.installationRef, gatewayRef: 'edge', sourceRef: 'host-worker' };
  const options = { source, authorization: e.auth, readInventory: () => e.inventory, command: e.command, now: () => 50_000 };
  const scope = { ...source, hostRef: 'host-a', engineRef: engineRefFor(e.auth.engineId) };
  const query = { scope: { ...scope, registryGeneration: 7, candidatePlanId: e.candidate.planId, inventoryRevision: 3, renderId: null },
    plans: e.inventory.entries.map(({ plan }) => ({ planId: plan.planId, serviceRef: 'http' })) };
  const s = { ...e, options, scope, query, validated: [] };
  s.observe = signal => createComposeObserver(options)(query, signal);
  s.preflight = () => createCaddyPreflight({ scope, now: options.now, readRegistry: () => e.snapshot, readInventory: options.readInventory,
    readRuntime: createComposeObserver(options),
    validator: { version: () => 'v2.10.2', validate: q => { s.validated.push(q.configJson); return true; } } })(e.fixture.candidate);
  s.http = () => e.raw.container.find(c => c.Config.Labels['dev.bsk.service'] === 'http');
  s.ingress = () => e.raw.network.find(n => n.Name.endsWith('ingress'));
  return s;
}
async function rejected(s, code) {
  const result = await s.preflight();
  assert.equal(result.state, 'rejected');
  assert.deepEqual(result.diagnostics, [code]);
  assert.deepEqual(s.validated, []);
}
const coded = code => error => error.code === code && !/canary|bsk-fixture-secrets/.test(error.message);

test('observed engine evidence passes the unchanged preflight and yields only inspected upstreams', async () => {
  const s = setup();
  const before = structuredClone([s.raw, s.inventory, s.query]);
  const result = await s.preflight();
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.state, 'passed');
  assert.equal(result.applied, null);
  assert.equal(result.observed, null);
  const dials = new Set(JSON.parse(s.validated[0]).apps.http.servers.bsk.routes
    .flatMap(r => r.handle.at(-1).upstreams ?? []).map(u => u.dial));
  assert.deepEqual([...dials].sort(), ['172.20.0.2:8080', '172.21.0.2:8080', '172.22.0.2:8080']);
  assert.deepEqual([s.raw, s.inventory, s.query], before);
});

test('every command is read-only, bounded and pinned, and engine identity brackets the collection', async () => {
  const s = setup();
  await s.observe();
  const verbs = s.calls.map(({ args }) => args[0] === 'context' ? 'context' : args.slice(2, 4).join(' ').replace(/ --format$/, ''));
  assert.deepEqual([verbs.slice(0, 2), verbs.slice(-2)], [['context', 'info'], ['context', 'info']]);
  assert.deepEqual([...new Set(verbs)].sort(), ['container inspect', 'container ls', 'context', 'image inspect', 'info',
    'network inspect', 'network ls', 'volume inspect', 'volume ls']);
  for (const { args, timeoutMs } of s.calls) {
    assert.ok(args[0] === 'context' ? args[2] === s.auth.context : args[1] === s.auth.context);
    assert.ok(timeoutMs > 0 && timeoutMs <= 5_000);
  }
});

test('observation excludes host paths and carries secret mounts only as scoped evidence', async () => {
  const f = caddyFixture();
  const d = f.runtime.deployments[0];
  const { request } = d.entry;
  const { installationRef, projectRef, environmentRef } = request.target;
  for (const declarations of [request.declarations, f.snapshot.input.declarations]) {
    declarations.resources.find(r => r.kind === 'Service' && r.metadata.projectRef === projectRef).spec.secretRefs = ['token'];
  }
  request.secretProvider = { kind: 'disposable-synthetic', bindings: [{ installationRef, projectRef, environmentRef, serviceRef: 'http', ref: 'token' }] };
  rebuild(d);
  f.candidate = planCandidate(f.snapshot, 'edge');
  const s = setup(f);
  await assert.rejects(s.observe(), coded('SECRET_REFERENCE')); // No verifier, no secret binds.
  const verified = [];
  s.options.verifySecretSource = (plan, service, mount) => { verified.push(mount.source); return true; };
  const sample = await s.observe();
  assert.ok(verified.length);
  assert.doesNotMatch(JSON.stringify(sample), /canary|working_dir|bsk-fixture-secrets/);
  const mounts = sample.deployments.flatMap(x => x.objects.flatMap(o => o.secretMounts ?? []));
  assert.deepEqual(mounts.map(({ sourceId, ...m }) => m), [{ ref: 'token', target: '/run/secrets/token', readOnly: true }]);
  assert.equal((await s.preflight()).state, 'passed');
  s.http().Mounts.at(-1).RW = true;
  await assert.rejects(s.observe(), coded('SECRET_REFERENCE'));
});

test('a different engine, endpoint or platform is rejected before and after collection', async () => {
  for (const change of [e => { e.endpoint = 'unix:///other/docker.sock'; }, e => { e.info.ID = 'replaced'; }, e => { e.info.OSType = 'windows'; }]) {
    const first = setup(); change(first.engine);
    await assert.rejects(first.observe(), coded('CONTEXT_MISMATCH'));
    assert.ok(first.calls.every(({ args }) => args[0] === 'context' || args[2] === 'info'));
    const late = setup();
    await late.observe();
    const total = late.calls.length;
    const inner = late.options.command; let n = 0;
    late.options.command = (...args) => { if (++n === total - 1) change(late.engine); return inner(...args); };
    await assert.rejects(late.observe(), coded('CONTEXT_MISMATCH'));
  }
});

test('the worker reports its own identity instead of echoing the requested scope', async () => {
  for (const key of ['installationRef', 'gatewayRef', 'hostRef', 'engineRef', 'sourceRef']) {
    const s = setup();
    s.scope[key] = s.query.scope[key] = 'requested-other';
    assert.notEqual((await s.observe()).scope[key], 'requested-other');
  }
  const s = setup(); s.scope.engineRef = 'engine-claimed';
  await rejected(s, 'OBSERVATION_SCOPE');
});

test('plans resolve only from the validated inventory at the requested revision', async () => {
  for (const change of [
    s => { s.query.plans[0].planId = 'f'.repeat(64); }, s => { s.query.plans[0].serviceRef = 'db'; },
    s => { s.query.scope.inventoryRevision = 2; }, s => { s.options.readInventory = () => ({ ...s.inventory, host: { hostRef: 'other' } }); },
    s => { s.options.source = { ...s.options.source, installationRef: 'other' }; }
  ]) {
    const s = setup(); change(s);
    await assert.rejects(s.observe(), coded('INVENTORY'));
    assert.equal(s.calls.length, 0);
  }
  for (const change of [s => { s.query.plans.push(s.query.plans[0]); }, s => { s.query.endpoint = 'tcp://other'; }, s => { s.query.plans[0].source = '/x'; }]) {
    const s = setup(); change(s);
    await assert.rejects(s.observe(), coded('QUERY'));
  }
});

test('unsafe runtime state is reported truthfully and rejected by the preflight', async () => {
  const cases = [
    ['ENDPOINT_POLICY', s => { s.http().State.Running = false; }],
    ['ENDPOINT_POLICY', s => { s.http().State.Paused = true; }],
    ['ENDPOINT_POLICY', s => { const n = s.http().NetworkSettings.Networks[s.ingress().Name]; n.IPAddress = ''; n.IPPrefixLen = 0; }],
    ['ARTIFACT_MISMATCH', s => { s.http().Config.Image = 'fixture/http:latest'; }],
    ['ARTIFACT_MISMATCH', s => { s.raw.image.find(i => i.Id === s.http().Image).RepoDigests = []; }],
    ['RUNTIME_POLICY', s => { s.ingress().Containers['f'.repeat(64)] = { IPv4Address: '172.20.0.9/24' }; }],
    ['RUNTIME_POLICY', s => { s.http().HostConfig.Privileged = true; }],
    ['OWNERSHIP', s => { s.http().Config.Labels['dev.bsk.project'] = 'bravo'; }],
    ['OBSERVATION_CONTRADICTORY', s => { s.ingress().Containers[s.http().Id].IPv4Address = '172.20.0.7/24'; }],
    ['OBSERVATION_CONTRADICTORY', s => { s.ingress().IPAM.Config[0].Subnet = '172.99.0.0/24'; }]
  ];
  for (const [code, change] of cases) { const s = setup(); change(s); await rejected(s, code); }
  const substituted = setup();
  const inner = substituted.options.command;
  substituted.options.command = (...args) => inner(...args).replace(/^\[\{"Id":"sha256:[a-f0-9]{64}"/, `[{"Id":"sha256:${'9'.repeat(64)}"`);
  await rejected(substituted, 'ARTIFACT_MISMATCH');
});

test('a mutating command from a changed reader never reaches the engine', async t => {
  const s = setup();
  t.mock.method(DockerReader.prototype, 'resources', function () { this.call(['--context', s.auth.context, 'container', 'rm', 'x']); });
  await assert.rejects(s.observe(), coded('DOCKER_READ'));
  assert.ok(!s.calls.some(({ args }) => args.includes('rm')));
});

test('evidence that cannot be normalized makes the observation unavailable', async () => {
  const cases = [
    ['IPAM', s => { s.ingress().IPAM.Config.push({ Subnet: 'fd00::/64' }); }],
    ['IPAM', s => { s.ingress().EnableIPv6 = true; }],
    ['IPAM', s => { s.ingress().Containers[s.http().Id].IPv4Address = '172.20.0.2/16'; }],
    ['IMAGE', s => { s.http().Image = 'latest'; }],
    ['CONTAINER', s => { delete s.http().State; }],
    ['DOCKER_READ', s => { s.raw.image.length = 0; }],
    ['DOCKER_READ', s => { s.raw.container.shift(); }]
  ];
  for (const [code, change] of cases) {
    const s = setup(); change(s);
    await assert.rejects(s.observe(), coded(code));
    await rejected(s, 'OBSERVATION_UNAVAILABLE');
  }
});

test('abort and an exhausted budget stop further engine reads', async () => {
  const s = setup();
  await assert.rejects(s.observe(AbortSignal.abort()), coded('DOCKER_READ'));
  assert.equal(s.calls.length, 0);
  const controller = new AbortController();
  const inner = s.options.command;
  s.options.command = (...args) => { if (args[0][2] === 'volume') controller.abort(); return inner(...args); };
  await assert.rejects(s.observe(controller.signal), coded('DOCKER_READ'));
  assert.equal(s.calls.filter(({ args }) => args[2] === 'volume').length, 1);
  const slow = setup(); slow.options.timeoutMs = 20;
  const read = slow.options.command;
  slow.options.command = (...args) => { const until = performance.now() + 30; while (performance.now() < until); return read(...args); };
  await assert.rejects(slow.observe(), coded('DOCKER_READ'));
  assert.equal(slow.calls.length, 1);
});

test('a candidate without routes still proves engine identity', async () => {
  const s = setup(); s.query.plans = [];
  const sample = await s.observe();
  assert.deepEqual(sample.deployments, []);
  assert.equal(sample.scope.engineRef, s.scope.engineRef);
  assert.equal(s.calls.length, 4);
});

test('unsafe worker configuration is rejected at setup', () => {
  const s = setup();
  for (const change of [{ source: { ...s.options.source, extra: 'x' } }, { source: undefined }, { command: undefined },
    { readInventory: undefined }, { timeoutMs: 0 }, { timeoutMs: 30_001 }]) {
    assert.throws(() => createComposeObserver({ ...s.options, ...change }), coded('WORKER_CONFIGURATION'));
  }
  for (const change of [{ context: 'default' }, { endpoint: 'unix:///var/run/docker.sock' }, { disposable: false }]) {
    assert.throws(() => createComposeObserver({ ...s.options, authorization: { ...s.auth, ...change } }), coded('CONTEXT_REQUIRED'));
  }
});

test('the command boundary bounds time, strips ambient configuration and redacts failures', () => {
  for (const executable of ['docker', './docker', undefined]) assert.throws(() => createDockerCommand({ executable }), coded('DOCKER_READ'));
  // Node stands in for the Docker client; no Docker command runs.
  const run = createDockerCommand({ executable: process.execPath });
  const names = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'COMPOSE_FILE', 'HTTPS_PROXY'];
  const saved = names.map(name => process.env[name]);
  try {
    for (const name of names) process.env[name] = 'ambient-canary';
    assert.doesNotMatch(run(['-e', 'console.log(JSON.stringify(process.env))'], 10_000), /ambient-canary/);
  } finally {
    names.forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; });
  }
  assert.throws(() => run(['-e', 'console.error("stderr-canary"); process.exit(3)'], 10_000), coded('DOCKER_READ'));
  assert.throws(() => run(['-e', 'setInterval(() => {}, 1000)'], 200), coded('DOCKER_READ'));
  for (const timeout of [0, -1, NaN]) assert.throws(() => run(['-e', ''], timeout), coded('DOCKER_READ'));
});

test('only the command module can start a process and no adapter depends on the worker', async () => {
  const root = new URL('../', import.meta.url);
  for (const dir of ['lib/', 'adapters/caddy/', 'worker/']) {
    for (const file of (await readdir(new URL(dir, root))).filter(f => f.endsWith('.mjs'))) {
      const text = await readFile(new URL(dir + file, root), 'utf8');
      assert.equal(/node:child_process/.test(text), file === 'docker-command.mjs', file);
      assert.doesNotMatch(text, /node:(?:net|http|https|dgram|tls)'/, file);
      if (dir !== 'worker/') assert.doesNotMatch(text, /from '[^']*worker\//, file);
    }
  }
});
