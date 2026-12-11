import type { IncomingMessage, ServerResponse } from 'node:http';
import { errorResult } from './errors';
import {
  BodyParseError,
  sendResult,
  toHandlerRequest,
  type HandlerRequest,
  type HandlerResult,
} from './http';

export type RunOptions = {
  method: 'GET' | 'POST';
  /** Read and parse a JSON body before calling the handler. */
  withBody?: boolean;
};

/**
 * Adapts a framework-agnostic handler to a Node request/response pair. Wrong
 * method, unparseable body and any thrown error all use the error envelope.
 */
export async function runHandler(
  req: IncomingMessage,
  res: ServerResponse,
  options: RunOptions,
  handler: (request: HandlerRequest) => Promise<HandlerResult>,
): Promise<void> {
  if (req.method !== options.method) {
    sendResult(
      res,
      errorResult('METHOD_NOT_ALLOWED', `Use ${options.method} for this endpoint.`, {
        headers: { Allow: options.method },
      }),
    );
    return;
  }
  try {
    sendResult(res, await handler(await toHandlerRequest(req, options.withBody)));
  } catch (err) {
    if (err instanceof BodyParseError) {
      sendResult(res, errorResult('VALIDATION_FAILED', 'Request body must be valid JSON.'));
      return;
    }
    // Message only: never log request data, tokens or the webhook query string.
    console.error('unhandled error:', err instanceof Error ? err.message : 'unknown');
    sendResult(res, errorResult('INTERNAL_ERROR', 'Unexpected error.'));
  }
}
