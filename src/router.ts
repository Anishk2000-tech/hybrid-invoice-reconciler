/**
 * Hybrid OpenAI-compatible AI router targeting a local llama.cpp RPC server first,
 * with automatic 15-second timeout failover to Groq and DeepInfra cloud APIs.
 */

export type ProviderId = 'local' | 'groq' | 'deepinfra';
export type CloudProviderId = Exclude<ProviderId, 'local'>;

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface JsonSchemaResponseFormat {
  type: 'json_schema';
  json_schema: {
    name: string;
    strict?: boolean;
    schema: Record<string, unknown>;
  };
}

export interface JsonObjectResponseFormat {
  type: 'json_object';
}

export type ResponseFormat = JsonSchemaResponseFormat | JsonObjectResponseFormat;

export interface ChatCompletionRequest {
  messages: ChatMessage[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
  seed?: number;
  responseFormat?: ResponseFormat;
  signal?: AbortSignal;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ProviderAttempt {
  provider: ProviderId;
  endpoint: string;
  model: string;
  status: 'success' | 'timeout' | 'error' | 'skipped';
  latencyMs: number;
  httpStatus?: number;
  errorMessage?: string;
}

export interface RouterCompletionResult {
  content: string;
  providerUsed: ProviderId;
  modelUsed: string;
  failedOver: boolean;
  failoverReason: string | null;
  latencyMs: number;
  attempts: ProviderAttempt[];
  usage: TokenUsage | null;
  rawResponse: unknown;
}

export interface BatchJob<TInput = unknown> {
  id: string;
  request: ChatCompletionRequest;
  metadata?: TInput;
}

export interface BatchJobSuccess<TInput = unknown> {
  id: string;
  ok: true;
  result: RouterCompletionResult;
  metadata?: TInput;
}

export interface BatchJobFailure<TInput = unknown> {
  id: string;
  ok: false;
  error: Error;
  attempts: ProviderAttempt[];
  metadata?: TInput;
}

export type BatchJobResult<TInput = unknown> =
  | BatchJobSuccess<TInput>
  | BatchJobFailure<TInput>;

export interface BatchExecutionSummary {
  total: number;
  succeeded: number;
  failed: number;
  localCount: number;
  cloudFailoverCount: number;
  totalLatencyMs: number;
}

export interface BatchExecutionResult<TInput = unknown> {
  results: BatchJobResult<TInput>[];
  summary: BatchExecutionSummary;
}

export interface CloudProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

export interface HybridRouterConfig {
  /** Base URL for local llama.cpp RPC / server (default: http://127.0.0.1:8080/v1). */
  localBaseUrl?: string;
  /** Optional API key if local llama.cpp server requires bearer auth. */
  localApiKey?: string;
  /** Model identifier sent to local llama.cpp server. */
  localModel?: string;
  /** Timeout in milliseconds before failing over from local to cloud (default: 15000). */
  localTimeoutMs?: number;
  /** Timeout in milliseconds for cloud fallback requests (default: 30000). */
  cloudTimeoutMs?: number;
  /** Ordered list of cloud fallback providers (default: ['groq', 'deepinfra']). */
  cloudOrder?: CloudProviderId[];
  /** Groq OpenAI-compatible configuration. */
  groq?: CloudProviderConfig;
  /** DeepInfra OpenAI-compatible configuration. */
  deepinfra?: CloudProviderConfig;
  /** Default deterministic sampling temperature (default: 0.0). */
  defaultTemperature?: number;
  /** Skip local provider and route straight to cloud. */
  skipLocal?: boolean;
  /** Optional custom fetch implementation for testing or instrumentation. */
  fetchFn?: typeof fetch;
  /** Lifecycle callback invoked whenever local fails and execution fails over to cloud. */
  onFailover?: (info: {
    from: ProviderId;
    to: ProviderId;
    reason: string;
    attempt: ProviderAttempt;
  }) => void;
}

export interface BatchOptions<TInput = unknown> {
  concurrency?: number;
  stopOnError?: boolean;
  onJobComplete?: (item: BatchJobResult<TInput>, index: number, total: number) => void;
}

export const DEFAULT_LOCAL_BASE_URL = 'http://127.0.0.1:8080/v1';
export const DEFAULT_LOCAL_TIMEOUT_MS = 15_000;
export const DEFAULT_CLOUD_TIMEOUT_MS = 30_000;
export const DEFAULT_GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
export const DEFAULT_GROQ_MODEL = 'llama-3.3-70b-versatile';
export const DEFAULT_DEEPINFRA_BASE_URL = 'https://api.deepinfra.com/v1/openai';
export const DEFAULT_DEEPINFRA_MODEL = 'meta-llama/Llama-3.3-70B-Instruct';

export class RouterTimeoutError extends Error {
  readonly provider: ProviderId;
  readonly timeoutMs: number;

  constructor(provider: ProviderId, timeoutMs: number) {
    super(`Provider "${provider}" timed out after ${timeoutMs}ms`);
    this.name = 'RouterTimeoutError';
    this.provider = provider;
    this.timeoutMs = timeoutMs;
  }
}

export class HybridRouterError extends Error {
  readonly attempts: ProviderAttempt[];

  constructor(message: string, attempts: ProviderAttempt[]) {
    super(message);
    this.name = 'HybridRouterError';
    this.attempts = attempts;
  }
}

interface ProviderTarget {
  id: ProviderId;
  endpoint: string;
  apiKey?: string;
  model: string;
  timeoutMs: number;
}

/**
 * Normalizes an OpenAI-compatible base URL into a `/chat/completions` endpoint.
 * Preserves existing paths such as `/v1` or `/v1/openai`, and appends `/v1`
 * when given a bare host URL like `http://127.0.0.1:8080`.
 */
export function buildChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed;
  }
  const parsed = new URL(trimmed);
  if (parsed.pathname === '' || parsed.pathname === '/') {
    return `${trimmed}/v1/chat/completions`;
  }
  return `${trimmed}/chat/completions`;
}

