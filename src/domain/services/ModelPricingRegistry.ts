export interface ModelPricingProfile {
  readonly modelId: string;
  readonly wWarm: number;
  readonly wCold: number;
  readonly wOut: number;
  readonly wDeltaPct: number;
  readonly defaultTtlSec: number;
  readonly contextWindowTokens: number;
  readonly calibrated: boolean;
}

const EXACT_PROFILES: Record<string, ModelPricingProfile> = {
  'claude-opus-5.5': {
    modelId: 'claude-opus-5.5',
    wWarm: 0.0351,
    wCold: 0.1226,
    wOut: 0.1,
    wDeltaPct: 0.38,
    defaultTtlSec: 300,
    contextWindowTokens: 1_000_000,
    calibrated: true,
  },
  'claude-sonnet-5.5': {
    modelId: 'claude-sonnet-5.5',
    wWarm: 0.022,
    wCold: 0.0795,
    wOut: 0.083,
    wDeltaPct: 0.22,
    defaultTtlSec: 300,
    contextWindowTokens: 1_000_000,
    calibrated: true,
  },
  'claude-sonnet-5.6': {
    modelId: 'claude-sonnet-5.6',
    wWarm: 0.0142,
    wCold: 0.1489,
    wOut: 0.083,
    wDeltaPct: 0.2837,
    defaultTtlSec: 300,
    contextWindowTokens: 1_000_000,
    calibrated: true,
  },
};

const GENERIC_FALLBACK: ModelPricingProfile = {
  modelId: 'generic',
  wWarm: 0.028,
  wCold: 0.1,
  wOut: 0.09,
  wDeltaPct: 0.28,
  defaultTtlSec: 300,
  contextWindowTokens: 200_000,
  calibrated: false,
};

export class ModelPricingRegistry {
  resolve(modelId: string): ModelPricingProfile {
    const normalized = modelId.trim().toLowerCase().replace(/^qdev::/, '');
    if (Object.hasOwn(EXACT_PROFILES, normalized)) {
      return EXACT_PROFILES[normalized]!;
    }
    if (normalized.includes('opus')) {
      return { ...EXACT_PROFILES['claude-opus-5.5']!, modelId, calibrated: false };
    }
    if (normalized.includes('sonnet')) {
      return { ...EXACT_PROFILES['claude-sonnet-5.5']!, modelId, calibrated: false };
    }
    return { ...GENERIC_FALLBACK, modelId: modelId || 'unknown' };
  }
}
