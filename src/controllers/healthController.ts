import type { Request, Response } from 'express';
import mongoose from 'mongoose';
import type { Container } from '../container.js';

const started = Date.now();

/** GET /health — liveness + dependency summary. Never includes secrets. */
export function health(c: Container) {
  return (_req: Request, res: Response): void => {
    const dbUp = mongoose.connection.readyState === mongoose.ConnectionStates.connected;
    res.status(dbUp ? 200 : 503).json({
      status: dbUp ? 'ok' : 'degraded',
      db: dbUp ? 'up' : 'down',
      dryRun: c.config.publishing.dryRun,
      dmDryRun: c.config.messaging.dmDryRun,
      r2Configured: c.storage.configured,
      queue: { processing: c.processingRunner.size, publishing: c.publishRunner.size },
      uptimeSec: Math.round((Date.now() - started) / 1000),
    });
  };
}

const PAGE = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;color:#222}</style>
</head><body>${body}</body></html>`;

/** Minimal policy pages: Meta requires a Privacy Policy URL (and deletion instructions) to switch an app to Live. */
export function privacyPage(_req: Request, res: Response): void {
  res.type('html').send(
    PAGE(
      'Privacy Policy',
      `<h1>Privacy Policy</h1>
<p>This is a private, single-operator tool. It processes Instagram direct messages sent to the operator's own
professional account by allowlisted accounts, in order to prepare and publish Reels the operator is authorized to repost.</p>
<ul>
<li>Data processed: Instagram-scoped IDs of allowlisted senders, message IDs, shared Reel links and metadata, and temporary video files.</li>
<li>Video files are stored temporarily and deleted after publishing, cancellation or expiry.</li>
<li>Job records (sender ID, Reel link, Reel owner's username, captions and status history) are kept until a deletion request.</li>
<li>No data is sold or shared with third parties. Messages from non-allowlisted accounts are ignored.</li>
<li>No Instagram passwords or cookies are collected.</li>
</ul>
<p>See <a href="/data-deletion">data deletion instructions</a>.</p>`,
    ),
  );
}

export function dataDeletionPage(_req: Request, res: Response): void {
  res.type('html').send(
    PAGE(
      'Data Deletion',
      `<h1>Data deletion</h1>
<p>To have your data deleted, send a direct message to the operator's Instagram account asking for deletion and
include your Instagram username.</p>
<p>The operator then deletes every job record that names you, as the sender or as the owner of a shared Reel,
together with its stored preview video and temporary files. Webhook delivery IDs, which hold no message content,
expire on their own after 7 days.</p>
<p>Reels already published on the operator's account are not stored by this tool; ask in the same message if you
want one removed from Instagram.</p>`,
    ),
  );
}
