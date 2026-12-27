export type LocalTestOptions = Readonly<{ paths: readonly string[]; workers: number }>;

export const TEST_DATABASE_IMAGE: string;

export const RUN_APART: readonly string[];

export const UNPACK_COMMAND: readonly string[];

export function parseLocalTestArguments(argumentsList: readonly string[], threads?: number): LocalTestOptions;

export function planLocalTestSuites(
  options: LocalTestOptions,
  integrationFiles: readonly string[],
): { name: string; arguments: string[] }[];

export function imageVersions(packageJson: string, lockfile: string): { pnpm: string; playwright: string };

export function snapshotWorkingTree(root: string): Promise<string>;

export function copyArchive(
  archive: import("node:child_process").ChildProcess,
  unpack: import("node:child_process").ChildProcess,
): Promise<void>;

export function runLocalTests(argumentsList?: readonly string[]): Promise<boolean>;
