import { spawnSync } from 'node:child_process';
import { isAbsolute } from 'node:path';

const maxCommandMs = 10_000;
const unavailable = () => { throw Object.assign(new Error('Docker command unavailable.'), { code: 'DOCKER_READ' }); };

/**
 * The only process boundary of the edge worker. The executable is an absolute path
 * pinned by the operator. Ambient Docker, Compose and proxy settings cannot redirect it.
 * Output from a failed command, including stderr, is never returned or reported.
 * @param {{executable: string}} options
 * @returns {(args: string[], timeoutMs: number) => string}
 */
export function createDockerCommand({ executable }) {
  if (typeof executable !== 'string' || !isAbsolute(executable)) unavailable();
  return (args, timeoutMs) => {
    const timeout = Math.min(maxCommandMs, Math.floor(timeoutMs));
    // spawnSync treats zero as "no timeout".
    if (!(timeout >= 1)) unavailable();
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => !/^(?:DOCKER_|COMPOSE_)|^(?:https?|all|no)_proxy$/i.test(name)));
    const result = spawnSync(executable, args, { shell: false, encoding: 'utf8', timeout, killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    if (result.error || result.status !== 0) unavailable();
    return result.stdout;
  };
}
