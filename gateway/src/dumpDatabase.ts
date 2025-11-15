#!/usr/bin/env node

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseDatabaseUrl } from '@azimutt/models';
import { isCliInvocation } from './utils/isCliInvocation';

declare const module: unknown;

type ParsedCli = {
  helpRequested: boolean;
  outputPath?: string;
};

const TABLES_WITHOUT_DATA = ['public.users', 'public.user_tokens'] as const;

const log = {
  info: (message: string) => console.log(`[INFO] ${message}`),
  error: (message: string) => console.error(`[ERROR] ${message}`),
  success: (message: string) => console.log(`[SUCCESS] ${message}`),
};

async function dumpDatabase(databaseUrl: string, outputPath: string): Promise<void> {
  const parsedUrl = parseDatabaseUrl(databaseUrl);
  if (parsedUrl.kind !== 'postgres') {
    throw new Error('Only Postgres DATABASE_URL values are supported for dumps.');
  }
  if (!parsedUrl.host || !parsedUrl.db) {
    throw new Error('DATABASE_URL must include host and database name.');
  }
  const pgDumpArgs = buildPgDumpArgs(parsedUrl);
  await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
  log.info(`Running pg_dump to ${outputPath} ...`);
  await runPgDump(pgDumpArgs, outputPath, parsedUrl.pass);
  log.success(`Database dump completed: ${outputPath}`);
}

function buildPgDumpArgs(parsedUrl: ReturnType<typeof parseDatabaseUrl>): string[] {
  const args = ['--format=plain', '--clean', '--if-exists', '--no-owner', '--no-privileges'];
  TABLES_WITHOUT_DATA.forEach((table) => {
    args.push(`--exclude-table-data=${table}`);
  });
  const host = parsedUrl.host ?? '127.0.0.1';
  const port = parsedUrl.port ? String(parsedUrl.port) : '5432';
  const user = parsedUrl.user ?? 'postgres';
  const dbName = parsedUrl.db ?? 'postgres';
  args.push('--host', host, '--port', port, '--username', user, '--dbname', dbName);
  return args;
}

async function runPgDump(args: string[], outputPath: string, password?: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const pgDumpBinary = process.env.PGDUMP_BIN_PATH ?? 'pg_dump';
    const child = spawn(pgDumpBinary, args, {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {
        ...process.env,
        ...(password ? { PGPASSWORD: password } : {}),
      },
    });
    const outputStream = fs.createWriteStream(outputPath);
    let streamClosed = false;

    outputStream.on('finish', () => {
      streamClosed = true;
    });

    outputStream.on('error', async (error) => {
      child.kill('SIGTERM');
      await fs.promises.rm(outputPath).catch(() => undefined);
      reject(new Error(`Failed to write dump file: ${error.message}`));
    });

    child.stdout?.pipe(outputStream);

    child.once('error', async (error) => {
      outputStream.destroy();
      await fs.promises.rm(outputPath).catch(() => undefined);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        reject(
          new Error(
            `Unable to execute pg_dump binary (${pgDumpBinary}). Install postgresql-client or set PGDUMP_BIN_PATH to a valid executable.`,
          ),
        );
      } else {
        reject(error);
      }
    });

    child.once('exit', (code) => {
      const finalize = async (): Promise<void> => {
        if (code === 0) {
          resolve();
        } else {
          await fs.promises.rm(outputPath).catch(() => undefined);
          reject(new Error(`pg_dump exited with code ${code ?? 'unknown'}`));
        }
      };

      const waitForStream = (): void => {
        if (streamClosed || outputStream.closed) {
          void finalize();
        } else {
          outputStream.once('finish', () => {
            void finalize();
          });
        }
      };

      waitForStream();
    });
  });
}

function parseCliArgs(argv: string[]): ParsedCli {
  const parsed: ParsedCli = { helpRequested: false, outputPath: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      parsed.helpRequested = true;
    } else if ((arg === '--output' || arg === '-o') && i + 1 < argv.length) {
      parsed.outputPath = argv[i + 1];
      i += 1;
    } else if (!parsed.outputPath) {
      parsed.outputPath = arg;
    }
  }
  return parsed;
}

function showHelp(): void {
  console.log(`
Usage: dumpDatabase.ts --output /path/to/backup.sql

Environment Variables:
  DATABASE_URL   (required) Connection string to the Postgres database
  PGDUMP_BIN_PATH (optional) Path to a pg_dump executable (defaults to pg_dump)

Options:
  -o, --output   Path to the .sql file to create
  -h, --help     Show this help message

Behavior:
  - Runs pg_dump excluding DATA for tables public.users and public.user_tokens (DDL is kept)
  - Writes a plain SQL file suitable for psql restores
`);
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.helpRequested) {
    showHelp();
    return;
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required.');
  }
  const outputPath =
    args.outputPath ??
    path.resolve(
      process.cwd(),
      `azimutt-dump-${new Date().toISOString().replace(/[:.]/g, '-')}.sql`,
    );
  await dumpDatabase(databaseUrl, outputPath);
}

if (isCliInvocation(module, 'dumpDatabase')) {
  main().catch((error) => {
    log.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
