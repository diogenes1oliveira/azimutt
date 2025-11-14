import * as net from 'node:net';
import http from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { waitForHttp, waitForPort } from './waitForIt';

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const tempServer = net.createServer();
    tempServer.once('error', reject);
    tempServer.listen(0, '127.0.0.1', () => {
      const address = tempServer.address();
      if (!address || typeof address === 'string') {
        tempServer.close(() => reject(new Error('Unable to allocate free port')));
        return;
      }
      const port = address.port;
      tempServer.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe('waitForIt', () => {
  let unreachablePort: number;
  let tcpServerPort: number;
  let tcpServer: net.Server;
  let httpServerPort: number;
  let httpServer: http.Server;

  beforeAll(async () => {
    unreachablePort = await getFreePort();

    tcpServer = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve, reject) => {
      tcpServer.once('error', reject);
      tcpServer.listen(0, '127.0.0.1', () => {
        const address = tcpServer.address();
        if (!address || typeof address === 'string') {
          reject(new Error('Unable to determine server port'));
          return;
        }
        tcpServerPort = address.port;
        resolve();
      });
    });

    httpServer = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.statusCode = 200;
        res.end('OK');
      } else {
        res.statusCode = 404;
        res.end('missing');
      }
    });
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(0, '127.0.0.1', () => {
        const address = httpServer.address();
        if (!address || typeof address === 'string') {
          reject(new Error('Unable to determine HTTP server port'));
          return;
        }
        httpServerPort = address.port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        tcpServer.close((err) => (err ? reject(err) : resolve()));
      }),
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      }),
    ]);
  });

  afterEach(() => {
    delete process.env.CONNECTION_RETRY_DELAY_MS;
    delete process.env.CONNECTION_TIMEOUT_MS;
    delete process.env.HTTP_RETRY_DELAY_MS;
  });

  test('waitForPort rejects when the endpoint is unreachable', async () => {
    process.env.CONNECTION_RETRY_DELAY_MS = '10';
    process.env.CONNECTION_TIMEOUT_MS = '50';

    await expect(waitForPort(`127.0.0.1:${unreachablePort}`, { timeoutMs: 200 })).rejects.toThrow(
      /Timed out/i,
    );
  });

  test('waitForPort resolves when the endpoint is reachable', async () => {
    process.env.CONNECTION_RETRY_DELAY_MS = '10';
    process.env.CONNECTION_TIMEOUT_MS = '50';

    await expect(
      waitForPort(`127.0.0.1:${tcpServerPort}`, { timeoutMs: 1_000 }),
    ).resolves.toBeUndefined();
  });

  test('waitForHttp resolves when the endpoint responds 200', async () => {
    process.env.HTTP_RETRY_DELAY_MS = '50';
    await expect(
      waitForHttp(`http://127.0.0.1:${httpServerPort}/health`, { timeoutMs: 2_000 }),
    ).resolves.toBeUndefined();
  });
});
