import type { NextFunction, Request, Response } from 'express';
import type { Logger } from 'pino';
import { formatErrorResponse, GatewayHttpError } from '../lib/errors.js';

interface ExpressBodyParserError extends Error {
  status?: number;
  statusCode?: number;
  type?: string;
}

export function notFoundHandler(req: Request, res: Response): void {
  const requestId = req.requestId ?? 'unknown';
  res.status(404).json(formatErrorResponse('NOT_FOUND', 'Route not found.', requestId));
}

export function createErrorHandler(logger: Logger) {
  return (err: unknown, req: Request, res: Response, next: NextFunction): void => {
    if (res.headersSent) {
      next(err);
      return;
    }

    const requestId = req.requestId ?? 'unknown';

    if (err instanceof GatewayHttpError) {
      res.status(err.status).json(formatErrorResponse(err.code, err.message, requestId));
      return;
    }

    const bodyErr = err as ExpressBodyParserError | null;
    if (
      bodyErr &&
      (bodyErr.type === 'entity.too.large' || bodyErr.status === 413 || bodyErr.statusCode === 413)
    ) {
      res
        .status(413)
        .json(
          formatErrorResponse(
            'PAYLOAD_TOO_LARGE',
            'Request payload exceeds maximum allowed size.',
            requestId,
          ),
        );
      return;
    }

    if (
      bodyErr &&
      (bodyErr.type === 'entity.parse.failed' ||
        (bodyErr instanceof SyntaxError && (bodyErr.status === 400 || bodyErr.statusCode === 400)))
    ) {
      res
        .status(400)
        .json(formatErrorResponse('INVALID_REQUEST', 'Malformed JSON request body.', requestId));
      return;
    }

    logger.error(
      {
        requestId,
        errName: err instanceof Error ? err.name : 'UnknownError',
        path: req.path,
        method: req.method,
      },
      'Unhandled request error',
    );

    res
      .status(500)
      .json(formatErrorResponse('INTERNAL_ERROR', 'An unexpected internal error occurred.', requestId));
  };
}
