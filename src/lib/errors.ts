export type GatewayErrorCode =
  | 'INVALID_REQUEST'
  | 'INVALID_API_KEY'
  | 'PAYLOAD_TOO_LARGE'
  | 'BUDGET_EXCEEDED'
  | 'UPSTREAM_FAILURE'
  | 'SERVICE_UNAVAILABLE'
  | 'UPSTREAM_TIMEOUT'
  | 'NOT_FOUND'
  | 'INTERNAL_ERROR';

export class GatewayHttpError extends Error {
  public readonly status: number;
  public readonly code: GatewayErrorCode;

  constructor(status: number, code: GatewayErrorCode, message: string) {
    super(message);
    this.name = 'GatewayHttpError';
    this.status = status;
    this.code = code;
  }
}

export function formatErrorResponse(
  code: GatewayErrorCode,
  message: string,
  requestId: string,
): { error: { code: GatewayErrorCode; message: string; request_id: string } } {
  return {
    error: {
      code,
      message,
      request_id: requestId,
    },
  };
}
