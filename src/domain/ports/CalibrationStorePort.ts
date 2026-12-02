import type { TtlObservation } from '../services/EmpiricalTtlCalibrator';

export interface ModelTtlCalibrationState {
  readonly modelId: string;
  readonly observations: readonly TtlObservation[];
  readonly updatedAtMs: number;
}

export interface CalibrationStorePort {
  load(modelId: string): Promise<ModelTtlCalibrationState | null>;
  save(modelId: string, state: ModelTtlCalibrationState): Promise<void>;
}
