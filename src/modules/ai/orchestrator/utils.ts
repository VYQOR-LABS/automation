export function elapsedMs(start: bigint) {
  return Number(process.hrtime.bigint() - start) / 1_000_000;
}

export function isStructuredToolResult(value: unknown): value is {
  success: boolean;
  tool: string;
  data?: unknown;
  error?: { code: string; message: string };
} {
  return typeof value === 'object' && value !== null && 'success' in value &&
    typeof (value as { success?: unknown }).success === 'boolean' &&
    'tool' in value && typeof (value as { tool?: unknown }).tool === 'string';
}
