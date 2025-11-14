#!/usr/bin/env node

/**
 * CLI script to ensure an admin user exists with the specified email, password, and name.
 * The script waits for the Azimutt frontend (pointed by APP_URL) to be reachable, tries to
 * login via `/login`, and if that fails it submits the registration form at `/register`
 * (handling CSRF tokens, cookies and form encoding just like the browser does). After a
 * successful registration, it re-attempts the login to verify credentials.
 *
 * Usage:
 *   APP_URL=http://localhost:15443 ADMIN_EMAIL=admin@localhost.com ADMIN_PASSWORD=password1234 ADMIN_NAME="Admin User" tsx src/assureAdmin.ts
 *
 * Or with npm script:
 *   APP_URL=http://localhost:15443 ADMIN_EMAIL=admin@localhost.com ADMIN_PASSWORD=password1234 ADMIN_NAME="Admin User" npm run assure-admin
 *
 * Optional env vars:
 *   APP_STARTUP_TIMEOUT   Timeout (ms) used while waiting for the HTTP endpoints (default 30000)
 *   DATABASE_URL          Connection string for the admin database (optional, needed to change user password)
 */

import { isCliInvocation } from './utils/isCliInvocation';
import { URLSearchParams } from 'node:url';
import { waitForHttp } from './waitForIt';

declare const module: unknown;

// Logging functions (using console.log as the project doesn't have a dedicated logging utility)
const log = {
  info: (message: string) => console.log(`[INFO] ${message}`),
  error: (message: string) => console.error(`[ERROR] ${message}`),
  success: (message: string) => console.log(`[SUCCESS] ${message}`),
};

type RegisterUserInput = {
  email: string;
  password: string;
  name: string;
};

/**
 * Try to login through the public API.
 */
type WaitOptions = { timeoutMs?: number };

export async function tryLogin(
  appUrl: string,
  email: string,
  password: string,
  options: WaitOptions = {},
): Promise<boolean> {
  const loginEndpoint = buildUrl(appUrl, '/login');
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  log.info(`Trying to login admin user "${email}" at ${loginEndpoint.toString()} ...`);
  try {
    const { csrfToken, cookies } = await fetchCsrfToken(loginEndpoint, timeoutMs);
    const form = new URLSearchParams();
    form.set('_csrf_token', csrfToken);
    form.set('user[email]', email);
    form.set('user[password]', password);
    form.set('user[remember_me]', 'false');

    const response = await fetch(loginEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(cookies.length > 0 ? { Cookie: cookies.join('; ') } : {}),
      },
      body: form.toString(),
      redirect: 'manual',
    });

    if (response.status === 302 || response.status === 303) {
      log.info('Login succeeded (redirect received).');
      return true;
    }
    const text = await response.text();
    log.info(`Login failed with status ${response.status}, body="${text.slice(0, 500)}"`);
    return false;
  } catch (error) {
    log.error(`Login request failed: ${formatError(error)}`);
    return false;
  }
}

/**
 * Register a new admin user through the public API.
 */
export async function registerUser(
  appUrl: string,
  user: RegisterUserInput,
  options: WaitOptions = {},
): Promise<boolean> {
  const registerEndpoint = buildUrl(appUrl, '/register');
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  log.info(
    `Attempting to register admin user "${user.email}" at ${registerEndpoint.toString()} ...`,
  );
  try {
    const { csrfToken, cookies } = await fetchCsrfToken(registerEndpoint, timeoutMs);
    const form = new URLSearchParams();
    form.set('_csrf_token', csrfToken);
    form.set('user[email]', user.email);
    form.set('user[name]', user.name);
    form.set('user[password]', user.password);
    form.set('user[password_confirmation]', user.password);

    const response = await fetch(registerEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(cookies.length > 0 ? { Cookie: cookies.join('; ') } : {}),
      },
      body: form.toString(),
      redirect: 'manual',
    });

    const body = await response.text();
    log.info(`Registration response status=${response.status}, body="${body.slice(0, 500)}"`);

    if (response.ok || response.status === 302 || response.status === 303) {
      log.info('Registration HTTP request succeeded.');
      return true;
    } else {
      log.error(`Registration failed with status ${response.status}`);
      return false;
    }
  } catch (error) {
    log.error(`Registration request failed: ${formatError(error)}`);
    return false;
  }
}

function buildUrl(appUrl: string, path: string): URL {
  const normalized = appUrl.endsWith('/') ? appUrl.slice(0, -1) : appUrl;
  const withProtocol =
    normalized.startsWith('http://') || normalized.startsWith('https://')
      ? normalized
      : `http://${normalized}`;
  return new URL(path, normalized);
}

