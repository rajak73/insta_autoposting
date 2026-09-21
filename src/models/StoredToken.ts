import mongoose, { Schema, type Model } from 'mongoose';

/** An access token encrypted with AES-256-GCM (TOKEN_ENCRYPTION_KEY). Plaintext is never stored. */
export interface StoredTokenRecord {
  name: string;
  ciphertext: string;
  iv: string;
  authTag: string;
  /** SHA-256 prefix of the INSTAGRAM_ACCESS_TOKEN this token was refreshed from. */
  sourceFingerprint: string | null;
  expiresAt: Date | null;
  refreshedAt: Date;
}

const StoredTokenSchema = new Schema<StoredTokenRecord>(
  {
    name: { type: String, required: true, unique: true },
    ciphertext: { type: String, required: true },
    iv: { type: String, required: true },
    authTag: { type: String, required: true },
    sourceFingerprint: { type: String, default: null },
    expiresAt: { type: Date, default: null },
    refreshedAt: { type: Date, required: true },
  },
  { timestamps: true },
);

export const StoredTokenModel: Model<StoredTokenRecord> =
  (mongoose.models.StoredToken as Model<StoredTokenRecord> | undefined) ??
  mongoose.model<StoredTokenRecord>('StoredToken', StoredTokenSchema);
