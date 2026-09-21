import express, { Router } from 'express';
import type { Container } from '../container.js';
import { adminController } from '../controllers/adminController.js';
import { dataDeletionPage, health, privacyPage } from '../controllers/healthController.js';
import { receiveWebhook, verifyWebhook } from '../controllers/webhookController.js';
import { rateLimit, requireAdminToken } from '../middleware/security.js';
import { verifyWebhookSignature } from '../middleware/webhookSignature.js';

export const WEBHOOK_PATH = '/webhooks/instagram';

export function buildRouter(c: Container): Router {
  const r = Router();

  r.get('/health', health(c));
  r.get('/privacy', privacyPage);
  r.get('/data-deletion', dataDeletionPage);

  r.get(WEBHOOK_PATH, rateLimit({ windowMs: 60_000, max: 30 }), verifyWebhook(c));
  r.post(
    WEBHOOK_PATH,
    rateLimit({ windowMs: 60_000, max: 600 }),
    // Raw bytes are required to verify X-Hub-Signature-256.
    express.raw({ type: () => true, limit: '1mb' }),
    verifyWebhookSignature(c.config.instagram.appSecrets, c.logger),
    receiveWebhook(c),
  );

  if (c.config.admin.apiToken) {
    const a = adminController(c);
    const admin = Router();
    admin.use(
      rateLimit({ windowMs: 60_000, max: 60 }),
      requireAdminToken(c.config.admin.apiToken),
      express.json({ limit: '32kb' }),
    );
    admin.post('/jobs', a.createJob);
    admin.get('/jobs', a.listJobs);
    admin.get('/jobs/:jobId', a.getJob);
    admin.post('/jobs/:jobId/publish', a.publish);
    admin.post('/jobs/:jobId/cancel', a.cancel);
    admin.patch('/jobs/:jobId/caption', a.setCaption);
    admin.post('/cleanup', a.cleanup);
    r.use('/admin', admin);
  }
  return r;
}
