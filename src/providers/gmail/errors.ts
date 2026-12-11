import { ProviderError } from '../../types/provider';

type GoogleErrorShape = {
  code?: number | string;
  status?: number;
  message?: string;
  response?: {
    status?: number;
    headers?: Record<string, string | undefined>;
    data?: { error?: string | { message?: string } };
  };
};

function asShape(err: unknown): GoogleErrorShape {
  return typeof err === 'object' && err !== null ? (err as GoogleErrorShape) : {};
}

/** True when Google reports the refresh token as dead (revoked, expired, etc.). */
export function isInvalidGrant(err: unknown): boolean {
  const shape = asShape(err);
  const data = shape.response?.data;
  return (
    (typeof data?.error === 'string' && data.error === 'invalid_grant') ||
    (typeof shape.message === 'string' && shape.message.includes('invalid_grant'))
  );
}

/** Maps a googleapis/gaxios failure to a provider-neutral error. Never includes tokens. */
export function mapGoogleError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  if (isInvalidGrant(err)) {
    return new ProviderError('reauth_required', 'Google refresh token is no longer valid');
  }
  const shape = asShape(err);
  const status =
    shape.response?.status ?? shape.status ?? (typeof shape.code === 'number' ? shape.code : undefined);
  if (status === 401) return new ProviderError('reauth_required', 'Google rejected the credentials');
  if (status === 429) {
    const retry = Number(shape.response?.headers?.['retry-after']);
    return new ProviderError('rate_limited', 'Gmail rate limit reached', Number.isFinite(retry) ? retry : 60);
  }
  if (status === 404) return new ProviderError('not_found', 'Not found');
  if (status === 400) return new ProviderError('rejected', 'Gmail rejected the request');
  return new ProviderError('upstream', 'Gmail request failed');
}
