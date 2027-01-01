// @vitest-environment node
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { generateKeyPair, exportJWK, SignJWT, type JWK, type KeyLike } from 'jose';

const ALG = 'RS256';

const mockConfig = vi.hoisted(() => ({ jwtPublicKeyJson: undefined as string | undefined }));
const mockApi = vi.hoisted(() => ({ loadPublicKeys: vi.fn() }));
const mockLogger = vi.hoisted(() => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock('../../../../src/config', () => ({ default: mockConfig }));
vi.mock('../../../../src/api', () => ({ default: mockApi }));
vi.mock('../../../../src/utils/fronteggLogger', () => ({ default: { child: () => mockLogger } }));

type JwtModule = typeof import('../../../../src/utils/jwt');

let signingKey: KeyLike;
let publicJwk: JWK;
let otherSigningKey: KeyLike;
let otherPublicJwk: JWK;

async function createKeyPair(): Promise<{ privateKey: KeyLike; jwk: JWK }> {
  const { privateKey, publicKey } = await generateKeyPair(ALG, { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), alg: ALG };
  return { privateKey, jwk };
}

function signToken(
  key: KeyLike,
  claims: Record<string, unknown> = {},
  expiresIn: string | number = '1h',
  kid?: string
) {
  return new SignJWT({ email: 'user@example.com', ...claims })
    .setProtectedHeader({ alg: ALG, ...(kid && { kid }) })
    .setSubject('user-1')
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(key);
}

/** The module exports a singleton that caches the public keys, so load a fresh copy per test. */
async function loadJwtManager() {
  vi.resetModules();
  const mod: JwtModule = await import('../../../../src/utils/jwt');
  return mod.default;
}

beforeAll(async () => {
  const primary = await createKeyPair();
  signingKey = primary.privateKey;
  publicJwk = primary.jwk;
  const other = await createKeyPair();
  otherSigningKey = other.privateKey;
  otherPublicJwk = other.jwk;
});

function advanceTime(milliseconds: number) {
  vi.setSystemTime(Date.now() + milliseconds);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.spyOn(Math, 'random').mockReturnValue(1);
  mockConfig.jwtPublicKeyJson = undefined;
  mockApi.loadPublicKeys.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('JwtManager.verify with FRONTEGG_JWT_PUBLIC_KEY', () => {
  it('verifies a token signed by the configured public key and returns its payload', async () => {
    mockConfig.jwtPublicKeyJson = JSON.stringify(publicJwk);
    const JwtManager = await loadJwtManager();
    const token = await signToken(signingKey, { tenantId: 't-1' });

    const { payload, protectedHeader } = await JwtManager.verify(token);

    expect(payload).toMatchObject({ sub: 'user-1', email: 'user@example.com', tenantId: 't-1' });
    expect(protectedHeader.alg).toBe(ALG);
    expect(mockApi.loadPublicKeys).not.toHaveBeenCalled();
  });

  it('rejects a token signed by a different key', async () => {
    mockConfig.jwtPublicKeyJson = JSON.stringify(publicJwk);
    const JwtManager = await loadJwtManager();
    const token = await signToken(otherSigningKey);

    await expect(JwtManager.verify(token)).rejects.toThrow(/signature verification failed/);
  });

  it('rejects an expired token', async () => {
    mockConfig.jwtPublicKeyJson = JSON.stringify(publicJwk);
    const JwtManager = await loadJwtManager();
    const nowSec = Math.floor(Date.now() / 1000);
    const token = await signToken(signingKey, {}, nowSec - 60);

    await expect(JwtManager.verify(token)).rejects.toThrow(/"exp" claim timestamp check failed/);
  });

  it('rejects a malformed token', async () => {
    mockConfig.jwtPublicKeyJson = JSON.stringify(publicJwk);
    const JwtManager = await loadJwtManager();

    await expect(JwtManager.verify('not-a-jwt')).rejects.toThrow('Invalid Compact JWS');
  });

  it('caches the imported public key across verify calls', async () => {
    mockConfig.jwtPublicKeyJson = JSON.stringify(publicJwk);
    const JwtManager = await loadJwtManager();
    await JwtManager.verify(await signToken(signingKey));
    mockConfig.jwtPublicKeyJson = JSON.stringify(otherPublicJwk);

    const result = await JwtManager.verify(await signToken(signingKey));

    // the first key is still used even though config changed
    expect(result.payload.sub).toBe('user-1');
    await expect(JwtManager.verify(await signToken(otherSigningKey))).rejects.toThrow();
  });
});

describe('JwtManager.verify with JWKS fallback', () => {
  it('loads the public key from frontegg jwks when the env value is not valid JSON', async () => {
    mockConfig.jwtPublicKeyJson = '{not json';
    mockApi.loadPublicKeys.mockResolvedValue([publicJwk]);
    const JwtManager = await loadJwtManager();

    const { payload } = await JwtManager.verify(await signToken(signingKey));

    expect(payload.sub).toBe('user-1');
    expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(1);
  });

  it('fetches the jwks only once and reuses the cached key afterwards', async () => {
    mockConfig.jwtPublicKeyJson = '{not json';
    mockApi.loadPublicKeys.mockResolvedValue([publicJwk]);
    const JwtManager = await loadJwtManager();

    await JwtManager.verify(await signToken(signingKey));
    await JwtManager.verify(await signToken(signingKey));

    expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(1);
  });

  it('propagates jwks loading failures and retries after a delay', async () => {
    mockConfig.jwtPublicKeyJson = '{not json';
    mockApi.loadPublicKeys.mockRejectedValueOnce(new Error('jwks unavailable')).mockResolvedValueOnce([publicJwk]);
    const JwtManager = await loadJwtManager();
    const token = await signToken(signingKey);

    // + Assert
    await expect(JwtManager.verify(token)).rejects.toThrow('jwks unavailable');
    await expect(JwtManager.verify(token)).rejects.toThrow('Public keys are unavailable');
    expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(1);

    advanceTime(1_000);
    await expect(JwtManager.verify(token)).resolves.toMatchObject({ payload: { sub: 'user-1' } });
    expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(2);
  });

  it('works end-to-end with the real api.loadPublicKeys and a mocked fetch', async () => {
    mockConfig.jwtPublicKeyJson = '{not json';
    const actualApi = await vi.importActual<typeof import('../../../../src/api')>('../../../../src/api');
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ keys: [publicJwk] })));
    vi.stubGlobal('fetch', fetchMock);
    Object.assign(mockConfig, { baseUrl: 'https://auth.example.com' });
    mockApi.loadPublicKeys.mockImplementation(actualApi.default.loadPublicKeys);
    const JwtManager = await loadJwtManager();

    try {
      const { payload } = await JwtManager.verify(await signToken(signingKey));

      expect(payload.sub).toBe('user-1');
      expect(fetchMock).toHaveBeenCalledWith('https://auth.example.com/.well-known/jwks.json', {
        next: { revalidate: 300 },
        signal: expect.any(AbortSignal),
      });
    } finally {
      vi.unstubAllGlobals();
      delete (mockConfig as { baseUrl?: string }).baseUrl;
    }
  });

  /** With no FRONTEGG_JWT_PUBLIC_KEY the real config getter throws, which routes JwtManager to the JWKS fallback. */
  it('loads the public key from frontegg jwks when FRONTEGG_JWT_PUBLIC_KEY is unset', async () => {
    Object.defineProperty(mockConfig, 'jwtPublicKeyJson', {
      configurable: true,
      get: () => {
        throw new Error('FRONTEGG_JWT_PUBLIC_KEY environment variable not found');
      },
    });
    mockApi.loadPublicKeys.mockResolvedValue([publicJwk]);
    const JwtManager = await loadJwtManager();

    try {
      const { payload } = await JwtManager.verify(await signToken(signingKey));

      expect(payload.sub).toBe('user-1');
      expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(mockConfig, 'jwtPublicKeyJson', { configurable: true, writable: true, value: undefined });
    }
  });
});

