import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../src/config', () => ({ default: { appUrl: 'https://app.example.com', authRoutes: {} } }));

import { isRouterPrefetchRequest, shouldByPassMiddleware } from '../../../src/edge/shouldBypassMiddleware';
import { redirectToLogin } from '../../../src/edge/redirectToLogin';

const headers = (init: Record<string, string> = {}) => new Headers(init) as any;

describe('shouldByPassMiddleware', () => {
  it.each([
    ['/_next/static/chunks/main.js', 'static files'],
    ['/_next/image?url=/a.png', 'image optimization'],
    ['/favicon.ico', 'favicon'],
    ['/.well-known/openid-configuration', 'well known routes'],
    ['/api/frontegg/identity/resources/auth/v1/user', 'frontegg api middleware'],
    ['/account/login', 'frontegg login route'],
    ['/account/logout', 'frontegg logout route'],
    ['/account/saml/callback', 'frontegg saml callback'],
    ['/oauth/callback', 'hosted login callback'],
  ])('bypasses %s (%s) by default', (pathname) => {
    expect(shouldByPassMiddleware(pathname, headers())).toBe(true);
  });

  it('checks the session for application pages', () => {
    expect(shouldByPassMiddleware('/dashboard', headers())).toBe(false);
  });

  it('does not treat the authenticated root url as a frontegg route', () => {
    expect(shouldByPassMiddleware('/', headers())).toBe(false);
  });

  it('protects static files, images and favicon when their bypass is disabled', () => {
    const options = { bypassStaticFiles: false, bypassImageOptimization: false, bypassHeaderRequests: false };

    // & Assert
    expect(shouldByPassMiddleware('/_next/static/a.js', headers(), options)).toBe(false);
    expect(shouldByPassMiddleware('/_next/image', headers(), options)).toBe(false);
    expect(shouldByPassMiddleware('/favicon.ico', headers(), options)).toBe(false);
  });

  it('always bypasses frontegg routes even if options try to disable it', () => {
    const options = { bypassFronteggRoutes: false, bypassFronteggMiddleware: false } as any;

    expect(shouldByPassMiddleware('/account/login', headers(), options)).toBe(true);
    expect(shouldByPassMiddleware('/api/frontegg/x', headers(), options)).toBe(true);
  });

  it.each([
    [{ 'next-router-prefetch': '1' }, 'next router prefetch'],
    [{ purpose: 'prefetch' }, 'purpose prefetch'],
    [{ purpose: 'prefetch', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'empty' }, 'non document prefetch'],
  ])('never bypasses the session check for a %s request (%s)', (prefetchHeaders) => {
    expect(shouldByPassMiddleware('/dashboard', headers(prefetchHeaders))).toBe(false);
    expect(shouldByPassMiddleware('/api/private', headers(prefetchHeaders))).toBe(false);
  });

  it('keeps accepting calls without headers', () => {
    expect(shouldByPassMiddleware('/dashboard')).toBe(false);
    expect(shouldByPassMiddleware('/account/login')).toBe(true);
  });

  it.each([
    '/_next/staticfoo',
    '/_next/imagefoo',
    '/favicon.ico.html',
    '/faviconXico',
    '/.well-knownfoo/x',
    '/api/frontegg-private',
    '/api/fronteggfoo/x',
    '/account/login-history',
    '/account/logoutfoo',
    '/oauth/callbacks',
  ])('checks the session for %s that only shares a prefix with a bypassed route', (pathname) => {
    expect(shouldByPassMiddleware(pathname, headers())).toBe(false);
  });

  it.each(['/account/login/magic-link', '/account/login/', '/api/frontegg', '/_next/image'])(
    'bypasses %s that is a bypassed route or one of its sub paths',
    (pathname) => {
      expect(shouldByPassMiddleware(pathname, headers())).toBe(true);
    }
  );
});

describe('isRouterPrefetchRequest', () => {
  it.each([
    [{ 'next-router-prefetch': '1' }, true],
    [{ purpose: 'prefetch' }, true],
    [{ purpose: 'prefetch', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'empty' }, true],
    [{ purpose: 'prefetch', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }, false],
    [{}, false],
    [{ purpose: 'other' }, false],
  ])('detects a router prefetch for %o as %s', (requestHeaders, expected) => {
    expect(isRouterPrefetchRequest(headers(requestHeaders))).toBe(expected);
  });
});

describe('redirectToLogin', () => {
  it('redirects to the login route of the app url carrying the original path', () => {
    const response = redirectToLogin('/dashboard');

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      `https://app.example.com/account/login?redirectUrl=${encodeURIComponent('/dashboard')}`
    );
  });

  it('preserves search params and honors a custom base url', () => {
    const response = redirectToLogin('/a', new URLSearchParams('x=1&y=2'), 'https://other.example.com');

    expect(response.headers.get('location')).toBe(
      `https://other.example.com/account/login?redirectUrl=${encodeURIComponent('/a')}&x=1&y=2`
    );
  });
});
