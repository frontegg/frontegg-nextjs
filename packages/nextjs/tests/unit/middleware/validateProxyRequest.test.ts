// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/config', () => ({ default: { appUrl: 'https://app.example.com' } }));

import config from '../../../src/config';
import { validateProxyRequest } from '../../../src/middleware/validateProxyRequest';

const APP_PATH = '/frontegg/identity/resources/users/v1/me';
const JSON_BODY_HEADERS = { 'content-type': 'application/json', 'content-length': '2' };

const createReq = (method: string, headers: Record<string, string> = {}, url = APP_PATH) =>
  ({ method, url, headers: { host: 'app.example.com', ...headers } }) as any;

describe('validateProxyRequest', () => {
  beforeEach(() => {
    Object.assign(config, { appUrl: 'https://app.example.com' });
  });

  it.each(['GET', 'HEAD', 'OPTIONS'])('accepts a %s request from another site', (method) => {
    const req = createReq(method, { origin: 'https://evil.example.org', 'content-type': 'text/plain' });

    expect(validateProxyRequest(req)).toBeUndefined();
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'post'])('rejects a %s request from another origin', (method) => {
    const req = createReq(method, { origin: 'https://evil.example.org', ...JSON_BODY_HEADERS });

    expect(validateProxyRequest(req)).toEqual({ status: 403, message: 'Cross-site request rejected' });
  });

  it.each(['null', 'not a url'])('rejects an opaque or malformed origin %s', (origin) => {
    const req = createReq('POST', { origin, ...JSON_BODY_HEADERS });

    expect(validateProxyRequest(req)?.status).toBe(403);
  });

  it.each([
    ['the request host', 'https://app.example.com', {}],
    ['the forwarded host', 'https://tenant.example.com', { 'x-forwarded-host': 'tenant.example.com' }],
    ['the app url', 'https://app.example.com', { host: 'internal:3000' }],
  ])('accepts a json request from %s', (_name, origin, headers) => {
    const req = createReq('POST', { origin, ...JSON_BODY_HEADERS, ...headers });

    expect(validateProxyRequest(req)).toBeUndefined();
  });

  it.each([
    ['another scheme than the app url', 'http://app.example.com', {}],
    [
      'an http scheme for an https app url, even if the request was forwarded as http',
      'http://app.example.com',
      { 'x-forwarded-proto': 'http' },
    ],
    ['another port than the app url', 'https://app.example.com:8443', {}],
    [
      'another scheme than the app url on the forwarded host',
      'http://tenant.example.com',
      { 'x-forwarded-host': 'tenant.example.com' },
    ],
  ])('rejects an origin with %s', (_name, origin, headers) => {
    const req = createReq('POST', { origin, 'sec-fetch-site': 'cross-site', ...headers });

    expect(validateProxyRequest(req)).toEqual({ status: 403, message: 'Cross-site request rejected' });
  });

  it('accepts an http origin of the request host when the app url is http', () => {
    Object.assign(config, { appUrl: 'http://localhost:3000' });
    const req = createReq('POST', { origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000', ...JSON_BODY_HEADERS });

    expect(validateProxyRequest(req)).toBeUndefined();
  });

  it('accepts a cors allowed origin configured with a trailing slash', () => {
    const req = createReq('POST', { origin: 'https://other-app.example.com', ...JSON_BODY_HEADERS });

    expect(validateProxyRequest(req, { allowedOrigins: ['https://other-app.example.com/'] })).toBeUndefined();
  });

  it('does not trust a cors allowed origin with another scheme', () => {
    const req = createReq('POST', { origin: 'http://other-app.example.com', ...JSON_BODY_HEADERS });

    expect(validateProxyRequest(req, { allowedOrigins: ['https://other-app.example.com'] })?.status).toBe(403);
  });

  it('accepts an origin listed in the cors allowed origins', () => {
    const req = createReq('POST', { origin: 'https://other-app.example.com', ...JSON_BODY_HEADERS });

    expect(validateProxyRequest(req, { allowedOrigins: ['https://other-app.example.com'] })).toBeUndefined();
  });

  it('does not trust every origin for a cors wildcard', () => {
    const req = createReq('POST', { origin: 'https://evil.example.org', ...JSON_BODY_HEADERS });

    expect(validateProxyRequest(req, { allowedOrigins: ['*'] })?.status).toBe(403);
  });

  it.each(['cross-site', 'same-site'])('rejects a request without origin when sec-fetch-site is %s', (fetchSite) => {
    const req = createReq('POST', { 'sec-fetch-site': fetchSite, ...JSON_BODY_HEADERS });

    expect(validateProxyRequest(req)?.status).toBe(403);
  });

  it.each(['same-origin', 'none'])('accepts a request without origin when sec-fetch-site is %s', (fetchSite) => {
    const req = createReq('POST', { 'sec-fetch-site': fetchSite, ...JSON_BODY_HEADERS });

    expect(validateProxyRequest(req)).toBeUndefined();
  });

  it('accepts a request without browser origin headers, as sent by server side callers', () => {
    expect(validateProxyRequest(createReq('POST', JSON_BODY_HEADERS))).toBeUndefined();
  });

  it.each(['application/x-www-form-urlencoded', 'text/plain', 'text/plain;charset=UTF-8', ''])(
    'rejects a same origin body with content type "%s"',
    (contentType) => {
      const req = createReq('POST', {
        origin: 'https://app.example.com',
        'content-type': contentType,
        'content-length': '7',
      });

      expect(validateProxyRequest(req)).toEqual({ status: 415, message: 'Unsupported content type' });
    }
  );

  it('rejects a chunked body that is not json', () => {
    const req = createReq('PUT', { 'content-type': 'text/plain', 'transfer-encoding': 'chunked' });

    expect(validateProxyRequest(req)?.status).toBe(415);
  });

  it.each([
    'application/json',
    'application/json; charset=utf-8',
    'Application/JSON',
    'application/merge-patch+json',
    'multipart/form-data; boundary=----x',
  ])('accepts a same origin body with content type "%s"', (contentType) => {
    const req = createReq('PUT', {
      origin: 'https://app.example.com',
      'content-type': contentType,
      'content-length': '7',
    });

    expect(validateProxyRequest(req)).toBeUndefined();
  });

  it('accepts a same origin request without a body and without a content type', () => {
    const req = createReq('POST', { origin: 'https://app.example.com', 'content-length': '0' });

    expect(validateProxyRequest(req)).toBeUndefined();
  });

  it('accepts the saml callback form post from the identity provider', () => {
    const req = createReq(
      'POST',
      {
        origin: 'https://idp.example.org',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': '20',
      },
      '/auth/saml/callback'
    );

    expect(validateProxyRequest(req)).toBeUndefined();
  });

  it('does not extend the saml callback exemption to other routes', () => {
    const req = createReq(
      'POST',
      { origin: 'https://idp.example.org', 'content-type': 'application/x-www-form-urlencoded' },
      '/frontegg/auth/saml/callback'
    );

    expect(validateProxyRequest(req)?.status).toBe(403);
  });
});
