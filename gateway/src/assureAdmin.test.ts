import path from 'node:path';
import * as net from 'node:net';
import { spawn, ChildProcess } from 'node:child_process';
import { Agent, Dispatcher, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { waitForPort } from './waitForIt';
import { registerUser, tryLogin, updatePasswordInDatabase } from './assureAdmin';

const BACKEND_ROOT = path.resolve(__dirname, '..', '..');
const DOCKER_COMPOSE_FILE = path.join(BACKEND_ROOT, 'docker-compose.deploy.yml');
const PROJECT_NAME = 'azimutt-dev-test';

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Unable to determine free port')));
        return;
      }
      const port = address.port;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe('assureAdmin API helpers (integration)', () => {
  let composeProcess: ChildProcess | undefined;
  let dbPort: number;
  let gatewayPort: number;
  let appPort: number;
  let appUrl: string;
  let directDatabaseUrl: string;
  let previousRejectUnauthorized: string | undefined;
  let previousDispatcher: Dispatcher | undefined;

  beforeAll(async () => {
    await cleanupDockerCompose();
    previousRejectUnauthorized = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    previousDispatcher = getGlobalDispatcher();
    setGlobalDispatcher(
      new Agent({
        connect: { rejectUnauthorized: false },
      }),
    );

    dbPort = await getFreePort();
    gatewayPort = await getFreePort();
    appPort = await getFreePort();

    const env = {
      ...process.env,
      POSTGRES_PORT: String(dbPort),
      AZIMUTT_GATEWAY_PORT: String(gatewayPort),
      AZIMUTT_PORT: String(appPort),
    };

    composeProcess = startDockerCompose(env);
    appUrl = `http://localhost:${appPort}`;
    directDatabaseUrl = `postgresql://postgres:password@127.0.0.1:${dbPort}/postgres`;

    await waitForPort(`127.0.0.1:${dbPort}`, { timeoutMs: 30_000 });
    await waitForPort(`127.0.0.1:${gatewayPort}`, { timeoutMs: 30_000 });
    await waitForPort(`127.0.0.1:${appPort}`, { timeoutMs: 30_000 });
    await sleep(10_000);
  }, 240_000);

  afterAll(async () => {
    if (composeProcess) {
      await stopDockerCompose();
    }
    await cleanupDockerCompose();
    if (previousRejectUnauthorized !== undefined) {
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousRejectUnauthorized;
    } else {
      delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    }
    if (previousDispatcher) {
      setGlobalDispatcher(previousDispatcher);
    }
  });

  test('tryLogin fails, registerUser succeeds, login succeeds', async () => {
    const email = `admin+${Date.now()}@localhost.com`;
    const password = 'password1234';
    const name = 'Integration Admin';
    const newPassword = 'password5678';

    const loginBefore = await tryLogin(appUrl, email, password);
    expect(loginBefore).toBe(false);

    const registered = await registerUser(appUrl, { email, password, name });
    expect(registered).toBe(true);

    const loginAfter = await tryLogin(appUrl, email, password);
    expect(loginAfter).toBe(true);

    const updated = await updatePasswordInDatabase(directDatabaseUrl, email, newPassword);
    expect(updated).toBe(true);

    const loginWithOldPassword = await tryLogin(appUrl, email, password);
    expect(loginWithOldPassword).toBe(false);

    const loginWithNewPassword = await tryLogin(appUrl, email, newPassword);
    expect(loginWithNewPassword).toBe(true);
  });
});

function startDockerCompose(env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(
    'docker',
    ['compose', '-f', DOCKER_COMPOSE_FILE, '-p', PROJECT_NAME, 'up', '--build'],
    {
      cwd: BACKEND_ROOT,
      env,
      stdio: 'pipe',
    },
  );

  child.stdout?.on('data', (chunk) => {
    process.stdout.write(`[compose] ${chunk}`);
  });
  child.stderr?.on('data', (chunk) => {
    process.stderr.write(`[compose] ${chunk}`);
  });

  child.once('error', (error) => {
    process.stderr.write(
      `[compose] failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  });

  return child;
}

async function stopDockerCompose(): Promise<void> {
  await runShellScript(
    [
      `docker compose -f "${DOCKER_COMPOSE_FILE}" -p "${PROJECT_NAME}" kill -s 9 || true`,
      `docker compose -f "${DOCKER_COMPOSE_FILE}" -p "${PROJECT_NAME}" down --remove-orphans --volumes || true`,
      `docker compose -f "${DOCKER_COMPOSE_FILE}" -p "${PROJECT_NAME}" rm -f || true`,
    ].join(' && '),
  );
}

async function cleanupDockerCompose(): Promise<void> {
  await runShellScript(
    [
      `docker compose -f "${DOCKER_COMPOSE_FILE}" -p "${PROJECT_NAME}" kill -s 9 || true`,
      `docker compose -f "${DOCKER_COMPOSE_FILE}" -p "${PROJECT_NAME}" down --remove-orphans --volumes || true`,
      `docker compose -f "${DOCKER_COMPOSE_FILE}" -p "${PROJECT_NAME}" rm -f || true`,
    ].join(' && '),
  );
}

async function runShellScript(command: string): Promise<void> {
  await new Promise((resolve) => {
    const child = spawn('sh', ['-c', command], { cwd: BACKEND_ROOT, stdio: 'pipe' });
    child.once('exit', () => resolve(undefined));
    child.once('close', () => resolve(undefined));
    setTimeout(() => {
      child.kill('SIGKILL');
      resolve(undefined);
    }, 15000);
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
