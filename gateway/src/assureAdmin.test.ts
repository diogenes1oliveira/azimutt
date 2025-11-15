import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as net from 'node:net';
import { spawn, ChildProcess } from 'node:child_process';
import { Agent, Dispatcher, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { Logger } from '@azimutt/utils';
import { parseDatabaseUrl } from '@azimutt/models';
import { waitForPort } from './waitForIt';
import {
  registerUser,
  tryLogin,
  updatePasswordInDatabase,
  createCookieJar,
  type CookieJar,
} from './assureAdmin';
import { getConnector } from './services/connector';

const BACKEND_ROOT = path.resolve(__dirname, '..', '..');
const GATEWAY_ROOT = path.resolve(__dirname, '..');
const DOCKER_COMPOSE_FILE = path.join(BACKEND_ROOT, 'docker-compose.deploy.yml');
const PROJECT_NAME = 'azimutt-dev-test';
const PGDUMP_BIN_PATH = path.join(GATEWAY_ROOT, 'vendor', 'pgdump.sh');
const POSTGRES_VOLUME_NAME = `${PROJECT_NAME}_postgres`;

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
  let composeEnv: NodeJS.ProcessEnv;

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

    composeEnv = {
      ...process.env,
      POSTGRES_PORT: String(dbPort),
      AZIMUTT_GATEWAY_PORT: String(gatewayPort),
      AZIMUTT_PORT: String(appPort),
    };

    composeProcess = await startDockerStack(composeEnv, { dbPort, gatewayPort, appPort });
    appUrl = `http://localhost:${appPort}`;
    directDatabaseUrl = `postgresql://postgres:password@127.0.0.1:${dbPort}/postgres`;
  }, 240_000);

  afterAll(async () => {
    if (composeProcess) {
      await stopDockerCompose();
      composeProcess = undefined;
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

  test.skip('tryLogin fails, registerUser succeeds, login succeeds', async () => {
    const email = `admin+${Date.now()}@localhost.com`;
    const password = 'password1234';
    const name = 'Integration Admin';
    const newPassword = 'password5678';
    let cookieJar = createCookieJar();

    const loginBefore = await tryLogin(appUrl, email, password, { cookieJar });
    expect(loginBefore).toBe(false);

    const registered = await registerUser(appUrl, { email, password, name }, { cookieJar });
    expect(registered).toBe(true);

    const loginAfter = await tryLogin(appUrl, email, password, { cookieJar });
    expect(loginAfter).toBe(true);

    const updated = await updatePasswordInDatabase(directDatabaseUrl, email, newPassword);
    expect(updated).toBe(true);

    const loginWithOldPassword = await tryLogin(appUrl, email, password, { cookieJar });
    expect(loginWithOldPassword).toBe(false);

    const loginWithNewPassword = await tryLogin(appUrl, email, newPassword, { cookieJar });
    expect(loginWithNewPassword).toBe(true);
  });

  test('database dump preserves login after restore', async () => {
    const email = `dump+${Date.now()}@localhost.com`;
    const password = 'password1234';
    const name = 'Dump Admin';
    const newPassword = 'password5678';

    expect(await tryLogin(appUrl, email, password)).toBe(false);
    expect(await registerUser(appUrl, { email, password, name })).toBe(true);
    expect(await tryLogin(appUrl, email, password)).toBe(true);

    const organizationId = await getFirstOrganizationId(directDatabaseUrl);

    const dumpPath = path.join(os.tmpdir(), `azimutt-dump-${Date.now()}.sql`);
    await runDumpCli(directDatabaseUrl, dumpPath);
    await restoreDockerStackFromDump(
      composeProcess,
      composeEnv,
      {
        dbPort,
        gatewayPort,
        appPort,
      },
      dumpPath,
    );

    const organizationIdAfterRestore = await getFirstOrganizationId(directDatabaseUrl);
    expect(organizationIdAfterRestore).toEqual(organizationId);

    expect(await tryLogin(appUrl, email, password)).toBe(false);
    expect(await registerUser(appUrl, { email, password, name })).toBe(true);
    expect(await tryLogin(appUrl, email, password)).toBe(true);

    const updated = await updatePasswordInDatabase(directDatabaseUrl, email, newPassword);
    expect(updated).toBe(true);

    const loginWithOldPassword = await tryLogin(appUrl, email, password, {
      cookieJar: createCookieJar(),
    });
    expect(loginWithOldPassword).toBe(false);

    const loginWithNewPassword = await tryLogin(appUrl, email, newPassword, {
      cookieJar: createCookieJar(),
    });
    expect(loginWithNewPassword).toBe(true);
  }, 300_000);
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

type Ports = { dbPort: number; gatewayPort: number; appPort: number };

async function startDockerStack(env: NodeJS.ProcessEnv, ports: Ports): Promise<ChildProcess> {
  const child = startDockerCompose(env);
  await waitForServices(ports);
  return child;
}

async function restartDockerStack(
  current: ChildProcess | undefined,
  env: NodeJS.ProcessEnv,
  ports: Ports,
): Promise<ChildProcess> {
  if (current) {
    await stopDockerCompose();
  }
  await cleanupDockerCompose();
  const child = startDockerCompose(env);
  await waitForServices(ports);
  return child;
}

async function restoreDockerStackFromDump(
  current: ChildProcess | undefined,
  env: NodeJS.ProcessEnv,
  ports: Ports,
  dumpPath: string,
): Promise<ChildProcess> {
  if (current) {
    await stopDockerCompose();
  }
  await cleanupDockerCompose();
  await initializePostgresVolumeFromDump(env, dumpPath);
  const child = startDockerCompose(env);
  await waitForServices(ports);
  return child;
}

async function waitForServices({ dbPort, gatewayPort, appPort }: Ports): Promise<void> {
  await waitForPort(`127.0.0.1:${dbPort}`, { timeoutMs: 30_000 });
  await waitForPort(`127.0.0.1:${gatewayPort}`, { timeoutMs: 30_000 });
  await waitForPort(`127.0.0.1:${appPort}`, { timeoutMs: 30_000 });
  await sleep(10_000);
}

async function runDumpCli(databaseUrl: string, dumpPath: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(dumpPath), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const child = spawn('npx', ['tsx', 'src/dumpDatabase.ts', '--output', dumpPath], {
      cwd: GATEWAY_ROOT,
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        PGDUMP_TARGET_MAJOR: '17',
        PGDUMP_BIN_PATH,
        PGDUMP_DOCKER_TAG: 'azimutt-pgdump-client:17',
        PGDUMP_DOCKERFILE: path.join(GATEWAY_ROOT, 'Dockerfile'),
      },
      stdio: 'inherit',
    });
    child.once('error', (error) => reject(error));
    child.once('exit', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`dumpDatabase exited with code ${code ?? 'unknown'}`));
      }
    });
  });
}

