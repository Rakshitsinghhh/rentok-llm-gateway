import { Router, type Request, type Response } from 'express';
import swaggerUi from 'swagger-ui-express';
import { buildOpenApiSpec } from './openapi.js';

export function createDocsRouter(): Router {
  const router = Router();
  const openApiSpec = buildOpenApiSpec();

  router.get('/openapi.json', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(openApiSpec);
  });

  // Load Swagger UI static assets locally from swagger-ui-dist with unsafe browser conveniences disabled.
  router.use(
    '/docs',
    swaggerUi.serve,
    swaggerUi.setup(openApiSpec, {
      explorer: false,
      customSiteTitle: 'RentOk Minimal LLM Gateway — API Docs',
      customCss: '.swagger-ui .topbar { display: none; }',
      swaggerOptions: {
        persistAuthorization: false,
        validatorUrl: null,
        queryConfigEnabled: false,
        displayRequestDuration: true,
      },
    }),
  );

  return router;
}