function parseCloudOrder(envOrder: string | undefined): CloudProviderId[] {
  if (!envOrder) return ['groq', 'deepinfra'];
  const parsed = envOrder
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry): entry is CloudProviderId => entry === 'groq' || entry === 'deepinfra');
  return parsed.length > 0 ? Array.from(new Set(parsed)) : ['groq', 'deepinfra'];
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function extractCompletionContent(payload: unknown): {
  content: string;
  usage: TokenUsage | null;
} {
  if (!isRecord(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) {
    throw new Error('Malformed OpenAI-compatible response: missing choices array.');
  }

  const firstChoice = payload.choices[0];
  if (!isRecord(firstChoice) || !isRecord(firstChoice.message)) {
    throw new Error('Malformed OpenAI-compatible response: missing choice message.');
  }

  const content = firstChoice.message.content;
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new Error('OpenAI-compatible response returned empty message content.');
  }

  let usage: TokenUsage | null = null;
  if (isRecord(payload.usage)) {
    const promptTokens = Number(payload.usage.prompt_tokens ?? 0);
    const completionTokens = Number(payload.usage.completion_tokens ?? 0);
    const totalTokens = Number(payload.usage.total_tokens ?? promptTokens + completionTokens);
    usage = { promptTokens, completionTokens, totalTokens };
  }

  return { content, usage };
}

/**
 * OpenAI-compatible hybrid router sending inference requests to a local llama.cpp RPC
 * server first, then failing over cleanly to Groq and/or DeepInfra when local times out
 * (default 15s) or is unreachable.
 */
export class HybridAIRouter {
  private readonly localBaseUrl: string;
  private readonly localApiKey?: string;
  private readonly localModel: string;
  private readonly localTimeoutMs: number;
  private readonly cloudTimeoutMs: number;
  private readonly cloudOrder: CloudProviderId[];
  private readonly groqConfig: Required<Omit<CloudProviderConfig, 'apiKey'>> & {
    apiKey?: string;
  };
  private readonly deepinfraConfig: Required<Omit<CloudProviderConfig, 'apiKey'>> & {
    apiKey?: string;
  };
  private readonly defaultTemperature: number;
  private readonly skipLocal: boolean;
  private readonly fetchFn: typeof fetch;
  private readonly onFailover?: HybridRouterConfig['onFailover'];