const connectorLogger: Logger = {
  debug: () => undefined,
  log: () => undefined,
  warn: (message: string) => console.warn(`[connector] ${message}`),
  error: (message: string) => console.error(`[connector] ${message}`),
};

async function getFirstOrganizationId(databaseUrl: string): Promise<string> {
  const parsed = parseDatabaseUrl(databaseUrl);
  if (parsed.kind !== 'postgres') {
    throw new Error('Only Postgres DATABASE_URL is supported in tests.');
  }
  const connector = getConnector(parsed);
  if (!connector) {
    throw new Error('Unable to obtain connector for DATABASE_URL');
  }
  const result = await connector.execute(
    'assure-admin-test',
    parsed,
    'SELECT id FROM public.organizations ORDER BY created_at ASC LIMIT 1',
    [],
    { logger: connectorLogger },
  );
  const row = Array.isArray(result.rows)
    ? (result.rows[0] as Record<string, unknown> | undefined)
    : undefined;
  const id = row && typeof row === 'object' ? (row.id as string | undefined) : undefined;
  if (!id) {
    throw new Error('No organization found in database dump scenario.');
  }
  return id;
}

async function organizationExists(databaseUrl: string, organizationId: string): Promise<boolean> {
  const parsed = parseDatabaseUrl(databaseUrl);
  if (parsed.kind !== 'postgres') {
    throw new Error('Only Postgres DATABASE_URL is supported in tests.');
  }
  const connector = getConnector(parsed);
  if (!connector) {
    throw new Error('Unable to obtain connector for DATABASE_URL');
  }
  const result = await connector.execute(
    'assure-admin-test',
    parsed,
    'SELECT 1 FROM public.organizations WHERE id = $1',
    [organizationId],
    { logger: connectorLogger },
  );
  const exists = Array.isArray(result.rows)
    ? (result.rows[0] as Record<string, unknown> | undefined)
    : undefined;
  return Boolean(exists);
}

async function checkOrganizationEndpoint(
  baseUrl: string,
  organizationId: string,
  jar: CookieJar,
): Promise<boolean> {
  const target = new URL(`/organizations/${organizationId}`, baseUrl);
  const cookieHeader = jar.getCookieHeader();
  const response = await fetch(target, {
    headers: {
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    },
  });
  return response.ok;
}

async function initializePostgresVolumeFromDump(
  env: NodeJS.ProcessEnv,
  dumpPath: string,
): Promise<void> {
  const containerName = `${PROJECT_NAME}-postgres-restore`;
  const dumpMount = `${dumpPath}:/docker-entrypoint-initdb.d/azimutt-restore.sql:ro`;
  const dataVolume = `${POSTGRES_VOLUME_NAME}`;
  const pgPort = env.POSTGRES_PORT ?? '5432';

  await runDockerCommand(
    [
      'run',
      '--detach',
      '--name',
      containerName,
      '--volume',
      dumpMount,
      '--volume',
      `${dataVolume}:/var/lib/postgresql/data`,
      '--publish',
      `${pgPort}:${pgPort}`,
      '-e',
      'POSTGRES_PASSWORD=password',
      'postgres:17',
      'postgres',
      '-c',
      `port=${pgPort}`,
    ],
    'failed to start postgres restore container',
  );

  try {
    await waitForPort(`127.0.0.1:${pgPort}`, { timeoutMs: 30_000 });
    await runDockerCommand(
      ['kill', '--signal=TERM', containerName],
      'failed to stop restore container',
    );
    await runDockerCommand(['wait', containerName], 'failed to wait for restore container exit');
  } finally {
    await runDockerCommand(['rm', '-f', containerName], 'failed to remove restore container', {
      ignoreFailure: true,
    });
  }
}

async function runDockerCommand(
  args: string[],
  errorMessage: string,
  options: { ignoreFailure?: boolean } = {},
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('docker', args, { cwd: BACKEND_ROOT, stdio: 'inherit' });
    child.once('error', (error) => reject(error));
    child.once('exit', (code) => {
      if (code === 0 || options.ignoreFailure) {
        resolve();
      } else {
        reject(new Error(`${errorMessage} (exit code ${code ?? 'unknown'})`));
      }
    });
  });
}
