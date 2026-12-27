import {spawnSync} from 'node:child_process';
import {join} from 'node:path';

import {REPOSITORY_ROOT} from './fixtures.ts';

export function findPython(): string {
  const candidates = [
    process.env.VERIFICATION_PYTHON,
    join(
      REPOSITORY_ROOT,
      '.temp',
      'verification-venv',
      'Scripts',
      'python.exe'
    ),
    join(REPOSITORY_ROOT, '.temp', 'verification-venv', 'bin', 'python'),
    'python3',
    'python',
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ['--version'], {encoding: 'utf8'});
    if (result.status === 0) {
      return candidate;
    }
  }
  throw new Error(
    'Pillow fixture and pixel checks need Python; set VERIFICATION_PYTHON.'
  );
}
