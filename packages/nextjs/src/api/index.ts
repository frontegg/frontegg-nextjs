import { base64url, importJWK, type JWK } from 'jose';
import config from '../config';
import { buildRequestHeaders, Get, parseHttpResponse, Post } from './utils';
import {
  fronteggTenantsV3Url,
  fronteggUsersUrl,
  ILoginResponse,
  GetCurrentUserTenantsResponse,
  IPublicSettingsResponse,
  IGetUserAuthorizationResponse,
  fronteggEntitlementsV2Url,
} from '@frontegg/rest-api';

import { UserEntitlementsResponseV2 } from '@frontegg/types';
import { CommonUrls } from '../utils/common/urls';
import fronteggLogger from '../utils/fronteggLogger';
import { buildHostedLoginRedirectUri } from '../utils/routing';

const logger = fronteggLogger.child({ tag: 'FronteggApi' });

const LOAD_PUBLIC_KEY_TIMEOUT_MS = 10 * 1000;
const MIN_MODULUS_BYTES = 256;
const PUBLIC_KEY_CACHE_LIFETIME_SECONDS = 5 * 60;

const isUsableKey = async (jwk: JWK): Promise<boolean> => {
  try {
    await importJWK(jwk, jwk.alg);
    if (base64url.decode(jwk.n ?? '').length < MIN_MODULUS_BYTES) {
      throw new Error('The key is shorter than 2048 bits');
    }
    return true;
  } catch (e) {
    logger.warn('Skipping a malformed public key', e);
    return false;
  }
};

/** Malformed keys are skipped, so that they do not block the valid ones. */
const selectUsableKeys = async (jwks: JWK[]): Promise<JWK[]> => {
  const signingKeys = jwks.filter(({ kty, use }) => kty === 'RSA' && use !== 'enc');
  const usable = await Promise.all(signingKeys.map(isUsableKey));

  return signingKeys.filter((_key, index) => usable[index]);
};

const fetchPublicKeys = async (cacheOptions: RequestInit) => {
  const response = await fetch(`${config.baseUrl}${CommonUrls.WellKnown.jwks}`, {
    ...cacheOptions,
    signal: AbortSignal.timeout(LOAD_PUBLIC_KEY_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Failed to load public keys, status ${response.status}`);
  }
  const data = await response.json();
  const publicKeys = await selectUsableKeys(data.keys);
  if (publicKeys.length === 0) {
    throw new Error('The response has no usable public keys');
  }
  return { publicKeys, servedAt: Date.parse(response.headers.get('date') ?? '') };
};

/**
 * Send HTTP GET to frontegg domain public route to download the JWT public keys
 */
const loadPublicKeys = async ({ useCache }: { useCache: boolean } = { useCache: true }): Promise<JWK[]> => {
  if (!useCache) {
    const { publicKeys } = await fetchPublicKeys({ cache: 'no-store' });
    return publicKeys;
  }

  const cached = await fetchPublicKeys({ next: { revalidate: PUBLIC_KEY_CACHE_LIFETIME_SECONDS } });
  // Next.js returns an expired cache entry once while it revalidates
  const isExpired = Date.now() - cached.servedAt > PUBLIC_KEY_CACHE_LIFETIME_SECONDS * 1000;
  if (!isExpired) {
    return cached.publicKeys;
  }

  try {
    return await loadPublicKeys({ useCache: false });
  } catch (e) {
    return cached.publicKeys;
  }
};

/**
 * Send HTTP post-request for Frontegg services to refresh token
 * by providing client's fe_ cookies
 */
const refreshTokenEmbedded = async (headers: Record<string, string>) => {
  return Post({
    url: `${config.baseUrl}${CommonUrls.refreshToken.embedded}`,
    body: '{}',
    credentials: 'include',
    headers: buildRequestHeaders(headers),
  });
};

/**
 * Send HTTP post request for Frontegg services to refresh `hosted login` token
 * by providing client's fe_ as body with grant_type.
 */
const refreshTokenHostedLogin = async (
  headers: Record<string, string>,
  refreshToken: string,
  clientId?: string,
  clientSecret?: string
) => {
  return Post({
    url: `${config.baseUrl}${CommonUrls.refreshToken.hosted}`,
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    }),
    headers: buildRequestHeaders(headers),
  });
};

/**
 * Send HTTP post request for Frontegg services to exchange `hosted login` callback code
 */
export const exchangeHostedLoginToken = async (
  headers: Record<string, string>,
  code: string,
  cliendId: string,
  clientSecret: string,
  redirectUri: string = buildHostedLoginRedirectUri()
) => {
  return Post({
    url: `${config.baseUrl}${CommonUrls.refreshToken.hosted}`,
    body: JSON.stringify({
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code,
      client_id: cliendId,
      client_secret: clientSecret,
      // code_verifier
    }),
    headers: buildRequestHeaders(headers),
  });
};

/**
 *
 * @param headers
 */
export const getMe = async (headers: Record<string, string>): Promise<ILoginResponse | undefined> => {
  const headersToSend = buildRequestHeaders(headers);
  const res = await Get({
    url: `${config.baseUrl}/frontegg${fronteggUsersUrl}`,
    headers: headersToSend,
  });
  return parseHttpResponse(res);
};

/**
 *
 * @param headers
 */
export const getEntitlements = async (
  headers: Record<string, string>
): Promise<UserEntitlementsResponseV2 | undefined> => {
  const headersToSend = buildRequestHeaders(headers);
  const res = await Get({
    url: `${config.baseUrl}${fronteggEntitlementsV2Url}`,
    headers: headersToSend,
  });
  return parseHttpResponse(res);
};

/**
 *
 * @param headers
 */
export const getTenants = async (
  headers: Record<string, string>
): Promise<GetCurrentUserTenantsResponse | undefined> => {
  const res = await Get({
    url: `${config.baseUrl}/frontegg${fronteggTenantsV3Url}`,
    headers: buildRequestHeaders(headers),
  });
  return parseHttpResponse(res);
};

/**
 *
 * @param headers
 */
export const getMeAuthorization = async (
  headers: Record<string, string>
): Promise<IGetUserAuthorizationResponse | undefined> => {
  const res = await Get({
    // TODO: replace this with rest/api route
    url: `${config.baseUrl}/frontegg/identity/resources/users/v1/me/authorization`,
    headers: buildRequestHeaders(headers),
  });
  return parseHttpResponse(res);
};

export const getPublicSettings = async (
  headers: Record<string, string>
): Promise<IPublicSettingsResponse | undefined> => {
  const res = await Get({
    // TODO: export the route url from rest-api and import from there
    url: `${config.baseUrl}/frontegg/tenants/resources/account-settings/v1/public`,
    headers: buildRequestHeaders(headers),
  });
  return parseHttpResponse(res);
};

export default {
  loadPublicKeys,
  refreshTokenEmbedded,
  refreshTokenHostedLogin,
  getMe,
  getTenants,
  getPublicSettings,
  getEntitlements,
  exchangeHostedLoginToken,
};
