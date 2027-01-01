import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { exportJWK, generateKeyPair, type JWK } from 'jose';

vi.mock('../../../src/config', () => ({
  default: {
    baseUrl: 'https://auth.example.com',
    appUrl: 'https://app.example.com',
    clientId: 'client-id',
    appId: undefined,
    rewriteCookieByAppId: false,
    shouldForwardIp: false,
    sharedSecret: undefined,
    authRoutes: {},
  },
}));

import api, { getMe, getEntitlements, getTenants, getMeAuthorization, getPublicSettings } from '../../../src/api';

const BASE = 'https://auth.example.com';
const fetchMock = vi.fn();

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const lastCall = () => fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as [string, RequestInit];

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('loadPublicKeys', () => {
  let validJwk: JWK;
  const createJwk = (kid: string): JWK => ({ ...validJwk, kid });

  beforeAll(async () => {
    const { publicKey } = await generateKeyPair('RS256');
    validJwk = { ...(await exportJWK(publicKey)), alg: 'RS256' };
  });

  it('fetches the jwks with a 5 minute cache lifetime and returns every key', async () => {
    const keys = [createJwk('first'), createJwk('second')];
    fetchMock.mockResolvedValue(jsonResponse({ keys }));

    const publicKeys = await api.loadPublicKeys();

    expect(fetchMock).toHaveBeenCalledWith(`${BASE}/.well-known/jwks.json`, {
      next: { revalidate: 300 },
      signal: expect.any(AbortSignal),
    });
    expect(publicKeys).toEqual(keys);
  });

  it('ignores keys that cannot verify RS256 signatures', async () => {
    const keys = [{ kty: 'AKP', alg: 'ML-DSA-65' }, { kty: 'RSA', use: 'enc' }, createJwk('signing')];
    fetchMock.mockResolvedValue(jsonResponse({ keys }));

    expect(await api.loadPublicKeys()).toEqual([createJwk('signing')]);
  });

  it('skips malformed keys and returns the valid ones', async () => {
    const malformedKeys = [
      { kty: 'RSA', alg: 'RS256' },
      { ...createJwk('invalid'), n: '%' },
    ];
    fetchMock.mockResolvedValue(jsonResponse({ keys: [...malformedKeys, createJwk('valid')] }));

    expect(await api.loadPublicKeys()).toEqual([createJwk('valid')]);
  });

  it('bypasses the cache when useCache is false', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ keys: [createJwk('first')] }));

    await api.loadPublicKeys({ useCache: false });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lastCall()[1]).toMatchObject({ cache: 'no-store' });
  });

  describe('when the cached response has a date', () => {
    const jwksResponse = (kid: string, ageSeconds: number) => {
      const date = new Date(Date.now() - ageSeconds * 1000).toUTCString();
      return new Response(JSON.stringify({ keys: [createJwk(kid)] }), { headers: { date } });
    };

    it('uses a cached key that is within the cache lifetime', async () => {
      fetchMock.mockResolvedValue(jwksResponse('cached', 290));

      expect(await api.loadPublicKeys()).toEqual([createJwk('cached')]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('loads a new key when the cached one has expired', async () => {
      fetchMock.mockResolvedValueOnce(jwksResponse('expired', 310)).mockResolvedValueOnce(jwksResponse('new', 0));

      expect(await api.loadPublicKeys()).toEqual([createJwk('new')]);
      expect(lastCall()[1]).toMatchObject({ cache: 'no-store' });
    });

    it.each([
      { name: 'the request fails', respond: () => Promise.reject(new Error('network down')) },
      { name: 'the response has no keys', respond: async () => jsonResponse({ keys: [] }) },
      { name: 'the new key is unusable', respond: async () => jsonResponse({ keys: [{ kty: 'RSA', alg: 'RS256' }] }) },
    ])('uses the expired key when $name', async ({ respond }) => {
      fetchMock.mockResolvedValueOnce(jwksResponse('expired', 310)).mockImplementationOnce(respond);

      expect(await api.loadPublicKeys()).toEqual([createJwk('expired')]);
    });
  });

  it('rejects when the jwks request fails at the network level', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));

    await expect(api.loadPublicKeys()).rejects.toThrow('network down');
  });

  it('rejects when the jwks request returns an error status', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 429 }));

    await expect(api.loadPublicKeys()).rejects.toThrow('status 429');
  });
});

