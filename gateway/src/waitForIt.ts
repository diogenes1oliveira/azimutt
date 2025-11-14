#!/usr/bin/env node

import waitOn from 'wait-on';
import { isCliInvocation } from './utils/isCliInvocation';

declare const module: unknown;

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_INTERVAL_MS = 500;
const DEFAULT_TCP_TIMEOUT_MS = 2_000;

const log = {
  info: (message: string): void => console.log(`[INFO] ${message}`),
  error: (message: string): void => console.error(`[ERROR] ${message}`),
  success: (message: string): void => console.log(`[SUCCESS] ${message}`),
};

type WaitOptions = {
  timeoutMs?: number;
};

type TargetAddress = {
  host: string;
  port: number;
  raw: string;
};

export async function waitForPort(target: string, options: WaitOptions = {}): Promise<void> {
  const address = parseTarget(target);
  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retryInterval = getEnvNumber('CONNECTION_RETRY_DELAY_MS', DEFAULT_RETRY_INTERVAL_MS);
  const tcpTimeout = getEnvNumber('CONNECTION_TIMEOUT_MS', DEFAULT_TCP_TIMEOUT_MS);

  log.info(
    `Waiting for TCP ${address.host}:${address.port} (${address.raw}) with timeout ${timeout}ms...`,
  );

  try {
    await waitOn({
      resources: [`tcp:${address.host}:${address.port}`],
      timeout,
      interval: retryInterval,
      tcpTimeout,
      log: false,
    });
    log.success(`TCP endpoint ${address.host}:${address.port} is reachable.`);
  } catch (error) {
    throw new Error(
      `Timed out after ${timeout}ms waiting for ${address.host}:${address.port}: ${formatError(
        error,
      )}`,
    );
  }
}

export async function waitForHttp(url: string, options: WaitOptions = {}): Promise<void> {
  const parsedUrl = parseHttpUrl(url);
  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retryInterval = getEnvNumber('HTTP_RETRY_DELAY_MS', DEFAULT_RETRY_INTERVAL_MS);
  const tcpTimeout = getEnvNumber('CONNECTION_TIMEOUT_MS', DEFAULT_TCP_TIMEOUT_MS);

  const port = parsedUrl.port || defaultPort(parsedUrl.protocol);
  await waitForPort(`${parsedUrl.hostname}:${port}`, { timeoutMs: timeout });

  const resource = buildHttpResource(parsedUrl);
  log.info(`Waiting for HTTP ${parsedUrl.href} with timeout ${timeout}ms...`);

  try {
    await waitOn({
      resources: [resource],
      timeout,
      interval: retryInterval,
      tcpTimeout,
      log: false,
    });
    log.success(`HTTP endpoint ${parsedUrl.href} responded successfully.`);
  } catch (error) {
    throw new Error(
      `Timed out after ${timeout}ms waiting for ${parsedUrl.href}: ${formatError(error)}`,
    );
  }
}

export async function waitForEndpoint(target: string, timeoutMs?: number): Promise<void> {
  await waitForPort(target, { timeoutMs });
}

function parseTarget(target: string): TargetAddress {
  const normalized = target.includes('://') ? target : `tcp://${target}`;
  let url: URL;
  try {
    url = new URL(normalized);
  } catch (error) {
    throw new Error(
      `Invalid address "${target}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const host = url.hostname;
  const port = url.port ? Number(url.port) : NaN;

  if (!host) {
    throw new Error(`Could not determine host from "${target}"`);
  }
  if (!url.port || Number.isNaN(port)) {
    throw new Error(`Could not determine port from "${target}"`);
  }

  return { host, port, raw: target };
}

function parseHttpUrl(rawUrl: string): URL {
  if (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://')) {
    throw new Error(`HTTP target must start with http:// or https://, received "${rawUrl}"`);
  }
  return new URL(rawUrl);
}

function buildHttpResource(url: URL): string {
  const protocol = url.protocol === 'https:' ? 'https-get' : 'http-get';
  const host = url.host; // includes port if provided
  const path = url.pathname || '/';
  const search = url.search || '';
  return `${protocol}://${host}${path}${search}`;
}

function defaultPort(protocol: string): number {
  return protocol === 'https:' ? 443 : 80;
}

function getEnvNumber(envName: string, fallback: number): number {
  const raw = process.env[envName];
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  if (Number.isNaN(parsed) || parsed <= 0) {
    throw new Error(`Environment variable ${envName} must be a positive number, got "${raw}"`);
  }
  return parsed;
}

function showHelp(): void {
  console.log(`
Usage: waitForIt <command> [options]

Commands:
  port <host:port> [--timeout <ms>]      Wait for a TCP endpoint
  http <url> [--timeout <ms>]            Wait for an HTTP endpoint to respond successfully

Options:
  -t, --timeout <ms>   Optional timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS})
  -h, --help           Show this help message

Environment variables:
  CONNECTION_RETRY_DELAY_MS   Delay between TCP attempts (default ${DEFAULT_RETRY_INTERVAL_MS}ms)
  CONNECTION_TIMEOUT_MS       Timeout for individual TCP attempts (default ${DEFAULT_TCP_TIMEOUT_MS}ms)
  HTTP_RETRY_DELAY_MS         Delay between HTTP requests (default ${DEFAULT_RETRY_INTERVAL_MS}ms)

Examples:
  tsx src/waitForIt.ts port localhost:5432 --timeout 60000
  tsx src/waitForIt.ts http http://localhost:4177/ping --timeout 45000
`);
}

type ParsedCli = {
  command?: 'port' | 'http';
  target?: string;
  timeout?: number;
  helpRequested?: boolean;
};

function parseCliArgs(argv: string[]): ParsedCli {
  if (argv.length === 0) {
    return { helpRequested: true };
  }

  const [command, ...rest] = argv;
  if (command === '--help' || command === '-h') {
    return { helpRequested: true };
  }

  if (command !== 'port' && command !== 'http') {
    return { helpRequested: true };
  }

  let timeout: number | undefined;
  const positional: string[] = [];

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--help' || arg === '-h') {
      return { helpRequested: true };
    }
    if (arg === '--timeout' || arg === '-t') {
      const value = rest[i + 1];
      if (!value) {
        throw new Error('Missing value for --timeout');
      }
      timeout = Number(value);
      i += 1;
      continue;
    }
    if (arg.startsWith('--timeout=')) {
      timeout = Number(arg.split('=', 2)[1]);
      continue;
    }
    positional.push(arg);
  }

  const target = positional[0];
  return { command, target, timeout };
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.helpRequested || !parsed.command) {
    showHelp();
    return;
  }
  if (!parsed.target) {
    showHelp();
    throw new Error('Missing required target argument');
  }
  if (parsed.timeout !== undefined && (Number.isNaN(parsed.timeout) || parsed.timeout < 0)) {
    throw new Error('Timeout must be a positive number of milliseconds');
  }

  if (parsed.command === 'port') {
    await waitForPort(parsed.target, { timeoutMs: parsed.timeout });
  } else {
    await waitForHttp(parsed.target, { timeoutMs: parsed.timeout });
  }
}

if (isCliInvocation(module, 'waitForIt')) {
  main().catch((error) => {
    log.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
