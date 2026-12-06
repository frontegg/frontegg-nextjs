import type { IncomingMessage } from 'http';
import { FronteggEdgeSession, FronteggNextJSSession } from '../types';
import CookieManager from '../utils/cookies';
import createSession from '../utils/createSession';
import encryptionEdge from '../utils/encryption-edge';
import api from '../api';
import { type NextRequest, NextResponse } from 'next/server';
import config from '../config';
import JwtManager from '../utils/jwt';
import {
  buildRequestHeaders,
  FRONTEGG_HEADERS_VERIFIER_HEADER,
  FRONTEGG_FORWARD_IP_HEADER,
  getClientIp,
  FRONTEGG_VENDOR_ID_HEADER,
} from '../api/utils';
import fronteggLogger from '../utils/fronteggLogger';
import { refreshAccessTokenIfNeededOnEdge } from './refreshAccessTokenIfNeededOnEdge';
import { redirectToLogin } from './redirectToLogin';
import { isRouterPrefetchRequest, shouldByPassMiddleware } from './shouldBypassMiddleware';
import { isHostedLoginCallbackPath } from '../utils/routing';

const logger = fronteggLogger.child({ tag: 'EdgeRuntime.getSessionOnEdge' });

export type HandleSessionOnEdge = {
  request: IncomingMessage | Request;
  pathname: string;
  headers: NextRequest['headers'];
  searchParams: URLSearchParams;
};

export const handleSessionOnEdge = async (params: HandleSessionOnEdge): Promise<NextResponse> => {
  const { request, pathname, searchParams, headers } = params;

  if (isHostedLoginCallback(pathname, searchParams)) {
    return handleHostedLoginCallback(request, pathname, searchParams);
  }

  if (isAppUrlLoginCallback(pathname, searchParams)) {
    const response = await handleAppUrlLoginCallback(request, searchParams);
    if (response) {
      return response;
    }
  }

  if (shouldByPassMiddleware(pathname, headers /*, options: optional bypass configuration */)) {
    return NextResponse.next();
  }

  if (isRouterPrefetchRequest(headers)) {
    return handlePrefetchOnEdge(request);
  }

  const edgeSession = await checkSessionOnEdge(request);
  if (!edgeSession?.session) {
    // A rejected refresh still returns headers that clear the stale session cookies; keep them on the redirect.
    const loginRedirect = redirectToLogin(pathname, searchParams);
    const clearCookies = edgeSession?.headers?.['set-cookie'];
    if (clearCookies) {
      loginRedirect.headers.set('set-cookie', clearCookies);
    }
    return loginRedirect;
  }
  if (edgeSession.headers) {
    return NextResponse.next({
      headers: edgeSession.headers,
      request: {
        headers: edgeSession.forwardedHeaders,
      },
    });
  }
  return NextResponse.next();
};

/**
 * A prefetch continues only with a valid session cookie. It never refreshes the token
 * or redirects; without a session it gets an empty response and the real navigation
 * runs the full session check.
 */
const handlePrefetchOnEdge = async (request: IncomingMessage | Request): Promise<NextResponse> => {
  const sessionCookies = CookieManager.getSessionCookieFromRequest(request);
  const session = await createSession(sessionCookies, encryptionEdge);
  if (session) {
    return NextResponse.next();
  }
  logger.debug('No valid session for prefetch request, skipping prefetch');
  return new NextResponse(null, { status: 204 });
};

const GET_SESSION_ON_EDGE_DEPRECATED_WARN = `Deprecation Notice: getSessionOnEdge has been deprecated. Please use handleSessionOnEdge instead. For example:

file: middleware.ts
\`\`\`ts
  import { NextRequest } from 'next/server';
  import { handleSessionOnEdge } from '@frontegg/nextjs/edge';
    
  export const middleware = async (request: NextRequest) => {
    const { pathname, searchParams } = request.nextUrl;
    const headers = request.headers;
    
    // Additional logic if needed
    
    return handleSessionOnEdge({ request, pathname, searchParams, headers });
  };
  
  
  export const config = {
    matcher: '/(.*)',
  };

\`\`\`

Alternatively, to manually verify the session, you can use checkSessionOnEdge. Note that this method does not redirect to the login page if the session is invalid.
`;

