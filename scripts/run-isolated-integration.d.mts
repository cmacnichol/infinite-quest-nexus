export type IntegrationShard = Readonly<{ index: number; total: number }>;

export function discoverIntegrationTestFiles(root?: string): Promise<string[]>;

export function integrationTestCommand(testFile: string): {
  executable: string;
  arguments: string[];
};

export function parseShardArgument(argumentsList: readonly string[]): IntegrationShard;

export function orderSlowestFirst(
  files: readonly string[],
  timings: Readonly<Record<string, number>>,
): { file: string; weight: number }[];

export function selectShard(
  files: readonly string[],
  timings: Readonly<Record<string, number>>,
  shard: IntegrationShard,
): string[];

export function runIntegrationFiles(
  files: readonly string[],
  runFile: (file: string) => Promise<void>,
): Promise<{
  failures: { file: string; error: unknown }[];
  timings: Record<string, number>;
}>;

export function runIsolatedIntegrationSuite(argumentsList?: readonly string[]): Promise<void>;
