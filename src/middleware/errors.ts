import { ProviderError } from '../types/provider';
import type { HandlerResult } from './http';

/** Typed error codes (CONTRACT.md section 7). */
export type ApiErrorCode =
  | 'UNAUTHENTICATED'
  | 'VALIDATION_FAILED'
  | 'MESSAGE_NOT_FOUND'
  | 'SEND_REJECTED'
  | 'GMAIL_REAUTH_REQUIRED'
  | 'GMAIL_RATE_LIMITED'
  | 'GMAIL_UPSTREAM_ERROR'
  | 'METHOD_NOT_ALLOWED'
  | 'INTERNAL_ERROR'
  | 'CONFIG_ERROR';

const STATUS: Record<ApiErrorCode, number> = {
  UNAUTHENTICATED: 401,
  VALIDATION_FAILED: 400,
  MESSAGE_NOT_FOUND: 404,
  SEND_REJECTED: 422,
  GMAIL_REAUTH_REQUIRED: 401,
  GMAIL_RATE_LIMITED: 429,
  GMAIL_UPSTREAM_ERROR: 502,
  METHOD_NOT_ALLOWED: 405,
  INTERNAL_ERROR: 500,
  CONFIG_ERROR: 500,
};

export type ErrorEnvelope = {
  error: { code: ApiErrorCode; message: string; retryAfterSeconds?: number };
};

/** Every non-success JSON response uses this shape. */
export function errorResult(
  code: ApiErrorCode,
  message: string,
  extra: { retryAfterSeconds?: number; headers?: Record<string, string> } = {},
): HandlerResult {
  const envelope: ErrorEnvelope = {
    error: {
      code,
      message,
      ...(extra.retryAfterSeconds !== undefined ? { retryAfterSeconds: extra.retryAfterSeconds } : {}),
    },
  };
  return {
    status: STATUS[code],
    headers: {
      'Cache-Control': 'no-store',
      ...(code === 'GMAIL_RATE_LIMITED' && extra.retryAfterSeconds !== undefined
        ? { 'Retry-After': String(extra.retryAfterSeconds) }
        : {}),
      ...(extra.headers ?? {}),
    },
    body: envelope,
  };
}

/**
 * Maps a provider failure to its contract error. `rejected` means SEND_REJECTED
 * and `not_found` means MESSAGE_NOT_FOUND; anything else is a server problem.
 */
export function providerErrorResult(err: unknown): HandlerResult {
  if (err instanceof ProviderError) {
    switch (err.kind) {
      case 'reauth_required':
        return errorResult('GMAIL_REAUTH_REQUIRED', 'Google access was revoked or expired. Log in again.');
      case 'rate_limited':
        return errorResult('GMAIL_RATE_LIMITED', 'Gmail rate limit reached. Try again later.', {
          retryAfterSeconds: err.retryAfterSeconds ?? 60,
        });
      case 'not_found':
        return errorResult('MESSAGE_NOT_FOUND', 'Message not found.');
      case 'rejected':
        return errorResult('SEND_REJECTED', 'Gmail rejected the message.');
      case 'upstream':
        return errorResult('GMAIL_UPSTREAM_ERROR', 'Gmail is unavailable. Try again later.');
      default:
        return errorResult('INTERNAL_ERROR', 'Unexpected error.');
    }
  }
  return errorResult('INTERNAL_ERROR', 'Unexpected error.');
}