describe('JwtManager.verify public key refresh', () => {
  async function loadManagerWithCachedKey() {
    mockConfig.jwtPublicKeyJson = '{not json';
    mockApi.loadPublicKeys.mockResolvedValue([publicJwk]);
    const JwtManager = await loadJwtManager();
    await JwtManager.verify(await signToken(signingKey));
    return JwtManager;
  }

  type JwtManager = Awaited<ReturnType<typeof loadJwtManager>>;

  const verifyConcurrently = (JwtManager: JwtManager, token: string, count: number) =>
    Promise.allSettled(Array.from({ length: count }, () => JwtManager.verify(token)));

  it('accepts a token signed with a new key and bypasses the fetch cache', async () => {
    const JwtManager = await loadManagerWithCachedKey();
    mockApi.loadPublicKeys.mockResolvedValue([otherPublicJwk]);

    const { payload } = await JwtManager.verify(await signToken(otherSigningKey));

    expect(payload.sub).toBe('user-1');
    expect(mockApi.loadPublicKeys.mock.calls).toEqual([[{ useCache: true }], [{ useCache: false }]]);
  });

  it.each([
    { name: 'the same key id', oldKid: 'vendor', newKid: 'vendor', tokenKid: 'vendor' },
    { name: 'different key ids', oldKid: 'old', newKid: 'vendor', tokenKid: 'vendor' },
    { name: 'key ids that do not match the token', oldKid: 'old', newKid: 'new', tokenKid: 'vendor' },
    { name: 'a token without a key id', oldKid: 'old', newKid: 'new', tokenKid: undefined },
  ])('accepts any published key with $name', async ({ oldKid, newKid, tokenKid }) => {
    mockConfig.jwtPublicKeyJson = '{not json';
    mockApi.loadPublicKeys.mockResolvedValue([
      { ...publicJwk, kid: oldKid },
      { ...otherPublicJwk, kid: newKid },
    ]);
    const JwtManager = await loadJwtManager();
    const token = await signToken(otherSigningKey, {}, '1h', tokenKid);

    await expect(JwtManager.verify(token)).resolves.toMatchObject({ payload: { sub: 'user-1' } });
    await expect(JwtManager.verify(new TextEncoder().encode(token))).resolves.toBeDefined();
    expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(1);
  });

  it('rejects a removed key once the keys expire', async () => {
    const JwtManager = await loadManagerWithCachedKey();
    const oldToken = await signToken(signingKey);
    mockApi.loadPublicKeys.mockResolvedValue([otherPublicJwk]);

    advanceTime(5 * 60_000 - 1);
    await JwtManager.verify(oldToken);
    expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(1);

    advanceTime(1);
    await expect(JwtManager.verify(oldToken)).rejects.toThrow('signature verification failed');
  });

  it('reloads expired keys once for concurrent requests and keeps them on failure', async () => {
    const JwtManager = await loadManagerWithCachedKey();
    const token = await signToken(signingKey);
    mockApi.loadPublicKeys.mockRejectedValue(new Error('status 500'));
    advanceTime(5 * 60_000);

    const results = await verifyConcurrently(JwtManager, token, 20);
    await JwtManager.verify(token);

    expect(results.every(({ status }) => status === 'fulfilled')).toBe(true);
    expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(2);
  });

  it('never reloads the configured key', async () => {
    mockConfig.jwtPublicKeyJson = JSON.stringify(publicJwk);
    const JwtManager = await loadJwtManager();
    const token = await signToken(signingKey, {}, '1h', 'another-key-id');
    await JwtManager.verify(token);

    advanceTime(10 * 60_000);
    await JwtManager.verify(token);
    expect(mockApi.loadPublicKeys).not.toHaveBeenCalled();
  });

  it('fetches once per cooldown for concurrent tokens with bad signatures', async () => {
    const JwtManager = await loadManagerWithCachedKey();
    const badToken = await signToken(otherSigningKey);

    const results = await verifyConcurrently(JwtManager, badToken, 100);
    await verifyConcurrently(JwtManager, badToken, 100);

    expect(results.every(({ status }) => status === 'rejected')).toBe(true);
    expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(2);

    advanceTime(30_000);
    await verifyConcurrently(JwtManager, badToken, 100);
    expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(3);
  });

  it('shares the first fetch between concurrent requests', async () => {
    mockConfig.jwtPublicKeyJson = '{not json';
    mockApi.loadPublicKeys.mockResolvedValue([publicJwk]);
    const JwtManager = await loadJwtManager();

    const results = await verifyConcurrently(JwtManager, await signToken(signingKey), 20);

    expect(results.every(({ status }) => status === 'fulfilled')).toBe(true);
    expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(1);
  });

  it('does not wait for a fetch started by another request on edge runtimes', async () => {
    vi.stubGlobal('EdgeRuntime', 'edge-runtime');
    mockConfig.jwtPublicKeyJson = '{not json';
    mockApi.loadPublicKeys.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue([publicJwk]);
    const JwtManager = await loadJwtManager();
    const token = await signToken(signingKey);

    try {
      void JwtManager.verify(token);
      await expect(JwtManager.verify(token)).resolves.toMatchObject({ payload: { sub: 'user-1' } });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ignores a slow edge fetch that ends after a newer key was stored', async () => {
    vi.stubGlobal('EdgeRuntime', 'edge-runtime');
    mockConfig.jwtPublicKeyJson = '{not json';
    let finishSlowFetch: (jwks: JWK[]) => void = () => undefined;
    mockApi.loadPublicKeys
      .mockReturnValueOnce(new Promise((resolve) => (finishSlowFetch = resolve)))
      .mockResolvedValue([otherPublicJwk]);
    const JwtManager = await loadJwtManager();
    const newToken = await signToken(otherSigningKey);

    try {
      const slowRequest = JwtManager.hasPublicKey();
      await JwtManager.verify(newToken);
      finishSlowFetch([publicJwk]);
      await slowRequest;

      await expect(JwtManager.verify(newToken)).resolves.toBeDefined();
      expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses the key stored by another edge request when its own refresh fails later', async () => {
    vi.stubGlobal('EdgeRuntime', 'edge-runtime');
    const JwtManager = await loadManagerWithCachedKey();
    let failSlowFetch: (error: Error) => void = () => undefined;
    mockApi.loadPublicKeys
      .mockReturnValueOnce(new Promise((_resolve, reject) => (failSlowFetch = reject)))
      .mockResolvedValue([otherPublicJwk]);
    const newToken = await signToken(otherSigningKey);

    try {
      const slowRequest = JwtManager.verify(newToken);
      await vi.waitFor(() => expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(2));
      await JwtManager.verify(newToken);
      failSlowFetch(new Error('timeout'));

      await expect(slowRequest).resolves.toMatchObject({ payload: { sub: 'user-1' } });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { name: 'started before', failsFirst: true },
    { name: 'started after', failsFirst: false },
  ])('has a public key when a failed first load $name a successful one on edge', async ({ failsFirst }) => {
    vi.stubGlobal('EdgeRuntime', 'edge-runtime');
    mockConfig.jwtPublicKeyJson = '{not json';
    let failLoad: (error: Error) => void = () => undefined;
    const failingLoad = new Promise((_resolve, reject) => (failLoad = reject));
    const loads = [failingLoad, Promise.resolve([publicJwk])];
    const [firstLoad, secondLoad] = failsFirst ? loads : loads.reverse();
    mockApi.loadPublicKeys.mockReturnValueOnce(firstLoad).mockReturnValueOnce(secondLoad);
    const JwtManager = await loadJwtManager();

    try {
      const requests = [JwtManager.hasPublicKey(), JwtManager.hasPublicKey()];
      await Promise.race(requests);
      failLoad(new Error('timeout'));

      expect(await Promise.all(requests)).toEqual([true, true]);
      expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('logs a failed load once while waiting for the next fetch', async () => {
    mockConfig.jwtPublicKeyJson = '{not json';
    mockApi.loadPublicKeys.mockRejectedValue(new Error('status 500'));
    const JwtManager = await loadJwtManager();

    await JwtManager.hasPublicKey();
    await JwtManager.hasPublicKey();
    await JwtManager.hasPublicKey();
    expect(mockLogger.error).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'expired', createToken: () => signToken(signingKey, {}, Math.floor(Date.now() / 1000) - 60) },
    { name: 'malformed', createToken: async () => 'not-a-token' },
  ])('does not refresh the key when the token is $name', async ({ createToken }) => {
    const JwtManager = await loadManagerWithCachedKey();

    await expect(JwtManager.verify(await createToken())).rejects.toThrow();
    expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(1);
  });

  it('keeps the last good key and backs off when the refresh fails', async () => {
    const JwtManager = await loadManagerWithCachedKey();
    mockApi.loadPublicKeys.mockRejectedValue(new Error('status 500'));
    const newToken = await signToken(otherSigningKey);

    await expect(JwtManager.verify(newToken)).rejects.toThrow('signature verification failed');
    await expect(JwtManager.verify(newToken)).rejects.toThrow('signature verification failed');
    await expect(JwtManager.verify(await signToken(signingKey))).resolves.toBeDefined();
    expect(mockApi.loadPublicKeys).toHaveBeenCalledTimes(2);

    mockApi.loadPublicKeys.mockResolvedValue([otherPublicJwk]);
    advanceTime(1_000);
    await expect(JwtManager.verify(newToken)).resolves.toBeDefined();
  });

  it('doubles the delay up to 30 seconds when the first fetch keeps failing', async () => {
    mockConfig.jwtPublicKeyJson = '{not json';
    mockApi.loadPublicKeys.mockRejectedValue(new Error('status 500'));
    const JwtManager = await loadJwtManager();
    const token = await signToken(signingKey);
    await expect(JwtManager.verify(token)).rejects.toThrow('status 500');

    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      advanceTime(delay - 1);
      await expect(JwtManager.verify(token)).rejects.toThrow('Public keys are unavailable');
      advanceTime(1);
      await expect(JwtManager.verify(token)).rejects.toThrow('status 500');
    }
  });

  it('reports whether a public key is available', async () => {
    mockConfig.jwtPublicKeyJson = '{not json';
    mockApi.loadPublicKeys.mockRejectedValueOnce(new Error('fetch failed'));
    mockApi.loadPublicKeys.mockResolvedValue([publicJwk]);
    const jwtManager = await loadJwtManager();

    expect(await jwtManager.hasPublicKey()).toBe(false);
    advanceTime(1000);
    expect(await jwtManager.hasPublicKey()).toBe(true);
  });

  it('never refreshes a key provided by FRONTEGG_JWT_PUBLIC_KEY', async () => {
    mockConfig.jwtPublicKeyJson = JSON.stringify(publicJwk);
    const JwtManager = await loadJwtManager();

    await expect(JwtManager.verify(await signToken(otherSigningKey))).rejects.toThrow('signature verification failed');
    expect(mockApi.loadPublicKeys).not.toHaveBeenCalled();
  });
});
