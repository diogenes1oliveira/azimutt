import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { waitForPort } from './waitForIt';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const GATEWAY_ROOT = path.resolve(__dirname, '..');
const DOCKER_COMPOSE_FILE = path.join(REPO_ROOT, 'docker-compose.deploy.yml');
const DOCKER_IMAGE_TAG = 'azimutt-pgdump-client:17';
const POSTGRES_USER = 'postgres';
const POSTGRES_DB = 'postgres';
const POSTGRES_PASSWORD = 'password';
const TEST_TABLE = 'dump_database_test';

let composeEnv: NodeJS.ProcessEnv = { ...process.env };
let dbPort = 0;
describe('dumpDatabase CLI (integration)', () => {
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

  test('writes dump file including seeded table', async () => {
    const workDir = await fs.promises.mkdtemp(path.join(GATEWAY_ROOT, '.dump-database-'));
    const dumpPath = path.join(workDir, 'database.sql');
    const databaseUrl = `postgresql://postgres:${POSTGRES_PASSWORD}@127.0.0.1:${dbPort}/${POSTGRES_DB}`;

    await runDumpDatabase(dumpPath, {
      DATABASE_URL: databaseUrl,
      PGDUMP_BIN_PATH: path.join(GATEWAY_ROOT, 'vendor', 'pgdump.sh'),
      PGDUMP_TARGET_MAJOR: '17',
      PGDUMP_DOCKER_TAG: DOCKER_IMAGE_TAG,
      PGDUMP_DOCKERFILE: path.join(GATEWAY_ROOT, 'Dockerfile'),
    });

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

async function runDumpDatabase(outputPath: string, envOverrides: NodeJS.ProcessEnv): Promise<void> {
  await runProcess('npx', ['tsx', 'src/dumpDatabase.ts', '--output', outputPath], {
    cwd: GATEWAY_ROOT,
    env: {
      ...process.env,
      ...envOverrides,
    },
  });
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
    ['compose', '-f', DOCKER_COMPOSE_FILE, '-p', projectName(), 'kill', '-s', '9'],
    [
      'compose',
      '-f',
      DOCKER_COMPOSE_FILE,
      '-p',
      projectName(),
      'down',
      '--remove-orphans',
      '--volumes',
    ],
    ['compose', '-f', DOCKER_COMPOSE_FILE, '-p', projectName(), 'rm', '-f'],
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
  await runProcess('docker', ['compose', '-f', DOCKER_COMPOSE_FILE, '-p', projectName(), ...args], {
    cwd: REPO_ROOT,
    env: composeEnv,
  });
}

async function runProcess(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv },
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: 'inherit',
    });
    child.once('error', (error) => reject(error));
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `${command} ${args.join(' ')} exited with ${code ?? `signal ${signal ?? 'unknown'}`}`,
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

const projectName = (): string => `azimutt-pgdump-${process.pid}-${dbPort}`;
