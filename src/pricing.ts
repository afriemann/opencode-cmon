/** GitHub bills Claude cache writes at 1.25x the input price (5-minute cache, verified against the Copilot usage table). */
export const CACHE_WRITE_MULTIPLIER = 1.25;
/** The only provider whose Claude cache writes are billed but priced at 0 by opencode. */
export const COPILOT_PROVIDER = "github-copilot";
/** The self-hosted gateway that forwards `github_copilot/<id>` models to GitHub Copilot; opencode records those steps at cost 0. */
export const GATEWAY_PROVIDER = "litellm";
export const GATEWAY_COPILOT_PREFIX = "github_copilot/";
const CLAUDE_FAMILY_PREFIX = "claude";
const CLAUDE_ID_PREFIX = "claude-";

export interface CostTier {
  readonly tier?: { readonly type: "context"; readonly size: number };
  readonly input: number;
  readonly output?: number;
  readonly cache: { readonly read: number; readonly write: number };
}

export interface ModelPrice {
  readonly providerId: string;
  readonly modelId: string;
  readonly family?: string;
  readonly cost: readonly CostTier[];
}

/** What opencode recorded for a row; lets the reader tell whether the cost already includes cache writes. */
export interface RecordedCost {
  readonly costMicros: number;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
}

export interface TokenCounts {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

/** Keyed by `${providerId}/${modelId}`. */
export type PriceTable = ReadonlyMap<string, ModelPrice>;

export function priceKey(providerId: string, modelId: string): string {
  return `${providerId}/${modelId}`;
}

function isGatewayCopilot(providerId: string, modelId: string): boolean {
  return providerId === GATEWAY_PROVIDER && modelId.startsWith(GATEWAY_COPILOT_PREFIX);
}

/** The catalog entry that prices a row: a gateway Copilot model resolves to its `github-copilot` entry. */
export function lookupPrice(
  catalog: PriceTable,
  providerId: string,
  modelId: string,
): ModelPrice | undefined {
  return isGatewayCopilot(providerId, modelId)
    ? catalog.get(priceKey(COPILOT_PROVIDER, modelId.slice(GATEWAY_COPILOT_PREFIX.length)))
    : catalog.get(priceKey(providerId, modelId));
}

function finiteOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

export function tokenCounts(value: unknown): TokenCounts {
  const tokens = record(value);
  const cache = record(tokens?.cache);
  return {
    input: finiteOrZero(tokens?.input),
    cacheRead: finiteOrZero(cache?.read),
    cacheWrite: finiteOrZero(cache?.write),
  };
}

/** Output and reasoning counts of an event's token object; a missing sub-field counts as 0. */
export function detailTokens(value: unknown): {
  output: number;
  reasoning: number;
} {
  const tokens = record(value);
  return {
    output: finiteOrZero(tokens?.output),
    reasoning: finiteOrZero(tokens?.reasoning),
  };
}

function isCopilotClaude(price: ModelPrice): boolean {
  if (price.providerId !== COPILOT_PROVIDER) return false;
  return price.family !== undefined
    ? price.family.toLowerCase().startsWith(CLAUDE_FAMILY_PREFIX)
    : price.modelId.startsWith(CLAUDE_ID_PREFIX);
}

/**
 * Whether a row of this model can carry a cache-write cost. With a catalog entry the Claude test
 * uses the entry's family; without one it falls back to the `claude-` id prefix.
 */
export function addOnApplies(
  providerId: string,
  modelId: string,
  price: ModelPrice | undefined,
): boolean {
  if (price) return isCopilotClaude(price);
  return (
    providerId === COPILOT_PROVIDER && modelId.startsWith(CLAUDE_ID_PREFIX)
  );
}

/** Mirrors opencode's `calculateCost`: largest context tier below the context size, else the untiered entry. */
export function selectTier(
  cost: readonly CostTier[],
  tokens: TokenCounts,
): CostTier | undefined {
  const context = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  const tiered = cost
    .filter(
      (entry): entry is CostTier & { tier: NonNullable<CostTier["tier"]> } =>
        entry.tier?.type === "context",
    )
    .filter((entry) => context > entry.tier.size)
    .sort((a, b) => b.tier.size - a.tier.size)[0];
  return tiered ?? cost.find((entry) => entry.tier === undefined);
}

/**
 * Extra micro-USD for cache-write tokens that the recorded cost lacks. Prices are USD per million
 * tokens, so tokens x price is already micro-USD. With the recorded cost known, the row lacks the
 * charge when its cost is below the expected cost without cache writes plus half the add-on, so the
 * decision does not depend on the catalog the reader happens to have now. Without it (unknown
 * output or reasoning tokens, or no output price) the catalog's cache-write price decides.
 */
export function cacheWriteExtraMicros(
  tokens: TokenCounts,
  price: ModelPrice | undefined,
  recorded?: RecordedCost,
): number {
  if (!price || tokens.cacheWrite === 0 || !isCopilotClaude(price)) return 0;
  const tier = selectTier(price.cost, tokens);
  if (!tier) return 0;
  const addOn = Math.round(tokens.cacheWrite * CACHE_WRITE_MULTIPLIER * tier.input);
  if (
    recorded?.outputTokens != null &&
    recorded.reasoningTokens !== null &&
    tier.output !== undefined
  ) {
    const expected =
      tokens.input * tier.input +
      tokens.cacheRead * tier.cache.read +
      (recorded.outputTokens + recorded.reasoningTokens) * tier.output;
    return recorded.costMicros < expected + addOn / 2 ? addOn : 0;
  }
  return tier.cache.write === 0 ? addOn : 0;
}

/** Outcome of pricing one row's cache-write add-on. */
export type AddOn =
  | {
      readonly kind: "micros";
      /** Micro-USD to add to the recorded cost. */
      readonly micros: number;
      /** The part of `micros` that is the Claude cache-write add-on; set for gateway rows only. */
      readonly cacheWriteMicros?: number;
    }
  | { readonly kind: "unknown"; readonly reason: "tokens" }
  | {
      readonly kind: "unknown";
      readonly reason: "price";
      readonly key: string;
    };

const NO_ADD_ON: AddOn = { kind: "micros", micros: 0 };

/** The cache-write add-on of one row, or why it cannot be priced. One rounding per row. */
export function rowAddOn(
  row: {
    readonly providerId: string;
    readonly modelId: string;
    readonly tokens: TokenCounts | null;
    readonly costMicros: number;
    readonly outputTokens: number | null;
    readonly reasoningTokens: number | null;
  },
  catalog: PriceTable,
): AddOn {
  if (isGatewayCopilot(row.providerId, row.modelId))
    return gatewayAddOn(row, catalog);
  const key = priceKey(row.providerId, row.modelId);
  const price = catalog.get(key);
  if (!addOnApplies(row.providerId, row.modelId, price)) return NO_ADD_ON;
  if (row.tokens === null) return { kind: "unknown", reason: "tokens" };
  if (!price || price.cost.length === 0)
    return { kind: "unknown", reason: "price", key };
  return { kind: "micros", micros: cacheWriteExtraMicros(row.tokens, price, row) };
}

/**
 * A gateway row carries no cost from opencode, so a row recorded at 0 gets the whole cost from the
 * catalog entry: token prices of the selected tier plus, for Claude, the cache-write add-on (other
 * models pay cache writes at the tier's cache-write price). A row with a recorded cost keeps it and
 * only follows the shared cache-write rule. A missing entry derives 0.
 */
function gatewayAddOn(
  row: Parameters<typeof rowAddOn>[0],
  catalog: PriceTable,
): AddOn {
  const { tokens, outputTokens, reasoningTokens } = row;
  if (tokens === null || outputTokens === null || reasoningTokens === null)
    return { kind: "unknown", reason: "tokens" };
  const price = lookupPrice(catalog, row.providerId, row.modelId);
  const tier = price && selectTier(price.cost, tokens);
  if (!price || !tier) return { kind: "micros", micros: 0, cacheWriteMicros: 0 };
  const claude = isCopilotClaude(price);
  const cacheWriteMicros = cacheWriteExtraMicros(tokens, price, row);
  const base =
    row.costMicros > 0
      ? 0
      : Math.round(
          tokens.input * tier.input +
            tokens.cacheRead * tier.cache.read +
            (outputTokens + reasoningTokens) * (tier.output ?? 0) +
            (claude ? 0 : tokens.cacheWrite * tier.cache.write),
        );
  return { kind: "micros", micros: base + cacheWriteMicros, cacheWriteMicros };
}

function parseTier(value: unknown): CostTier | undefined {
  const entry = record(value);
  const cache = record(entry?.cache);
  if (
    !entry ||
    typeof entry.input !== "number" ||
    typeof cache?.write !== "number"
  )
    return undefined;
  const tier = record(entry.tier);
  const read = typeof cache.read === "number" ? cache.read : 0;
  return {
    ...(tier?.type === "context" && typeof tier.size === "number"
      ? { tier: { type: "context" as const, size: tier.size } }
      : {}),
    input: entry.input,
    ...(typeof entry.output === "number" ? { output: entry.output } : {}),
    cache: { read, write: cache.write },
  };
}

/** Defensive: unknown shapes and bad entries are skipped, never thrown. */
export function parseCatalog(response: unknown): PriceTable {
  const list = Array.isArray(response) ? response : record(response)?.data;
  const table = new Map<string, ModelPrice>();
  if (!Array.isArray(list)) return table;
  for (const item of list) {
    const model = record(item);
    if (
      !model ||
      typeof model.id !== "string" ||
      typeof model.providerID !== "string"
    )
      continue;
    const cost = (Array.isArray(model.cost) ? model.cost : [])
      .map(parseTier)
      .filter((tier): tier is CostTier => tier !== undefined);
    table.set(priceKey(model.providerID, model.id), {
      providerId: model.providerID,
      modelId: model.id,
      ...(typeof model.family === "string" ? { family: model.family } : {}),
      cost,
    });
  }
  return table;
}

export interface PriceLookup {
  /** The cached catalog snapshot; synchronous, never loads, empty until the first load lands. */
  table(): PriceTable;
  /**
   * Fire-and-forget reload, one load at a time. `"updated"` always loads (queued once if a load is
   * running); `"miss"` loads at most once per `MISS_RELOAD_INTERVAL_MS`.
   */
  refresh(reason: "updated" | "miss"): void;
}

const EMPTY: PriceTable = new Map();
/** A hung catalog call must not stall anything for long; the summary never waits for it anyway. */
const LOAD_TIMEOUT_MS = 5_000;
const MISS_RELOAD_INTERVAL_MS = 60_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function fingerprint(table: PriceTable): string {
  return JSON.stringify([...table].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * Keeps the last non-empty catalog. `onChange` fires only when a load produced a different table,
 * so a model that stays unpriced cannot cause a notify -> summary -> reload loop.
 */
export function createPriceLookup(
  list: () => Promise<unknown>,
  log: (message: string) => void,
  onChange: () => void,
  now: () => number = Date.now,
): PriceLookup {
  let table: PriceTable = EMPTY;
  let loading = false;
  let queued = false;
  let lastMissStart = Number.NEGATIVE_INFINITY;
  let failing = false;

  async function load(): Promise<void> {
    loading = true;
    try {
      const loaded = parseCatalog(await withTimeout(list(), LOAD_TIMEOUT_MS));
      failing = false;
      if (loaded.size > 0 && fingerprint(loaded) !== fingerprint(table)) {
        table = loaded;
        onChange();
      }
    } catch (error) {
      if (!failing) log(`failed to load model prices: ${String(error)}`);
      failing = true;
    } finally {
      loading = false;
      if (queued) {
        queued = false;
        void load();
      }
    }
  }

  return {
    table: () => table,
    refresh(reason) {
      if (reason === "miss") {
        if (loading || now() - lastMissStart < MISS_RELOAD_INTERVAL_MS) return;
        lastMissStart = now();
      } else if (loading) {
        queued = true;
        return;
      }
      void load();
    },
  };
}
