export interface CacheTokenSums {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

/**
 * Share of input-side tokens served from the prompt cache. Null when no cache activity was recorded,
 * so a provider without caching shows no figure rather than 0%.
 */
export function cacheReadRatio(tokens: CacheTokenSums): number | null {
  if (tokens.cacheRead + tokens.cacheWrite === 0) return null;
  return (
    tokens.cacheRead / (tokens.input + tokens.cacheRead + tokens.cacheWrite)
  );
}
