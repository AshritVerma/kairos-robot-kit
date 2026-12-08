#!/usr/bin/env node
/**
 * The repository's docker-compose.yml. Without a Docker daemon nothing can be
 * built or started here, so the file is checked as Docker Compose reads it
 * (`docker compose config`, which needs no daemon) when the docker CLI is
 * installed, else as YAML through Python when PyYAML is there, else as text.
 * The healthcheck's command is then run for real against a stand-in /api/health.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { BRAIN_ROOT, check, finish, ports } from './platform-helpers.mjs';

const repo = path.resolve(BRAIN_ROOT, '..');
const composePath = path.join(repo, 'docker-compose.yml');
const text = readFileSync(composePath, 'utf8');

console.log('Docker Compose file');

/** The file as Compose (or YAML) reads it, or null with the reason. */
function load(extraEnv = {}) {
  const env = { ...process.env, KAIROS_BIND: '', KAIROS_PORT: '', ...extraEnv };
  for (const k of ['KAIROS_BIND', 'KAIROS_PORT']) if (!env[k]) delete env[k];
  const docker = spawnSync('docker', ['compose', '-f', composePath, 'config', '--format', 'json'], { cwd: repo, env, encoding: 'utf8', timeout: 30_000 });
  if (docker.status === 0) return { how: 'docker compose config', config: JSON.parse(docker.stdout) };
  const py = spawnSync('python3', ['-c', 'import json, sys, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))', composePath], { encoding: 'utf8' });
  if (py.status === 0) return { how: 'PyYAML (Compose not installed; variables not interpolated)', config: JSON.parse(py.stdout), raw: true };
  return { how: null, config: null };
}

const { how, config, raw } = load();
console.log(`  (read with ${how ?? 'neither docker compose nor PyYAML: text checks only'})`);
check('there is one service, the brain', /^services:\n {2}brain:/m.test(text));
check('it is built from brain/ and its Dockerfile', /build:\n\s+context: \.\/brain/.test(text) && readFileSync(path.join(BRAIN_ROOT, 'Dockerfile'), 'utf8').includes('WORKDIR /app'));
if (config) {
  const brain = config.services?.brain ?? {};
  const env = brain.environment ?? {};
  check('the data folder is a named volume at /data, and the brain writes there',
    env.DATA_DIR === '/data' && (brain.volumes ?? []).some((v) => (typeof v === 'string' ? v.startsWith('kairos-data:/data') : v.type === 'volume' && v.source === 'kairos-data' && v.target === '/data'))
    && Object.keys(config.volumes ?? {}).includes('kairos-data'), JSON.stringify(brain.volumes));
  check('inside, it listens on every interface at 8787', String(env.PORT) === '8787' && env.KAIROS_HOST === '0.0.0.0');
  const binds = (brain.volumes ?? []).filter((v) => typeof v === 'object' && v.type === 'bind');
  const bind = (target) => binds.find((v) => v.target === target);
  check('readings and transcripts are mounted read-only', bind('/app/Class Texts')?.read_only === true && bind('/app/Class Transcripts')?.read_only === true);
  check('the prebuilt index is mounted where the brain looks', String(bind('/app/server/seeds')?.source ?? '').replace(/\\/g, '/').endsWith('brain/server/seeds'));
  const envFile = JSON.stringify(brain.env_file ?? null);
  check('settings come from brain/.env, which may not exist yet', raw ? /brain\/\.env/.test(envFile) && /"required":false/.test(envFile) : true, envFile);
  const health = brain.healthcheck ?? {};
  check('a healthcheck asks /api/health', Array.isArray(health.test) && health.test.join(' ').includes('/api/health') && health.test[0] === 'CMD');
  check('it restarts unless stopped', brain.restart === 'unless-stopped');
  check('a model server on the host is reachable as host.docker.internal',
    JSON.stringify(brain.extra_hosts ?? []).includes('host.docker.internal') && JSON.stringify(brain.extra_hosts).includes('host-gateway'), JSON.stringify(brain.extra_hosts));
  if (!raw) {
    const port = brain.ports?.[0] ?? {};
    check('by default only this computer can reach it, on 8787', port.host_ip === '127.0.0.1' && String(port.published) === '8787' && port.target === 8787, JSON.stringify(port));
    const moved = load({ KAIROS_BIND: '0.0.0.0', KAIROS_PORT: '9900' }).config?.services?.brain?.ports?.[0] ?? {};
    check('KAIROS_BIND and KAIROS_PORT move it', moved.host_ip === '0.0.0.0' && String(moved.published) === '9900', JSON.stringify(moved));
  }

  // The healthcheck's own command, pointed at this test's port. The stand-in /api/health
  // runs in a child process, since spawnSync would block a server in this one.
  const { fake } = ports();
  const probe = (health.test?.[3] ?? '').replace('127.0.0.1:8787', `127.0.0.1:${fake}`);
  const probeWith = (code) => spawnSync(process.execPath, ['-e', `
    const http = require('node:http');
    const { spawn } = require('node:child_process');
    const server = http.createServer((q, r) => { r.writeHead(q.url === '/api/health' ? ${code} : 404); r.end('{}'); });
    server.listen(${fake}, '127.0.0.1', () => {
      const probe = spawn(process.execPath, ['-e', ${JSON.stringify(probe)}], { stdio: 'ignore' });
      const timer = setTimeout(() => probe.kill(), 10000);
      probe.on('exit', (status) => { clearTimeout(timer); server.close(); process.exit(status === null ? 99 : status); });
    });
  `], { timeout: 20_000 }).status;
  check('the healthcheck passes when /api/health answers', probeWith(200) === 0);
  check('and fails when it errs', probeWith(500) === 1);
  check('and when nothing listens', spawnSync(process.execPath, ['-e', probe], { timeout: 10_000 }).status === 1);
}

const ignore = readFileSync(path.join(BRAIN_ROOT, '.dockerignore'), 'utf8').split('\n');
check('keys and installed packages stay out of the image', ignore.includes('.env') && ignore.includes('node_modules') && ignore.includes('!.env.example'));

finish('compose');