/**
 * getSessionOnEdge is deprecated, please use handleSessionOnEdge instead example:
 *
 * ```ts
 *   import { NextRequest } from 'next/server';
 *   import { handleSessionOnEdge } from '@frontegg/nextjs/edge';
 *
 *   export const middleware = async (request: NextRequest) => {
 *     const { pathname, searchParams } = request.nextUrl;
 *     const headers = request.headers;
 *
 *     // Additional logic if needed
 *
 *     return handleSessionOnEdge({ request, pathname, searchParams, headers });
 *   };
 *
 *   export const config = {
 *     matcher: '/(.*)',
 *   };
 * ```
 * @deprecated
 */

export const getSessionOnEdge = (
  req: IncomingMessage | Request,
  disableWarning = false
): Promise<FronteggNextJSSession | undefined> => {
  const logger = fronteggLogger.child({ tag: 'EdgeRuntime.getSessionOnEdge' });
  const cookies = CookieManager.getSessionCookieFromRequest(req);
  if (!disableWarning) {
    logger.info(GET_SESSION_ON_EDGE_DEPRECATED_WARN);
  }
  return createSession(cookies, encryptionEdge);
};

/**
 * Check session on edge and return session if exists this method does not redirect to login page
 * Example:
 *
 * ```ts
 *   import { NextRequest } from 'next/server';
 *   import { handleSessionOnEdge } from '@frontegg/nextjs/edge';
 *
 *   export const middleware = async (request: NextRequest) => {
 *     const { pathname, searchParams } = request.nextUrl;
 *     const headers = request.headers;
 *
 *     // Additional logic if needed
 *
 *     // check if it's a hosted login callback
 *     if (isHostedLoginCallback(pathname, searchParams)) {
 *       return handleHostedLoginCallback(request, pathname, searchParams);
 *     }
 *
 *     // check if we should bypass the middleware
 *     if (shouldByPassMiddleware(pathname)) {
 *       return NextResponse.next();
 *     }
 *
 *     // check session
 *     const edgeSession = await checkSessionOnEdge(request);
 *
 *     // a rejected refresh returns { session: undefined, headers } with cookie-clearing headers
 *     if (!edgeSession?.session) {
 *       const loginRedirect = redirectToLogin(pathname);
 *       const clearCookies = edgeSession?.headers?.['set-cookie'];
 *       if (clearCookies) {
 *         loginRedirect.headers.set('set-cookie', clearCookies);
 *       }
 *       return loginRedirect;
 *     }
 *
 *     // if headers are present forward them to the next response / request
 *     if (edgeSession.headers) {
 *        return NextResponse.next({
 *          headers: edgeSession.headers,
 *          request:{
 *            headers: edgeSession.forwardedHeaders
 *          }
 *        });
 *     }
 *     return NextResponse.next();
 *   };
 * ```
 *
 *
 * @param req
 */
export const checkSessionOnEdge = async (req: IncomingMessage | Request): Promise<FronteggEdgeSession | undefined> => {
  const sessionCookies = CookieManager.getSessionCookieFromRequest(req);
  let existingSession = await createSession(sessionCookies, encryptionEdge);
  if (existingSession) {
    logger.debug('session resolved from session cookie');
    return {
      session: existingSession,
    };
  }

  logger.debug('Failed to resolve session from cookie, going to refresh token');
  return refreshAccessTokenIfNeededOnEdge(req);
};

async function createSessionFromAccessTokenEdge(data: any): Promise<[string, any, string] | []> {
  const accessToken = data.accessToken ?? data.access_token;
  const refreshToken = data.refreshToken ?? data.refresh_token;
  const { payload: decodedJwt }: any = await JwtManager.verify(accessToken);
  decodedJwt.expiresIn = Math.floor((decodedJwt.exp * 1000 - Date.now()) / 1000);

  const tokens = { accessToken, refreshToken };
  const session = await encryptionEdge.sealTokens(tokens, decodedJwt.exp);
  return [session, decodedJwt, refreshToken];
}

export const handleHostedLoginCallback = async (
  req: IncomingMessage | Request,
  pathname: string,
  searchParams: URLSearchParams
): Promise<NextResponse> => {
  if (!isHostedLoginCallback(pathname, searchParams)) {
    return NextResponse.next();
  }

  logger.debug('Authorization code received on the hosted login callback route, going to exchange it');
  return exchangeCodeForSession(req, searchParams.get('code') ?? '');
};

