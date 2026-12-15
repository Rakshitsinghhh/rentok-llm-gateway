export interface AuthenticatedKeyContext {
  id: string;
  name: string;
  keyPrefix: string;
}

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      authenticatedKey?: AuthenticatedKeyContext;
    }
  }
}
