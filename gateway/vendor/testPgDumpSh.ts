import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { waitForPort } from '../src/waitForIt';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const GATEWAY_ROOT = path.resolve(__dirname, '..');
const DOCKER_COMPOSE_FILE = path.join(REPO_ROOT, 'docker-compose.deploy.yml');
const DOCKER_IMAGE_TAG = 'azimutt-pgdump-client:17';
const POSTGRES_USER = 'postgres';
const POSTGRES_DB = 'postgres';
const POSTGRES_PASSWORD = 'password';
const PROJECT_NAME = `azimutt-pgdump-${process.pid}-${Date.now()}`;
const DOCKER_NETWORK = `${PROJECT_NAME}_dev`;
const TEST_TABLE = 'vendor_dump_test';
const PG_ENV_VARS = ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD'];
const PGDUMP_ENV_VARS = [
  'PGDUMP_BINARIES_PATH',
  'PGDUMP_DOCKER_TAG',
  'PGDUMP_DOCKERFILE',
  'PGDUMP_DOCKER_NETWORK',
  'PGDUMP_SKIP_DOCKER',
  'PGDUMP_DRY_RUN',
  'PGDUMP_TARGET_MAJOR',
];

let composeEnv: NodeJS.ProcessEnv = { ...process.env };
let dbPort = 0;

