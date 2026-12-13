export type Finish = 'complete' | 'truncated' | 'cancelled' | 'error';

export interface Usage {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
  cachedContentTokenCount?: number;
}

export interface HistoryTurn {
  user: string;
  assistant: string;
}

export interface GenerateRequest {
  prefix: string;
  history: readonly HistoryTurn[];
  latest: string;
  /** Current turn only. Never serialize into conversation history. */
  images?: readonly Buffer[];
  turnId: string;
  sessionId: string;
  signal?: AbortSignal;
}

export interface GenerateResult {
  text: string;
  finish: Finish;
  usage?: Usage;
}

export interface LLMBackend {
  readonly model: string;
  readonly activeModel?: string;
  warm?(): Promise<void>;
  generate(request: GenerateRequest): Promise<GenerateResult>;
  countTokens?(prefix: string, signal?: AbortSignal): Promise<number>;
  close?(): Promise<void>;
}
