import { HARNESSES } from '../harness.js';
import { runHarness } from './harness.js';

export const claudeApp = (name: string, args: string[] = []): Promise<void> =>
  runHarness(HARNESSES.claude, name, args);