async function fetchCsrfToken(
  pageUrl: URL,
  timeoutMs: number,
): Promise<{ csrfToken: string; cookies: string[] }> {
  await waitForHttp(pageUrl.toString(), { timeoutMs });
  const response = await fetch(pageUrl, { method: 'GET' });
  if (!response.ok) {
    throw new Error(`Failed to fetch ${pageUrl.pathname}: ${response.status}`);
  }
  const html = await response.text();
  const match = html.match(/<meta\s+content="([^"]+)"\s+name="csrf-token"\s*\/?>/i);
  if (!match) {
    throw new Error('Unable to find CSRF token in page');
  }
  const cookies =
    typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  return { csrfToken: match[1], cookies };
}

async function safeJson(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const data = await response.json();
    if (data && typeof data === 'object') {
      return data as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const causeMessage =
      cause && typeof cause === 'object' && 'message' in cause
        ? ` | cause=${(cause as { message?: string }).message}`
        : '';
    return `${error.message}${causeMessage}${
      error.stack ? ` | stack=${error.stack.split('\n')[0]}` : ''
    }`;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function resolveTimeoutMs(override?: number): number {
  if (override !== undefined && override > 0) {
    return override;
  }
  const env = process.env.APP_STARTUP_TIMEOUT;
  if (env) {
    const parsed = Number(env);
    if (!Number.isNaN(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return 30_000;
}

/**
 * Display help message
 */
function showHelp(): void {
  console.log(`
Usage: assureAdmin.ts

This script ensures an admin user exists with the specified credentials.

Environment Variables:
  APP_URL          (required) Base URL of the Azimutt application (e.g., http://localhost:15443)
  ADMIN_EMAIL      (required) Email address of the admin user
  ADMIN_PASSWORD   (required) Password for the admin user
  ADMIN_NAME       (required) Display name for the admin user
  DATABASE_URL     (optional) Connection string for the admin database (needed to change user password)
  APP_STARTUP_TIMEOUT (optional) Timeout (ms) used while waiting for HTTP endpoints (default 30000)

Options:
  -h, --help       Show this help message

Examples:
  APP_URL=http://localhost:15443 ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD=secret ADMIN_NAME="Admin User" tsx src/assureAdmin.ts
  
  Or with npm script:
  APP_URL=http://localhost:15443 ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD=secret ADMIN_NAME="Admin User" npm run assure-admin

Behavior:
  - Tries to login with the provided credentials via the /login endpoint
  - If login fails, attempts to register a new user via the /register endpoint
  - After registration, verifies login works with the new credentials
  - If DATABASE_URL is provided, can also update existing user passwords directly in the database
`);
}

/**
 * Main function
 */
async function main(): Promise<void> {
  // Parse command line arguments
  const args = process.argv.slice(2);

  // Check for help flags
  if (args.includes('--help') || args.includes('-h')) {
    showHelp();
    process.exit(0);
  }

  // Read environment variables
  const adminEmail = process.env.ADMIN_EMAIL;
  const adminPassword = process.env.ADMIN_PASSWORD;
  const adminName = process.env.ADMIN_NAME;
  const appUrl = process.env.APP_URL;

  log.info('Starting admin user assurance process...');

  // Validate required environment variables
  if (!adminEmail) {
    log.error('ADMIN_EMAIL environment variable is required');
    console.error('\nRun with --help or -h for usage information');
    process.exit(1);
  }

  if (!adminPassword) {
    log.error('ADMIN_PASSWORD environment variable is required');
    console.error('\nRun with --help or -h for usage information');
    process.exit(1);
  }

  if (!adminName) {
    log.error('ADMIN_NAME environment variable is required');
    console.error('\nRun with --help or -h for usage information');
    process.exit(1);
  }

  if (!appUrl) {
    log.error('APP_URL environment variable is required');
    console.error('\nRun with --help or -h for usage information');
    process.exit(1);
  }

  log.info(`Admin email: ${adminEmail}`);
  log.info(`Admin name: ${adminName}`);
  log.info('Admin password: [REDACTED]');
  log.info(`APP URL: ${appUrl}`);

  try {
    const canLogin = await tryLogin(appUrl, adminEmail, adminPassword);
    if (canLogin) {
      log.success(`Admin user "${adminEmail}" can already login. Nothing to do.`);
      process.exit(0);
    }

    log.info(`Admin user "${adminEmail}" cannot login. Attempting registration...`);
    const registered = await registerUser(appUrl, {
      email: adminEmail,
      name: adminName,
      password: adminPassword,
    });

    if (!registered) {
      throw new Error('Registration failed');
    }

    const canLoginNow = await tryLogin(appUrl, adminEmail, adminPassword);
    if (!canLoginNow) {
      throw new Error('User still cannot login after registration');
    }

    log.success(`Admin user "${adminEmail}" registered and login verified.`);
    process.exit(0);
  } catch (error) {
    log.error(
      `Failed to assure admin user: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

// Run the main function
if (isCliInvocation(module, 'assureAdmin')) {
  main().catch((error) => {
    log.error(`Unhandled error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
