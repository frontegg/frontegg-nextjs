import type { NextApiRequest, NextApiResponse } from 'next';
import type { ServerOptions } from 'http-proxy';

export type IpResolverFunction = (req: NextApiRequest) => string | undefined;

export type CorsOptions = {
  allowedOrigins?: string[];
  allowedMethods?: string[];
  allowedHeaders?: string[];
  allowCredentials?: boolean;
};

export type FronteggMiddlewareOptions = {
  ipResolver?: IpResolverFunction;
  cors?: CorsOptions;
};

export type FronteggApiMiddlewareType = ((req: NextApiRequest, res: NextApiResponse) => Promise<void>) & {
  withOptions: (options: FronteggMiddlewareOptions) => (req: NextApiRequest, res: NextApiResponse) => Promise<void>;
};

export type FronteggProxyOptions = ServerOptions & {
  clientIp?: string;
};