  constructor(config: HybridRouterConfig = {}) {
    this.localBaseUrl =
      config.localBaseUrl ?? process.env.LLAMA_RPC_URL ?? DEFAULT_LOCAL_BASE_URL;
    this.localApiKey = config.localApiKey ?? process.env.LLAMA_RPC_API_KEY;
    this.localModel = config.localModel ?? process.env.LLAMA_MODEL ?? 'local-model';
    this.localTimeoutMs =
      config.localTimeoutMs ??
      parsePositiveInt(process.env.LOCAL_TIMEOUT_MS, DEFAULT_LOCAL_TIMEOUT_MS);
    this.cloudTimeoutMs =
      config.cloudTimeoutMs ??
      parsePositiveInt(process.env.CLOUD_TIMEOUT_MS, DEFAULT_CLOUD_TIMEOUT_MS);
    this.cloudOrder =
      config.cloudOrder ?? parseCloudOrder(process.env.CLOUD_PROVIDER_ORDER);

    this.groqConfig = {
      baseUrl: config.groq?.baseUrl ?? process.env.GROQ_BASE_URL ?? DEFAULT_GROQ_BASE_URL,
      apiKey: config.groq?.apiKey ?? process.env.GROQ_API_KEY,
      model: config.groq?.model ?? process.env.GROQ_MODEL ?? DEFAULT_GROQ_MODEL,
    };

    this.deepinfraConfig = {
      baseUrl:
        config.deepinfra?.baseUrl ??
        process.env.DEEPINFRA_BASE_URL ??
        DEFAULT_DEEPINFRA_BASE_URL,
      apiKey: config.deepinfra?.apiKey ?? process.env.DEEPINFRA_API_KEY,
      model:
        config.deepinfra?.model ??
        process.env.DEEPINFRA_MODEL ??
        DEFAULT_DEEPINFRA_MODEL,
    };

    this.defaultTemperature = config.defaultTemperature ?? 0.0;
    this.skipLocal = config.skipLocal ?? false;
    this.fetchFn = config.fetchFn ?? globalThis.fetch;
    this.onFailover = config.onFailover;
  }

  /**
   * Returns the configured local timeout in milliseconds (defaults to 15000ms).
   */
  getLocalTimeoutMs(): number {
    return this.localTimeoutMs;
  }

  /**
   * Executes a single OpenAI-compatible chat completion across local -> cloud fallback chain.
   */
  async complete(request: ChatCompletionRequest): Promise<RouterCompletionResult> {
    const startTime = Date.now();
    const attempts: ProviderAttempt[] = [];
    const targets = this.buildProviderChain(request.model);

    let failedOver = false;
    let failoverReason: string | null = null;
    let lastFailedAttempt: ProviderAttempt | null = null;

    for (const target of targets) {
      if (target.id !== 'local' && (!target.apiKey || target.apiKey.trim() === '')) {
        attempts.push({
          provider: target.id,
          endpoint: target.endpoint,
          model: target.model,
          status: 'skipped',
          latencyMs: 0,
          errorMessage: `Missing API key for cloud provider "${target.id}"`,
        });
        continue;
      }

      if (lastFailedAttempt && this.onFailover) {
        this.onFailover({
          from: lastFailedAttempt.provider,
          to: target.id,
          reason: lastFailedAttempt.errorMessage ?? 'Provider failed',
          attempt: lastFailedAttempt,
        });
      }

      const attemptResult = await this.invokeProvider(target, request);
      attempts.push(attemptResult.attempt);

      if (attemptResult.ok) {
        if (target.id !== 'local' && !this.skipLocal) {
          failedOver = true;
        }
        return {
          content: attemptResult.content,
          providerUsed: target.id,
          modelUsed: target.model,
          failedOver,
          failoverReason,
          latencyMs: Date.now() - startTime,
          attempts,
          usage: attemptResult.usage,
          rawResponse: attemptResult.rawResponse,
        };
      }

      // If caller cancelled explicitly via external signal, abort immediately without failover
      if (request.signal?.aborted) {
        throw new HybridRouterError(
          'Request aborted by caller signal.',
          attempts,
        );
      }

      if (target.id === 'local') {
        failedOver = true;
        failoverReason = attemptResult.attempt.errorMessage ?? 'Local provider failed';
      }
      lastFailedAttempt = attemptResult.attempt;
    }

    const summary = attempts
      .map((a) => `${a.provider}(${a.status}: ${a.errorMessage ?? 'ok'})`)
      .join('; ');
    throw new HybridRouterError(
      `All inference providers failed or were skipped: ${summary}`,
      attempts,
    );
  }

