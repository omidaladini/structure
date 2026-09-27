import { HARNESSES } from '../harness.js';
import { runHarness } from './harness.js';

export const opencodeApp = (name: string, args: string[] = []): Promise<void> =>
  runHarness(HARNESSES.opencode, name, args);
