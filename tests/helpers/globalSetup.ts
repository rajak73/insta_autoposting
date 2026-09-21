import { MongoMemoryServer } from 'mongodb-memory-server';
import type { TestProject } from 'vitest/node';
import { generateFixtures } from './media.js';

let mongod: MongoMemoryServer | undefined;

/**
 * Starts one throwaway mongod for the whole run (tests never touch a real database) and
 * generates synthetic media fixtures with ffmpeg.
 * Set MONGOMS_SYSTEM_BINARY=/path/to/mongod to reuse a locally installed binary.
 */
export async function setup(project: TestProject): Promise<void> {
  generateFixtures();
  mongod = await MongoMemoryServer.create();
  project.provide('mongoUri', mongod.getUri());
}

export async function teardown(): Promise<void> {
  await mongod?.stop();
}

declare module 'vitest' {
  export interface ProvidedContext {
    mongoUri: string;
  }
}
