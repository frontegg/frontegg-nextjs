// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createServer, IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';

vi.mock('../../../src/config', () => ({
  default: {
    appUrl: 'http://127.0.0.1',
    cookieName: 'fe_session',
    clientId: 'test-client-id',
    shouldForwardIp: true,
    sharedSecret: 'test-shared-secret',
    isVercel: false,
    clientIpHeader: 'x-forwarded-for',
  },
}));
vi.mock('../../../src/pages', () => ({ getSession: vi.fn() }));
vi.mock('../../../src/utils/cookies', () => ({
  default: { parseCookieHeader: () => ({}), modifySetCookie: () => [] },
}));

import { FronteggApiMiddleware } from '../../../src/middleware';

const runningServers: Server[] = [];

const listen = async (handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> => {
  const server = createServer(handler);
  runningServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
};

afterEach(async () => {
  vi.unstubAllEnvs();
  const closingServers = runningServers.splice(0).map(
    (server) =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );
  await Promise.all(closingServers);
});

describe('FronteggApiMiddleware client ip through the proxy', () => {
  it('forwards the trusted client ip from the incoming request, not the proxy socket address', async () => {
    let upstreamHeaders: IncomingHttpHeaders = {};
    const upstreamUrl = await listen((req, res) => {
      upstreamHeaders = req.headers;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    vi.stubEnv('FRONTEGG_BASE_URL', upstreamUrl);
    vi.stubEnv('FRONTEGG_SECURE_JWT_ENABLED', 'false');
    const appUrl = await listen((req, res) => {
      const nextApiResponse = Object.assign(res, {
        status: (statusCode: number) => {
          res.statusCode = statusCode;
          return res;
        },
      });
      void FronteggApiMiddleware(req as any, nextApiResponse as any);
    });

    const response = await fetch(`${appUrl}/api/frontegg/identity/resources/users/v1/me`, {
      headers: { 'x-forwarded-for': '203.0.113.9' },
    });

    expect(response.status).toBe(200);
    expect(upstreamHeaders['x-frontegg-forwarded-for']).toBe('203.0.113.9');
    expect(upstreamHeaders['x-frontegg-headers-verifier']).toBe('test-shared-secret');
  });
});