describe('pgdump.sh dry run', () => {
  test('prints resolved pg_dump command without executing it', async () => {
    const binDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pgdump-bin-'));
    const fakeDump = path.join(binDir, 'pg_dump');
    await fs.promises.writeFile(
      fakeDump,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "pg_dump (PostgreSQL) 17.3"
  exit 0
fi
exec /bin/true
`,
    );
    await fs.promises.chmod(fakeDump, 0o755);

    const { stdout } = await runProcessCapture('./vendor/pgdump.sh', [], {
      cwd: GATEWAY_ROOT,
      env: buildCleanEnv({
        PGDUMP_TARGET_MAJOR: '17',
        PGDUMP_BINARIES_PATH: binDir,
        PGDUMP_SKIP_DOCKER: '1',
        PGDUMP_DRY_RUN: '1',
      }),
    });

    expect(stdout.trim()).toBe(fakeDump);
  });

  test('prints docker run command when PGDUMP_DOCKER_TAG is set', async () => {
    const { stdout } = await runProcessCapture('./vendor/pgdump.sh', [], {
      cwd: GATEWAY_ROOT,
      env: buildCleanEnv({
        PGDUMP_TARGET_MAJOR: '17',
        PGDUMP_DRY_RUN: '1',
        PGDUMP_DOCKER_TAG: DOCKER_IMAGE_TAG,
      }),
    });
    expect(stdout).toContain('docker run --rm');
    expect(stdout).toContain(DOCKER_IMAGE_TAG);
    expect(stdout).toContain('--entrypoint /pgdump.sh');
    expect(stdout).toMatch(/-v\s+[^ ]*\/pgdump\.sh:\/pgdump\.sh/);
  });
});

describe('vendor/pgdump.sh integration', () => {
  beforeAll(async () => {
    dbPort = await getFreePort();
    composeEnv = {
      ...process.env,
      POSTGRES_PORT: String(dbPort),
    };
    await cleanupDockerProject();
    await startPostgres();
    await seedDatabase();
  }, 240_000);

  afterAll(async () => {
    await cleanupDockerProject();
  }, 120_000);

  test('pgdump.sh can dump seeded table', async () => {
    const workDir = await fs.promises.mkdtemp(path.join(GATEWAY_ROOT, '.pgdump-run-'));
    const dumpPath = path.join(workDir, 'vendor-dump.sql');

    await runPgDump(dumpPath);
    const dumpContents = await fs.promises.readFile(dumpPath, 'utf8');
    expect(dumpContents).toMatch(new RegExp(`CREATE TABLE public.${TEST_TABLE}`, 'i'));
    expect(dumpContents).toMatch(/hello world/i);
    await fs.promises.rm(workDir, { recursive: true, force: true });
  }, 180_000);
});

async function startPostgres(): Promise<void> {
  await runDockerCompose(['up', '-d', 'postgres']);
  await waitForPort(`127.0.0.1:${dbPort}`, { timeoutMs: 60_000 });
  await sleep(5_000);
}

async function seedDatabase(): Promise<void> {
  const seedSql = `
DROP TABLE IF EXISTS public.${TEST_TABLE};
CREATE TABLE public.${TEST_TABLE} (
  id SERIAL PRIMARY KEY,
  label TEXT NOT NULL
);
INSERT INTO public.${TEST_TABLE} (label) VALUES ('hello world');
`.trim();
  await execPsql(seedSql);
}

async function runPgDump(dumpPath: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(dumpPath), { recursive: true });
  const { stdout } = await runProcessCapture('./vendor/pgdump.sh', [], {
    cwd: GATEWAY_ROOT,
    env: buildCleanEnv({
      PGHOST: 'postgres',
      PGPORT: String(dbPort),
      PGDATABASE: POSTGRES_DB,
      PGUSER: POSTGRES_USER,
      PGPASSWORD: POSTGRES_PASSWORD,
      PGDUMP_TARGET_MAJOR: '17',
      PGDUMP_DOCKER_TAG: DOCKER_IMAGE_TAG,
      PGDUMP_DOCKER_NETWORK: DOCKER_NETWORK,
      PGDUMP_DOCKERFILE: path.join(GATEWAY_ROOT, 'Dockerfile'),
    }),
  });
  await fs.promises.writeFile(dumpPath, stdout, 'utf8');
}

async function execPsql(sql: string): Promise<void> {
  await runDockerCompose([
    'exec',
    '-T',
    'postgres',
    'psql',
    '-h',
    '127.0.0.1',
    '-p',
    String(dbPort),
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    POSTGRES_USER,
    '-d',
    POSTGRES_DB,
    '-c',
    sql,
  ]);
}

async function cleanupDockerProject(): Promise<void> {
  const commands = [
    ['compose', '-f', DOCKER_COMPOSE_FILE, '-p', PROJECT_NAME, 'kill', '-s', '9'],
    [
      'compose',
      '-f',
      DOCKER_COMPOSE_FILE,
      '-p',
      PROJECT_NAME,
      'down',
      '--remove-orphans',
      '--volumes',
    ],
    ['compose', '-f', DOCKER_COMPOSE_FILE, '-p', PROJECT_NAME, 'rm', '-f'],
  ];
  for (const cmd of commands) {
    try {
      await runProcess('docker', cmd, { cwd: REPO_ROOT, env: composeEnv });
    } catch {
      // ignore cleanup failures
    }
  }
}

async function runDockerCompose(args: string[]): Promise<void> {
  await runProcess('docker', ['compose', '-f', DOCKER_COMPOSE_FILE, '-p', PROJECT_NAME, ...args], {
    cwd: REPO_ROOT,
    env: composeEnv,
  });
}

type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv };

async function runProcess(command: string, args: string[], options: RunOptions): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: 'inherit',
    });

    const cleanup = (): void => {
      child.removeAllListeners('error');
      child.removeAllListeners('exit');
    };

    const finishSuccessfully = (): void => {
      cleanup();
      resolve();
    };

    const fail = (message?: string): void => {
      cleanup();
      reject(
        new Error(
          message ??
            `${command} ${args.join(' ')} exited with ${child.exitCode ?? `signal ${child.signalCode ?? 'unknown'}`}`,
        ),
      );
    };

    child.once('error', (error) => fail(error instanceof Error ? error.message : String(error)));
    child.once('exit', (code, signal) => {
      if (code === 0) {
        finishSuccessfully();
      } else {
        fail(`${command} ${args.join(' ')} exited with ${code ?? `signal ${signal ?? 'unknown'}`}`);
      }
    });
  });
}

async function runProcessCapture(
  command: string,
  args: string[],
  options: RunOptions,
): Promise<{ stdout: string; stderr: string }> {
  return await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['inherit', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(
          new Error(
            `${command} ${args.join(
              ' ',
            )} exited with ${code ?? `signal ${signal ?? 'unknown'}`}\n${stderr}`,
          ),
        );
      }
    });
  });
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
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

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function buildCleanEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [...PG_ENV_VARS, ...PGDUMP_ENV_VARS]) {
    delete env[key];
  }
  return { ...env, ...overrides };
}
