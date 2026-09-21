import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, inject } from 'vitest';
import { JobModel } from '../../src/models/Job.js';
import { ProcessedEventModel } from '../../src/models/ProcessedEvent.js';
import { StoredTokenModel } from '../../src/models/StoredToken.js';

/** Connect this test file to its own database on the shared in-memory mongod. */
export function useTestDatabase(): void {
  beforeAll(async () => {
    const base = inject('mongoUri');
    await mongoose.connect(base, { dbName: `test_${randomUUID().slice(0, 8)}` });
    await Promise.all([
      JobModel.syncIndexes(),
      ProcessedEventModel.syncIndexes(),
      StoredTokenModel.syncIndexes(),
    ]);
  });

  beforeEach(async () => {
    await Promise.all([
      JobModel.deleteMany({}),
      ProcessedEventModel.deleteMany({}),
      StoredTokenModel.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
}
