import type { JobRecord } from '../../models/Job.js';

/** All operator-facing DM texts in one place. */
export const Messages = {
  received: () => 'Reel received. I am preparing the preview.',

  previewReady: (p: {
    source: string;
    caption: string;
    code: string;
    previewUrl: string;
    expiresMinutes: number;
    dryRun: boolean;
  }) =>
    [
      'Preview ready ✅',
      '',
      `Source: @${p.source}`,
      'Caption:',
      p.caption || '(empty)',
      '',
      `Preview (link valid ${p.expiresMinutes} min):`,
      p.previewUrl,
      '',
      `Publish: POST ${p.code}`,
      `Cancel: CANCEL ${p.code}`,
      `Edit caption: CAPTION ${p.code} <new caption>`,
      ...(p.dryRun ? ['', 'DRY_RUN is on: POST will simulate publishing only.'] : []),
    ].join('\n'),

  published: (link: string | null) =>
    link
      ? `Published successfully ✅\n${link}`
      : 'Published successfully ✅\n(Instagram did not return a link yet — check your profile.)',

  dryRunComplete: (code: string, containerId: string) =>
    `Dry run complete ✅ for ${code}. DRY_RUN=true, so nothing was published to Instagram.\n${
      containerId.startsWith('dry-run-')
        ? 'No API call was made.'
        : 'Meta accepted the video container; it was not published and expires in 24h.'
    }`,

  publishing: (code: string) => `Publishing ${code}… I will message you when it is live.`,

  downloadFailed: (code: string) =>
    `I could not obtain the authorized video file from this Reel link. Please send the original MP4 file.\n\n(Job ${code} — send the MP4 within the expiry window, or CANCEL ${code}.)`,

  mp4Received: (code: string) => `MP4 received for ${code}. Preparing the preview.`,

  mp4WithoutJob: () =>
    'I received a video, but it is not linked to a Reel I could verify. Share the original Reel first; if I cannot download it I will ask for the MP4.',

  sourceNotAllowed: (owner: string) =>
    `This Reel belongs to @${owner}, which is not in ALLOWED_SOURCE_USERNAMES. I did not download it.`,

  sourceUnverified: (code: string, manual: boolean) =>
    manual
      ? `I could not verify which account owns this Reel, so nothing was downloaded yet.\nIf it is from an allowlisted account, reply:\nSOURCE ${code} @username\n(or CANCEL ${code})`
      : 'I could not verify which account owns this Reel, so I did not download it. Only Reels from accounts in ALLOWED_SOURCE_USERNAMES can be processed.',

  sourceConfirmed: (code: string, owner: string) =>
    `Source @${owner} confirmed for ${code}. Preparing the preview.`,

  ownerMismatch: (expected: string, actual: string) =>
    `The downloaded Reel belongs to @${actual}, not @${expected}. I discarded it.`,

  processingFailed: (code: string, reason: string) => `I could not prepare ${code}: ${reason}`,

  interrupted: (code: string) =>
    `Processing of ${code} was interrupted by a restart. Please share the Reel again.`,

  publishFailed: (code: string, reason: string, canRetry: boolean) =>
    `Publishing ${code} failed: ${reason}${canRetry ? `\nNothing was published. Reply POST ${code} to try again.` : '\nIt may or may not have been published — check your profile before retrying.'}`,

  cancelled: (code: string) => `Cancelled ${code}. Temporary files deleted.`,
  alreadyCancelled: (code: string) => `${code} was already cancelled.`,
  cannotCancelPublishing: (code: string) =>
    `${code} is being published right now and can no longer be cancelled.`,

  expired: (code: string) =>
    `Code ${code} has expired and its files were deleted. Share the Reel again to start over.`,

  alreadyPublished: (code: string, link: string | null, dryRun: boolean) =>
    dryRun
      ? `${code} already completed as a dry run (nothing was published).`
      : `${code} is already published.${link ? `\n${link}` : ''}`,

  alreadyPublishing: (code: string) => `${code} is already being published.`,

  notReadyToPublish: (code: string, state: string) =>
    `${code} is ${state}. POST only works once the preview is ready.`,

  duplicateReel: (code: string, state: string) =>
    `This Reel is already in progress as ${code} (${state}). Reply STATUS ${code}.`,
  duplicatePublished: (link: string | null) =>
    `This Reel was already published${link ? `: ${link}` : '.'}`,

  unknownCode: (code: string) => `No job found for code ${code}.`,

  captionUpdated: (code: string, caption: string) =>
    `Caption for ${code} updated:\n${caption}\n\nPublish: POST ${code}`,
  captionRejected: (problems: string[]) => `That caption cannot be used: ${problems.join(', ')}.`,
  captionNotEditable: (code: string, state: string) =>
    `The caption of ${code} cannot be changed while it is ${state}.`,

  manualSourceDisabled: () =>
    'Manual source confirmation is disabled (ALLOW_MANUAL_SOURCE_CONFIRMATION=false).',

  unsupported: (types: string[]) =>
    `I can only process shared Reels (received: ${types.join(', ') || 'unknown'}). Share a Reel or paste its link.`,

  handlingFailed: () =>
    'Sorry, something went wrong while handling that message. Please send it again.',

  malformed: (verb: string) =>
    `Please include the code, e.g. ${verb} 4821. Send HELP for all commands.`,

  help: () =>
    [
      'Share a Reel from an allowlisted account, or paste its link. Then:',
      'POST <code> — publish',
      'CANCEL <code> — cancel and delete files',
      'STATUS <code> — show progress',
      'CAPTION <code> <text> — replace the caption',
      'SOURCE <code> @username — confirm the owner (if enabled)',
    ].join('\n'),

  status: (job: JobRecord, now = new Date()) => {
    const lines = [`${job.confirmationCode}: ${job.state}${job.dryRun ? ' (dry run)' : ''}`];
    if (job.sourceOwnerUsername) lines.push(`Source: @${job.sourceOwnerUsername}`);
    if (
      job.codeExpiresAt &&
      !['PUBLISHED', 'CANCELLED', 'EXPIRED', 'REJECTED'].includes(job.state)
    ) {
      const mins = Math.round((job.codeExpiresAt.getTime() - now.getTime()) / 60_000);
      lines.push(mins > 0 ? `Expires in ${mins} min` : 'Expired');
    }
    if (job.publishedPermalink) lines.push(job.publishedPermalink);
    if (job.error) lines.push(`Error: ${job.error.code} — ${job.error.message.slice(0, 200)}`);
    return lines.join('\n');
  },
};
