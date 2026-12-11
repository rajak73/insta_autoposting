import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/config/env.js';
import { InboundMessageHandler } from '../../src/services/instagram/inboundHandler.js';
import type { InboundEvent } from '../../src/services/instagram/webhookParser.js';
import type { JobService } from '../../src/services/jobs/jobService.js';
import { createSilentLogger } from '../../src/utils/logger.js';

const OWN_ID = '17841400000000000';
const SENDER = '1234567890';

function setup(jobs: Partial<JobService>) {
  const claimed = new Set<string>();
  const dedupe = {
    claim: vi.fn(async (key: string) => {
      if (claimed.has(key)) return false;
      claimed.add(key);
      return true;
    }),
    release: vi.fn(async (key: string) => {
      claimed.delete(key);
    }),
  };
  const sendToSender = vi.fn(async () => undefined);
  const handler = new InboundMessageHandler({
    config: {
      instagram: { userId: OWN_ID, allowedSenderIds: new Set([SENDER]) },
    } as unknown as AppConfig,
    jobs: { sendToSender, ...jobs } as unknown as JobService,
    dedupe,
    logger: createSilentLogger(),
  });
  return { handler, dedupe, sendToSender };
}

const textEvent = {
  kind: 'text',
  mid: 'mid-1',
  senderId: SENDER,
  recipientId: OWN_ID,
  text: 'STATUS 4821',
} as unknown as InboundEvent;

describe('InboundMessageHandler when handling fails after the webhook was acknowledged', () => {
  it('releases the dedupe claim and tells the sender to resend', async () => {
    const { handler, dedupe, sendToSender } = setup({
      executeCommand: vi.fn(async () => {
        throw new Error('database unavailable');
      }),
    });

    await expect(handler.handleEvent(textEvent)).rejects.toThrow('database unavailable');
    expect(dedupe.release).toHaveBeenCalledWith('mid:mid-1');
    expect(sendToSender).toHaveBeenCalledWith(SENDER, expect.stringMatching(/send it again/i));
  });

  it('lets a replay of the same delivery be processed after a failure', async () => {
    const executeCommand = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce(undefined);
    const { handler } = setup({ executeCommand });

    await expect(handler.handleEvent(textEvent)).rejects.toThrow('transient');
    await expect(handler.handleEvent(textEvent)).resolves.toBe('handled');
    expect(executeCommand).toHaveBeenCalledTimes(2);
  });

  it('still drops true duplicates after a successful run', async () => {
    const { handler } = setup({ executeCommand: vi.fn(async () => undefined) });

    await expect(handler.handleEvent(textEvent)).resolves.toBe('handled');
    await expect(handler.handleEvent(textEvent)).resolves.toBe('duplicate');
  });
});
