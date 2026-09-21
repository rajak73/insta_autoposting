import mongoose, { Schema, type Model } from 'mongoose';

/**
 * Deduplication ledger for webhook deliveries. Meta retries failed deliveries for up
 * to ~36 hours, so keys live for 7 days. `key` is e.g. `mid:<message id>`.
 */
export interface ProcessedEventRecord {
  key: string;
  kind: string;
  createdAt: Date;
}

const ProcessedEventSchema = new Schema<ProcessedEventRecord>({
  key: { type: String, required: true, unique: true },
  kind: { type: String, required: true },
  createdAt: { type: Date, default: () => new Date(), expires: 7 * 24 * 3600 },
});

export const ProcessedEventModel: Model<ProcessedEventRecord> =
  (mongoose.models.ProcessedEvent as Model<ProcessedEventRecord> | undefined) ??
  mongoose.model<ProcessedEventRecord>('ProcessedEvent', ProcessedEventSchema);
