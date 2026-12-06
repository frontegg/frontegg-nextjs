import type { NextRequest } from 'next/server';

import { defaultFronteggRoutes } from '../utils/routing';

const staticFilesRegex = /^\/_next\/static\//;
const imageOptimizationRegex = /^\/_next\/image(\/|$)/;
const headerRequestsRegex = /^\/favicon\.ico$/;
const willKnownRequestsRegex = /^\/\.well-known\//;
const fronteggMiddlewareRegex = /^\/api\/frontegg(\/|$)/;

const isPathOrSubPath = (pathname: string, route: string): boolean =>
  pathname === route || pathname.startsWith(`${route}/`);

interface ByPassOptions {
  bypassStaticFiles?: boolean; // default: true
  bypassImageOptimization?: boolean; // default: true
  bypassHeaderRequests?: boolean; // default: true
}

/**
 * Use `shouldByPassMiddleware` in the middleware.ts file
 * to protect all application's routes.
 * You can override whitelist by passing options parameter
 * NOTE: this will slow down your application due to session check on each
 * static files and image request
 *
 * The default whitelist:
 * - _next/static (static files)
 * - _next/image (image optimization files)
 * - favicon.ico (favicon file)
 * - api/frontegg (API frontegg middleware)
 * - account/[login|logout|saml/callback|...] (frontegg authentication routes)
 *
 * Prefetch requests are not bypassed, see {@link isRouterPrefetchRequest}.
 * The `headers` parameter is kept for backward compatibility.
 */
export const shouldByPassMiddleware = (
  pathname: string,
  _headers?: NextRequest['headers'],
  options?: ByPassOptions
): boolean => {
  const _options = {
    bypassStaticFiles: true,
    bypassImageOptimization: true,
    bypassHeaderRequests: true,
    bypassWillKnownRoutes: true,
    ...options,
    bypassFronteggMiddleware: true,
    bypassFronteggRoutes: true,
    bypassAuthSamlCallback: true,
  };

  const routePath = pathname.split(/[?#]/)[0];
  const isStaticFiles = staticFilesRegex.test(routePath);
  const isImageOptimization = imageOptimizationRegex.test(routePath);
  const isHeaderRequests = headerRequestsRegex.test(routePath);
  const isWillKnownRoutes = willKnownRequestsRegex.test(routePath);
  const isFronteggMiddleware = fronteggMiddlewareRegex.test(routePath);

  const { authenticatedUrl, ...authRoutes } = defaultFronteggRoutes;
  const isFronteggRoutes = Object.values(authRoutes).some((route) => isPathOrSubPath(routePath, route));

  if (isStaticFiles) return _options.bypassStaticFiles;
  if (isImageOptimization) return _options.bypassImageOptimization;
  if (isHeaderRequests) return _options.bypassHeaderRequests;
  if (isFronteggMiddleware) return _options.bypassFronteggMiddleware;
  if (isWillKnownRoutes) return _options.bypassWillKnownRoutes;
  if (isFronteggRoutes) return _options.bypassFronteggRoutes;

  return false;
};

/**
 * Whether the request is a Next.js router prefetch, like hovering a link.
 * A browser address bar prefetch of a document is treated as a regular navigation.
 */
export const isRouterPrefetchRequest = (headers: NextRequest['headers']): boolean => {
  const isPrefetchRequest = headers.has('next-router-prefetch') || headers.get('purpose') === 'prefetch';
  const isBrowserAddressBarPrefetch =
    headers.get('sec-fetch-mode') === 'navigate' && headers.get('sec-fetch-dest') === 'document';

  return isPrefetchRequest && !isBrowserAddressBarPrefetch;
};
