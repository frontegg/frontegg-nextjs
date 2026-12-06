import type { NextApiRequest } from 'next';
import config from '../config';
import { CorsOptions } from './types';

const STATE_CHANGING_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];
const TRUSTED_FETCH_SITES = ['same-origin', 'none'];
const ALLOWED_CONTENT_TYPES = ['application/json', 'multipart/form-data'];
const SAML_CALLBACK_PATH = '/auth/saml/callback';

export type ProxyRequestRejection = {
  status: 403 | 415;
  message: string;
};

const firstHeaderValue = (value: string | string[] | undefined): string | undefined => {
  const headerValue = Array.isArray(value) ? value[0] : value;
  return headerValue?.split(',')[0].trim() || undefined;
};

const getOriginHost = (origin: string): string | undefined => {
  try {
    return new URL(origin).host;
  } catch {
    return undefined;
  }
};

const isTrustedOrigin = (req: NextApiRequest, origin: string, corsOptions?: CorsOptions): boolean => {
  const allowedOrigins = (corsOptions?.allowedOrigins ?? []).filter((allowedOrigin) => allowedOrigin !== '*');
  if (allowedOrigins.includes(origin)) {
    return true;
  }

  const originHost = getOriginHost(origin);
  if (!originHost) {
    return false;
  }
  const trustedHosts = [
    getOriginHost(config.appUrl),
    firstHeaderValue(req.headers['x-forwarded-host']),
    firstHeaderValue(req.headers.host),
  ];
  return trustedHosts.includes(originHost);
};

const isCrossSiteRequest = (req: NextApiRequest, corsOptions?: CorsOptions): boolean => {
  const origin = firstHeaderValue(req.headers.origin);
  if (origin) {
    return !isTrustedOrigin(req, origin, corsOptions);
  }
  const fetchSite = firstHeaderValue(req.headers['sec-fetch-site']);
  return fetchSite != null && !TRUSTED_FETCH_SITES.includes(fetchSite);
};

const hasRequestBody = (req: NextApiRequest): boolean =>
  Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] != null;

const isAllowedContentType = (req: NextApiRequest): boolean => {
  const contentType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  return ALLOWED_CONTENT_TYPES.includes(contentType) || contentType.endsWith('+json');
};

/**
 * Rejects state-changing proxy requests that come from another site or carry a
 * body that is not JSON, before the session token is attached to them.
 * The SAML callback is a cross-site form post by design and is not checked.
 *
 * @param req - Next.js incoming request, with the url already rewritten to the Frontegg route
 * @param corsOptions - origins listed in `allowedOrigins` are trusted
 */
export const validateProxyRequest = (
  req: NextApiRequest,
  corsOptions?: CorsOptions
): ProxyRequestRejection | undefined => {
  const method = (req.method ?? 'GET').toUpperCase();
  if (!STATE_CHANGING_METHODS.includes(method)) {
    return undefined;
  }

  const path = (req.url ?? '/').split('?')[0];
  if (path === SAML_CALLBACK_PATH) {
    return undefined;
  }

  if (isCrossSiteRequest(req, corsOptions)) {
    return { status: 403, message: 'Cross-site request rejected' };
  }

  if (hasRequestBody(req) && !isAllowedContentType(req)) {
    return { status: 415, message: 'Unsupported content type' };
  }

  return undefined;
};