/**
 * Handle an authorization code that landed on the application URL instead of the hosted
 * login callback route, see {@link isAppUrlLoginCallback}.
 *
 * The `code` query param on the application URL is not guaranteed to be a Frontegg
 * authorization code, so a failed exchange resolves to `undefined` and the request
 * continues through the regular session handling.
 */
const handleAppUrlLoginCallback = async (
  req: IncomingMessage | Request,
  searchParams: URLSearchParams
): Promise<NextResponse | undefined> => {
  try {
    logger.debug('Authorization code received on the application URL, going to exchange it');
    return await exchangeCodeForSession(req, searchParams.get('code') ?? '', config.appUrl);
  } catch (e) {
    logger.debug('Failed to exchange the authorization code received on the application URL', e);
    return undefined;
  }
};

const exchangeCodeForSession = async (
  req: IncomingMessage | Request,
  code: string,
  redirectUri?: string
): Promise<NextResponse> => {
  let headers: Record<string, string> = {};
  let clientIp: string | undefined = undefined;
  if (typeof req.headers?.get === 'function') {
    clientIp =
      getClientIp(req.headers.get('cf-connecting-ip') || req.headers.get('x-forwarded-for')) ||
      (req as any).socket?.remoteAddress;
  } else if (typeof req.headers === 'object') {
    let requestHeaders: any = { ...req.headers };
    clientIp =
      getClientIp(requestHeaders['cf-connecting-ip'] || requestHeaders['x-forwarded-for']) ||
      (req as any).socket?.remoteAddress;
  }

  if (clientIp && config.shouldForwardIp) {
    headers[FRONTEGG_FORWARD_IP_HEADER] = clientIp;
    headers[FRONTEGG_HEADERS_VERIFIER_HEADER] = config.sharedSecret ?? '';
    headers[FRONTEGG_VENDOR_ID_HEADER] = config.clientId;
  }

  const response = await api.exchangeHostedLoginToken(
    buildRequestHeaders(headers),
    code,
    config.clientId,
    config.clientSecret!,
    redirectUri
  );

  const data = await response.json();

  const [session, decodedJwt, refreshToken] = await createSessionFromAccessTokenEdge(data);

  if (!session) {
    return NextResponse.redirect(config.appUrl);
  }
  const isSecured = config.isSSL;
  const cookieValue = CookieManager.create({
    value: session,
    expires: new Date(decodedJwt.exp * 1000),
    secure: isSecured,
  });

  let cookieName = `fe_refresh_${config.clientId.replace('-', '')}`;
  if (config.rewriteCookieByAppId && config.appId) {
    cookieName = `fe_refresh_${config.appId.replace('-', '')}`;
  }
  const refreshCookie = CookieManager.create({
    cookieName,
    value: refreshToken ?? '',
    expires: new Date(decodedJwt.exp * 1000),
    secure: isSecured,
  });
  const sessionCookieHeaders: [string, string][] = cookieValue.map((cookie) => ['set-cookie', cookie]);
  const refreshCookieHeaders: [string, string][] = refreshCookie.map((cookie) => ['set-cookie', cookie]);

  return NextResponse.redirect(config.appUrl, {
    headers: [...sessionCookieHeaders, ...refreshCookieHeaders],
  });
};

export const isHostedLoginCallback = (pathname: string, searchParams: URLSearchParams): boolean => {
  if (config.secureJwtEnabled) {
    const hasCode = searchParams.get('code') != null;
    return hasCode && isHostedLoginCallbackPath(pathname, hasCode);
  }
  return false;
};

const withoutTrailingSlash = (path: string): string => (path.endsWith('/') ? path.slice(0, -1) : path);

/**
 * Whether the request is an authorization code landing on the application URL.
 *
 * Flows that are started outside the application, like impersonation, redirect to the
 * application URL configured in the Frontegg portal and not to the hosted login callback
 * route. The code is issued against that URL, so it has to be exchanged with the application
 * URL as the `redirect_uri`.
 */
export const isAppUrlLoginCallback = (pathname: string, searchParams: URLSearchParams): boolean => {
  if (!config.secureJwtEnabled || !config.hostedLoginCallbackOnAppUrl) {
    return false;
  }
  if (searchParams.get('code') == null) {
    return false;
  }
  return withoutTrailingSlash(pathname) === withoutTrailingSlash(new URL(config.appUrl).pathname);
};
