import { readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../../', import.meta.url);
const { scripts } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as {
  scripts: Record<string, string>;
};

describe('package scripts', () => {
  for (const [name, command] of Object.entries(scripts)) {
    // Check direct source entry points. Compiled dist files only exist after a build.
    const entry = /^(?:tsx(?: watch)?|node) (\S+\.(?:ts|mjs))(?:\s|$)/.exec(command)?.[1];
    if (!entry) continue;

    it(`${name} points to a source file in the checkout`, () => {
      const file = statSync(new URL(entry, root), { throwIfNoEntry: false });
      expect(file?.isFile(), `Missing script entry point: ${entry}`).toBe(true);
    });
  }
});
