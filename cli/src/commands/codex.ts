import { HARNESSES } from '../harness.js';
import { runHarness } from './harness.js';

export const codexApp = (name: string, args: string[] = []): Promise<void> =>
  runHarness(HARNESSES.codex, name, args);
