import { GoogleGenAI, type Content } from '@google/genai';
import type { GenerateRequest, GenerateResult, LLMBackend, Usage } from './types.js';

export const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-4-hydrogen'] as const;
export function validGeminiModel(model: unknown): model is string {
  return typeof model === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(model);
}

export class GeminiAPIProvider implements LLMBackend {
  readonly model: string;
  readonly #client: GoogleGenAI;

  constructor(apiKey: string, model: string = GEMINI_MODELS[0], client?: GoogleGenAI) {
    if (!apiKey.trim()) throw new Error('Set GEMINI_API_KEY in your local environment');
    if (!validGeminiModel(model)) throw new Error('Unsupported Gemini API model');
    this.model = model;
    this.#client = client ?? new GoogleGenAI({
      apiKey, vertexai: false,
      httpOptions: { baseUrl: 'https://generativelanguage.googleapis.com' },
    });
  }

  async generate(request: GenerateRequest): Promise<GenerateResult> {
    const failure = (): GenerateResult => ({ finish: request.signal?.aborted ? 'cancelled' : 'error', text: '' });
    if (request.signal?.aborted) return failure();
    try {
      const contents: Content[] = request.history.flatMap(({ user, assistant }) => [
        { role: 'user', parts: [{ text: user }] },
        { role: 'model', parts: [{ text: assistant }] },
      ]);
      contents.push({ role: 'user', parts: [{ text: request.latest }, ...(request.images ?? []).map(bytes => ({
        inlineData: { mimeType: 'image/jpeg', data: bytes.toString('base64') },
      }))] });
      const deadline = AbortSignal.timeout(90_000);
      const response = await this.#client.models.generateContent({
        model: this.model,
        contents,
        config: {
          systemInstruction: request.prefix,
          candidateCount: 1,
          maxOutputTokens: 4096,
          automaticFunctionCalling: { disable: true },
          abortSignal: request.signal ? AbortSignal.any([request.signal, deadline]) : deadline,
        },
      });
      if (request.signal?.aborted) return failure();
      const usage: Usage | undefined = response.usageMetadata && {
        promptTokenCount: response.usageMetadata.promptTokenCount,
        candidatesTokenCount: response.usageMetadata.candidatesTokenCount,
        thoughtsTokenCount: response.usageMetadata.thoughtsTokenCount,
        totalTokenCount: response.usageMetadata.totalTokenCount,
        cachedContentTokenCount: response.usageMetadata.cachedContentTokenCount,
      };
      const [candidate] = response.candidates ?? [];
      const block = response.promptFeedback?.blockReason;
      const parts = candidate?.content?.parts ?? [];
      if ((block && block !== 'BLOCKED_REASON_UNSPECIFIED') || response.candidates?.length !== 1
        || (candidate?.finishReason !== 'STOP' && candidate?.finishReason !== 'MAX_TOKENS')
        || parts.some((part) => part.functionCall || part.functionResponse || part.executableCode || part.codeExecutionResult)) {
        return { ...failure(), usage };
      }
      const text = parts.filter((part) => !part.thought && typeof part.text === 'string')
        .map((part) => part.text ?? '').join('');
      return { finish: candidate.finishReason === 'STOP' ? 'complete' : 'truncated', text, usage };
    } catch {
      return failure();
    }
  }

  async countTokens(prefix: string, signal?: AbortSignal): Promise<number> {
    const deadline = AbortSignal.timeout(30_000);
    try {
      const { totalTokens } = await this.#client.models.countTokens({
        model: this.model,
        contents: prefix,
        config: { abortSignal: signal ? AbortSignal.any([signal, deadline]) : deadline },
      });
      if (Number.isSafeInteger(totalTokens) && totalTokens! > 0) return totalTokens!;
    } catch {
      // SDK errors can contain request data.
    }
    throw new Error('Gemini prefix token count unavailable');
  }
}
