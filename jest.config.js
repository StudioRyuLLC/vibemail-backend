/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/tests'],
  // Stale agent worktrees carry their own package.json and cause Haste name collisions.
  modulePathIgnorePatterns: ['<rootDir>/.claude/worktrees'],
};
