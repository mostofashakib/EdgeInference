import { residentModels, type AppConfig } from "../config/AppConfig.js";
import { BearerTokenAuthenticator, type ConfiguredKey } from "../infrastructure/auth/BearerTokenAuthenticator.js";
import { CloudflareAccessValidator } from "../infrastructure/auth/CloudflareAccessValidator.js";
import { SystemClock } from "../infrastructure/observability/SystemClock.js";
import { StructuredMetricsRecorder } from "../infrastructure/observability/StructuredMetricsRecorder.js";
import { SharpImageProcessor } from "../infrastructure/images/SharpImageProcessor.js";
import { OllamaInferenceClient, toOllamaKeepAlive } from "../infrastructure/ollama/OllamaInferenceClient.js";
import { ModelSwapInferenceClient, OllamaModelLoader } from "../infrastructure/ollama/ModelSwapInferenceClient.js";
import { keepAliveToMs } from "../domain/utils/keepAlive.js";
import { SqliteQuotaRepository } from "../infrastructure/persistence/SqliteQuotaRepository.js";
import { SemaphoreAdmissionController } from "../infrastructure/concurrency/SemaphoreAdmissionController.js";
import type {
  InferenceClient,
  ApiKeyAuthenticator,
  AccessValidator,
  QuotaRepository,
  AdmissionController,
  ImageProcessor,
  Clock,
  MetricsRecorder
} from "../domain/interfaces/index.js";
import type { AppDependencies } from "../app.js";

export interface DependencyOverrides {
  authenticator?: ApiKeyAuthenticator | undefined;
  accessValidator?: AccessValidator | undefined;
  inferenceClient?: InferenceClient | undefined;
  quotaRepository?: QuotaRepository | undefined;
  admissionController?: AdmissionController | undefined;
  imageProcessor?: ImageProcessor | undefined;
  clock?: Clock | undefined;
  metricsRecorder?: MetricsRecorder | undefined;
}

/**
 * Composition root creating the production dependency graph.
 */
export function createDependencies(
  config: AppConfig,
  overrides: DependencyOverrides = {}
): AppDependencies {
  const keys: ConfiguredKey[] = [
    { keyId: "owner-primary", secret: config.primaryApiKey, role: "owner" }
  ];
  if (config.secondaryApiKey) {
    keys.push({ keyId: "owner-secondary", secret: config.secondaryApiKey, role: "owner" });
  }
  if (config.guestApiKeys && config.guestApiKeys.length > 0) {
    config.guestApiKeys.forEach((guestSecret, idx) => {
      keys.push({ keyId: `guest-${idx + 1}`, secret: guestSecret, role: "guest" });
    });
  }

  const authenticator = overrides.authenticator ?? new BearerTokenAuthenticator(keys);

  let accessValidator: AccessValidator | undefined = overrides.accessValidator;
  if (!accessValidator && config.cfAccessEnabled) {
    const tokens = [];
    if (config.cfAccessClientId && config.cfAccessClientSecret) {
      tokens.push({
        clientId: config.cfAccessClientId,
        clientSecret: config.cfAccessClientSecret
      });
    }
    accessValidator = new CloudflareAccessValidator({
      enabled: true,
      serviceTokens: tokens
    });
  }

  const clock = overrides.clock ?? new SystemClock();
  const metricsRecorder = overrides.metricsRecorder ?? new StructuredMetricsRecorder();
  const imageProcessor = overrides.imageProcessor ?? new SharpImageProcessor({
    maxBytes: config.maxImageBytes,
    maxMegapixels: config.maxImageMegapixels,
    allowedFormats: ["jpeg", "png", "webp"]
  });
  const inferenceClient = overrides.inferenceClient ?? new ModelSwapInferenceClient(
    new OllamaInferenceClient({
      baseUrl: config.ollamaBaseUrl,
      sidecarKeepAlive: config.ollamaKeepAliveSidecar,
      heavyKeepAlive: config.ollamaKeepAliveHeavy,
      warmModels: residentModels(config),
      defaultNumCtx: config.ollamaDefaultNumCtx
    }),
    new OllamaModelLoader(config.ollamaBaseUrl, toOllamaKeepAlive(config.ollamaKeepAliveSidecar)),
    {
      pinnedModels: config.ollamaPinnedModels,
      defaultModel: config.defaultModel,
      idleMs: keepAliveToMs(config.ollamaKeepAliveHeavy)
    }
  );
  const quotaRepository = overrides.quotaRepository ?? new SqliteQuotaRepository(config.databasePath);
  const admissionController = overrides.admissionController ?? new SemaphoreAdmissionController({
    maxActive: config.maxActiveInference,
    maxQueue: config.maxQueueCapacity
  });

  return {
    config,
    authenticator,
    accessValidator,
    inferenceClient,
    quotaRepository,
    admissionController,
    imageProcessor,
    clock,
    metricsRecorder
  };
}
