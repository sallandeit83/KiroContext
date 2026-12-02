import type { HandoffDraft } from '../domain/models/HandoffDraft';
import type { ClipboardPort } from '../domain/ports/ClipboardPort';
import {
  HandoffPromptBuilder,
  type ColdHandoffInput,
  type WarmHandoffInput,
} from '../domain/services/HandoffPromptBuilder';

export class GenerateHandoffPromptUseCase {
  private readonly builder: HandoffPromptBuilder;

  constructor(
    private readonly clipboard: ClipboardPort,
    builder?: HandoffPromptBuilder,
  ) {
    this.builder = builder ?? new HandoffPromptBuilder();
  }

  previewWarm(input: WarmHandoffInput): HandoffDraft {
    return this.builder.buildWarm(input);
  }

  previewCold(input: ColdHandoffInput): HandoffDraft {
    return this.builder.buildCold(input);
  }

  async copyWarm(input: WarmHandoffInput): Promise<HandoffDraft> {
    const draft = this.builder.buildWarm(input);
    await this.clipboard.writeText(draft.prompt);
    return draft;
  }

  async copyCold(input: ColdHandoffInput): Promise<HandoffDraft> {
    const draft = this.builder.buildCold(input);
    await this.clipboard.writeText(draft.prompt);
    return draft;
  }
}
