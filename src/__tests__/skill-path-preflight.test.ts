import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findProtectedSkillPaths } from '../skill-path-preflight.js';

function fixture(test: (home: string, skills: string) => void) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-skill-path-'));
  const skills = path.join(home, '.claude', 'skills');
  fs.mkdirSync(skills, { recursive: true });
  try { test(home, skills); } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

describe('background skill path preflight', () => {
  it('accepts ordinary local skills', () => fixture((home, skills) => {
    fs.mkdirSync(path.join(skills, 'safe'));
    assert.deepEqual(findProtectedSkillPaths(home), []);
  }));
  it('detects the exact two-link Documents failure without opening the target', () => fixture((home, skills) => {
    const intermediate = path.join(home, '.openclaw', 'skills');
    fs.mkdirSync(intermediate, { recursive: true });
    fs.symlinkSync(path.join(home, 'Documents', 'repo'), path.join(intermediate, 'research'));
    fs.symlinkSync(path.join(intermediate, 'research'), path.join(skills, 'research'));
    assert.deepEqual(findProtectedSkillPaths(home), [{ entry: path.join(skills, 'research'), target: path.join(home, 'Documents', 'repo') }]);
  }));
  it('detects a protected skill root itself', () => fixture((home, skills) => {
    fs.rmdirSync(skills);
    fs.symlinkSync(path.join(home, 'Desktop', 'skills'), skills);
    assert.equal(findProtectedSkillPaths(home)[0].target, path.join(home, 'Desktop', 'skills'));
  }));
  it('does not mistake Documents-safe for Documents', () => fixture((home, skills) => {
    fs.mkdirSync(path.join(home, 'Documents-safe'));
    fs.symlinkSync(path.join(home, 'Documents-safe'), path.join(skills, 'safe'));
    assert.deepEqual(findProtectedSkillPaths(home), []);
  }));
  it('detects relative links into Downloads', () => fixture((home, skills) => {
    fs.symlinkSync('../../Downloads/skill', path.join(skills, 'bad'));
    assert.equal(findProtectedSkillPaths(home)[0].target, path.join(fs.realpathSync(home), 'Downloads', 'skill'));
  }));
});
