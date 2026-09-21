import { randomInt, randomUUID } from 'node:crypto';

/** Cryptographically random numeric confirmation code, e.g. "4821". Leading zeros allowed. */
export function generateConfirmationCode(length: number): string {
  const max = 10 ** length;
  return randomInt(0, max).toString().padStart(length, '0');
}

/** Opaque job identifier; also used in R2 keys so they carry no personal information. */
export function generateJobId(): string {
  return randomUUID();
}