  /**
   * Executes a batch of OpenAI-compatible jobs using local llama.cpp RPC first,
   * failing over per job on timeout or availability issues with bounded concurrency.
   */
  async runBatch<TInput = unknown>(
    jobs: BatchJob<TInput>[],
    options: BatchOptions<TInput> = {},
  ): Promise<BatchExecutionResult<TInput>> {
    const startTime = Date.now();
    const concurrency = Math.max(1, options.concurrency ?? 4);
    const stopOnError = options.stopOnError ?? false;
    const results: BatchJobResult<TInput>[] = new Array(jobs.length);

    let nextIndex = 0;
    let shouldStop = false;

    const worker = async (): Promise<void> => {
      while (!shouldStop) {
        const currentIndex = nextIndex++;
        if (currentIndex >= jobs.length) {
          return;
        }
        const job = jobs[currentIndex];
        if (!job) {
          return;
        }

        let jobResult: BatchJobResult<TInput>;
        try {
          const result = await this.complete(job.request);
          jobResult = {
            id: job.id,
            ok: true,
            result,
            metadata: job.metadata,
          };
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          const attempts = err instanceof HybridRouterError ? err.attempts : [];
          jobResult = {
            id: job.id,
            ok: false,
            error,
            attempts,
            metadata: job.metadata,
          };
          if (stopOnError) {
            shouldStop = true;
          }
        }

        results[currentIndex] = jobResult;
        options.onJobComplete?.(jobResult, currentIndex, jobs.length);
      }
    };

    const workerCount = Math.min(concurrency, Math.max(1, jobs.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    const populated = results.filter(
      (item): item is BatchJobResult<TInput> => item !== undefined,
    );

    let succeeded = 0;
    let failed = 0;
    let localCount = 0;
    let cloudFailoverCount = 0;

    for (const item of populated) {
      if (item.ok) {
        succeeded += 1;
        if (item.result.providerUsed === 'local') {
          localCount += 1;
        } else {
          cloudFailoverCount += 1;
        }
      } else {
        failed += 1;
      }
    }

    return {
      results: populated,
      summary: {
        total: jobs.length,
        succeeded,
        failed,
        localCount,
        cloudFailoverCount,
        totalLatencyMs: Date.now() - startTime,
      },
    };
  }

  /**
   * Probes the local llama.cpp server models/health endpoint within a short timeout.
   */
  async checkLocalHealth(timeoutMs = 2000): Promise<boolean> {
    const base = this.localBaseUrl.trim().replace(/\/+$/, '');
    const modelsUrl = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchFn(modelsUrl, {
        method: 'GET',
        signal: controller.signal,
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private buildProviderChain(overrideModel?: string): ProviderTarget[] {
    const targets: ProviderTarget[] = [];

    if (!this.skipLocal) {
      targets.push({
        id: 'local',
        endpoint: buildChatCompletionsUrl(this.localBaseUrl),
        apiKey: this.localApiKey,
        model: overrideModel ?? this.localModel,
        timeoutMs: this.localTimeoutMs,
      });
    }

    for (const cloudId of this.cloudOrder) {
      if (cloudId === 'groq') {
        targets.push({
          id: 'groq',
          endpoint: buildChatCompletionsUrl(this.groqConfig.baseUrl),
          apiKey: this.groqConfig.apiKey,
          model: this.groqConfig.model,
          timeoutMs: this.cloudTimeoutMs,
        });
      } else {
        targets.push({
          id: 'deepinfra',
          endpoint: buildChatCompletionsUrl(this.deepinfraConfig.baseUrl),
          apiKey: this.deepinfraConfig.apiKey,
          model: this.deepinfraConfig.model,
          timeoutMs: this.cloudTimeoutMs,
        });
      }
    }

    return targets;
  }

  private async invokeProvider(
    target: ProviderTarget,
    request: ChatCompletionRequest,
  ): Promise<
    | {
        ok: true;
        content: string;
        usage: TokenUsage | null;
        rawResponse: unknown;
        attempt: ProviderAttempt;
      }
    | {
        ok: false;
        attempt: ProviderAttempt;
      }
  > {
    const attemptStart = Date.now();
    const result = await this.sendSingleRequest(target, request, request.responseFormat);

    // Some OpenAI-compatible endpoints reject `json_schema` with HTTP 400/422;
    // transparently retry that provider once with `json_object` before failing over.
    if (
      !result.ok &&
      request.responseFormat?.type === 'json_schema' &&
      (result.httpStatus === 400 || result.httpStatus === 422)
    ) {
      const fallbackResult = await this.sendSingleRequest(target, request, {
        type: 'json_object',
      });
      if (fallbackResult.ok) {
        return {
          ok: true,
          content: fallbackResult.content,
          usage: fallbackResult.usage,
          rawResponse: fallbackResult.rawResponse,
          attempt: {
            provider: target.id,
            endpoint: target.endpoint,
            model: target.model,
            status: 'success',
            latencyMs: Date.now() - attemptStart,
            httpStatus: fallbackResult.httpStatus,
          },
        };
      }
    }

    if (result.ok) {
      return {
        ok: true,
        content: result.content,
        usage: result.usage,
        rawResponse: result.rawResponse,
        attempt: {
          provider: target.id,
          endpoint: target.endpoint,
          model: target.model,
          status: 'success',
          latencyMs: Date.now() - attemptStart,
          httpStatus: result.httpStatus,
        },
      };
    }

    return {
      ok: false,
      attempt: {
        provider: target.id,
        endpoint: target.endpoint,
        model: target.model,
        status: result.timedOut ? 'timeout' : 'error',
        latencyMs: Date.now() - attemptStart,
        httpStatus: result.httpStatus,
        errorMessage: result.errorMessage,
      },
    };
  }

  private async sendSingleRequest(
    target: ProviderTarget,
    request: ChatCompletionRequest,
    responseFormat?: ResponseFormat,
  ): Promise<
    | {
        ok: true;
        content: string;
        usage: TokenUsage | null;
        rawResponse: unknown;
        httpStatus: number;
      }
    | {
        ok: false;
        timedOut: boolean;
        httpStatus?: number;
        errorMessage: string;
      }
  > {
    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = (): void => {
      controller.abort(request.signal?.reason ?? new Error('Aborted'));
    };

    if (request.signal) {
      if (request.signal.aborted) {
        return {
          ok: false,
          timedOut: false,
          errorMessage: 'Aborted by caller signal',
        };
      }
      request.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      controller.abort(new RouterTimeoutError(target.id, target.timeoutMs));
    }, target.timeoutMs);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (target.apiKey && target.apiKey.trim() !== '') {
        headers.Authorization = `Bearer ${target.apiKey}`;
      }

      const body: Record<string, unknown> = {
        model: target.model,
        messages: request.messages,
        temperature: request.temperature ?? this.defaultTemperature,
      };
      if (request.maxTokens !== undefined) {
        body.max_tokens = request.maxTokens;
      }
      if (request.seed !== undefined) {
        body.seed = request.seed;
      }
      if (responseFormat !== undefined) {
        body.response_format = responseFormat;
      }

      const response = await this.fetchFn(target.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        return {
          ok: false,
          timedOut: false,
          httpStatus: response.status,
          errorMessage: `HTTP ${response.status} from ${target.id}${errorText ? `: ${errorText.slice(0, 240)}` : ''}`,
        };
      }

      const payload = (await response.json()) as unknown;
      const { content, usage } = extractCompletionContent(payload);
      return {
        ok: true,
        content,
        usage,
        rawResponse: payload,
        httpStatus: response.status,
      };
    } catch (err) {
      if (timedOut || err instanceof RouterTimeoutError) {
        return {
          ok: false,
          timedOut: true,
          errorMessage: `Local/provider timeout exceeded (${target.timeoutMs}ms)`,
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        timedOut: false,
        errorMessage: message,
      };
    } finally {
      clearTimeout(timeoutHandle);
      request.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