describe('refreshTokenEmbedded', () => {
  it('posts an empty body to the embedded refresh endpoint with built headers', async () => {
    const response = jsonResponse({ accessToken: 'a' });
    fetchMock.mockResolvedValue(response);

    const result = await api.refreshTokenEmbedded({ cookie: 'fe_refresh_x=1', authorization: 'Bearer t' });

    const [url, init] = lastCall();
    expect(url).toBe(`${BASE}/frontegg/identity/resources/auth/v1/user/token/refresh`);
    expect(init).toMatchObject({ method: 'POST', body: '{}', credentials: 'include' });
    expect(init.headers).toMatchObject({
      cookie: 'fe_refresh_x=1',
      authorization: 'Bearer t',
      'content-type': 'application/json',
      origin: BASE,
    });
    expect(result).toBe(response);
  });
});

describe('refreshTokenHostedLogin', () => {
  it('posts a refresh_token grant to the oauth token endpoint', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));

    await api.refreshTokenHostedLogin({ accept: '*/*' }, 'refresh-123', 'cid', 'csecret');

    const [url, init] = lastCall();
    expect(url).toBe(`${BASE}/frontegg/oauth/token`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-123',
      client_id: 'cid',
      client_secret: 'csecret',
    });
    expect(init.headers).toMatchObject({ accept: '*/*' });
  });

  it('omits client credentials from the body when not provided', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));

    await api.refreshTokenHostedLogin({}, 'refresh-123');

    expect(JSON.parse(lastCall()[1].body as string)).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-123',
    });
  });
});

describe('exchangeHostedLoginToken', () => {
  it('posts an authorization_code grant with an explicit redirect uri', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));

    await api.exchangeHostedLoginToken({}, 'code-1', 'cid', 'secret', 'https://app.example.com/cb');

    const [url, init] = lastCall();
    expect(url).toBe(`${BASE}/frontegg/oauth/token`);
    expect(JSON.parse(init.body as string)).toEqual({
      redirect_uri: 'https://app.example.com/cb',
      grant_type: 'authorization_code',
      code: 'code-1',
      client_id: 'cid',
      client_secret: 'secret',
    });
  });
});

describe.each([
  ['getMe', getMe, `${BASE}/frontegg/identity/resources/users/v2/me`],
  ['getEntitlements', getEntitlements, `${BASE}/entitlements/api/v2/user-entitlements`],
  ['getTenants', getTenants, `${BASE}/frontegg/identity/resources/users/v3/me/tenants`],
  ['getMeAuthorization', getMeAuthorization, `${BASE}/frontegg/identity/resources/users/v1/me/authorization`],
  ['getPublicSettings', getPublicSettings, `${BASE}/frontegg/tenants/resources/account-settings/v1/public`],
])('%s', (_name, fn, expectedUrl) => {
  it('sends a GET request with built headers to the expected endpoint', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));

    await (fn as (h: Record<string, string>) => Promise<unknown>)({ authorization: 'Bearer abc' });

    const [url, init] = lastCall();
    expect(url).toBe(expectedUrl);
    expect(init.method).toBe('GET');
    expect(init.credentials).toBe('include');
    expect(init.headers).toMatchObject({ authorization: 'Bearer abc', origin: BASE });
  });

  it('returns the parsed body when the response is ok', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: 'payload' }));

    const result = await (fn as (h: Record<string, string>) => Promise<unknown>)({});

    expect(result).toEqual({ id: 'payload' });
  });

  it('returns undefined when the response is not ok', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'nope' }, 401));

    const result = await (fn as (h: Record<string, string>) => Promise<unknown>)({});

    expect(result).toBeUndefined();
  });
});
