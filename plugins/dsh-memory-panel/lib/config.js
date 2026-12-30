import { createStandardConfig, validateEnum } from './_shared/config-primitives.js';
import { cloudSettings, resolveModelAssetRoot } from './environment.js';

const RETRIEVAL_PROFILES = ['v2_safe', 'c1_shadow', 'c1_live'];

function normalizeProfile(value) {
  try {
    return validateEnum(value, RETRIEVAL_PROFILES, 'v2_safe', 'retrieval_profile');
  } catch {
    return 'v2_safe';
  }
}

export function normalizeConfig(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('Invalid memory panel config');
  const { sandbox, cloudReverseRpcEnabled, distillEnabled } = cloudSettings(raw);
  const modelAssetRoot = resolveModelAssetRoot(raw);
  const { modelAssetRoot: _rawModelAssetRoot, model_asset_root: _rawModelAssetRootSnake, ...rest } = raw;
  // In particular, an absent autoRecallEnabled must leave the recall service alone.
  return {
    ...rest,
    sandbox,
    cloudReverseRpcEnabled,
    distillEnabled,
    prewarmModels: raw.prewarmModels !== false,
    retrieval_profile: normalizeProfile(raw.retrieval_profile),
    ...(modelAssetRoot !== undefined && { modelAssetRoot }),
  };
}

export const Config = createStandardConfig('dsh-memory-panel', normalizeConfig);
