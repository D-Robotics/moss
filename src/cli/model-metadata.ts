import type { CliProviderPreset } from '@rdk-moss/ai/provider/provider-presets.js';
import {
  CATALOG_SNAPSHOT_DATE,
  MODEL_CATALOG,
  type CatalogModelRow,
} from './model-catalog-snapshot.js';

/** What pi's catalog knows about one model. Costs are USD per million tokens. */
export interface ModelMetadata {
  provider: string;
  /** The id as the caller wrote it. */
  model: string;
  /** The catalog row it matched: the base id for a dated release. */
  catalogId: string;
  name: string;
  input: readonly string[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  /** The day the snapshot was taken. A live probe wins over it. */
  snapshotDate: string;
}

/**
 * `gpt-4o-2024-05-13` and `gpt-4o-2024-11-20` are dated releases of `gpt-4o`:
 * the same model as far as limits, prices and inputs go.
 */
export function isDatedRelease(id: string, base: string): boolean {
  if (!id.startsWith(base) || id.length === base.length || id[base.length] !== '-') return false;
  const rest = id.slice(base.length);
  return /^-\d{8}$/.test(rest) || /^-\d{4}-\d{2}-\d{2}$/.test(rest);
}

const ROWS: Readonly<Record<string, Readonly<Record<string, CatalogModelRow>>>> = MODEL_CATALOG;

/**
 * Catalog facts for a model of a provider Moss has a preset for, or undefined.
 * The provider decides: the same id on another host is another model as far as
 * Moss is concerned. `qwen` has no rows because pi's catalog does not carry
 * DashScope's pay-as-you-go models, so nothing is guessed for it.
 */
export function lookupModelMetadata(
  provider: string | undefined,
  model: string | undefined
): ModelMetadata | undefined {
  if (!provider || !model) return undefined;
  const rows = ROWS[provider.trim().toLowerCase()];
  if (!rows) return undefined;
  const id = model.trim().toLowerCase();
  let key = Object.hasOwn(rows, id) ? id : undefined;
  if (!key) {
    for (const base of Object.keys(rows)) {
      if (isDatedRelease(id, base) && (!key || base.length > key.length)) key = base;
    }
  }
  if (!key) return undefined;
  const [
    name,
    input,
    inputCost,
    outputCost,
    cacheReadCost,
    cacheWriteCost,
    contextWindow,
    maxTokens,
  ] = rows[key];
  return {
    provider: provider.trim(),
    model: model.trim(),
    catalogId: key,
    name,
    input,
    cost: {
      input: inputCost,
      output: outputCost,
      cacheRead: cacheReadCost,
      cacheWrite: cacheWriteCost,
    },
    contextWindow,
    maxTokens,
    snapshotDate: CATALOG_SNAPSHOT_DATE,
  };
}

/** The context window the catalog gives a known model, when it is a positive number. */
export function catalogContextWindow(
  provider: string | undefined,
  model: string | undefined
): number | undefined {
  const window = lookupModelMetadata(provider, model)?.contextWindow;
  return window && window > 0 ? window : undefined;
}

/**
 * Whether a known model accepts image input. Undefined for a model the catalog
 * does not know, so the user's `agent.supportsImages` switch decides as before.
 */
export function catalogAcceptsImages(
  provider: string | undefined,
  model: string | undefined
): boolean | undefined {
  return lookupModelMetadata(provider, model)?.input.includes('image');
}

export type CatalogProvider = Extract<CliProviderPreset, 'anthropic' | 'deepseek' | 'openai'>;

/** The official host of each provider the catalog has rows for. */
const OFFICIAL_HOST: Readonly<Record<CatalogProvider, string>> = {
  anthropic: 'api.anthropic.com',
  deepseek: 'api.deepseek.com',
  openai: 'api.openai.com',
};

/**
 * The catalog provider an API base URL serves, when it is the official one.
 * A price from the catalog is only quoted where that price is charged.
 */
export function catalogProviderForBaseUrl(
  baseUrl: string | undefined
): CatalogProvider | undefined {
  const raw = baseUrl?.trim();
  if (!raw) return undefined;
  let host: string;
  try {
    host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  return (Object.keys(OFFICIAL_HOST) as CatalogProvider[]).find((id) => OFFICIAL_HOST[id] === host);
}
