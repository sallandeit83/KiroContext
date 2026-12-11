import type {
  CalibrationStorePort,
  ModelTtlCalibrationState,
} from '../../domain/ports/CalibrationStorePort';

export interface MementoLike {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void> | Promise<void>;
}

const STORAGE_KEY_PREFIX = 'kiroContext.ttlCalibration.v3.';

export class VsCodeCalibrationStore implements CalibrationStorePort {
  constructor(private readonly memento: MementoLike) {}

  async load(modelId: string): Promise<ModelTtlCalibrationState | null> {
    const key = `${STORAGE_KEY_PREFIX}${modelId}`;
    const stored = this.memento.get<ModelTtlCalibrationState>(key);
    if (!stored || !Array.isArray(stored.observations)) {
      return null;
    }
    return stored;
  }

  async save(modelId: string, state: ModelTtlCalibrationState): Promise<void> {
    const key = `${STORAGE_KEY_PREFIX}${modelId}`;
    await this.memento.update(key, state);
  }
}
