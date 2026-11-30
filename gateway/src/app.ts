import fastify, { type FastifyInstance } from "fastify";
import type { AppConfig } from "./config/AppConfig.js";
import type {
  InferenceClient,
  ApiKeyAuthenticator,
  AccessValidator,
  QuotaRepository,
  AdmissionController,
  ImageProcessor,
  Clock,
  MetricsRecorder
} from "./domain/interfaces/index.js";
import { QuotaService } from "./application/QuotaService.js";
import { InferenceService } from "./application/InferenceService.js";
import { ChatCompletionController } from "./http/controllers/ChatCompletionController.js";
import { DomainError, PayloadTooLargeError } from "./domain/errors/index.js";
import { formatOriginMetadata, type OriginDetectionResult } from "./application/OriginDetector.js";
import { OllamaModelCatalog } from "./infrastructure/ollama/OllamaModelCatalog.js";
import { createRequestSecurityGate } from "./http/middleware/requestSecurityGate.js";

declare module "fastify" {
  interface FastifyRequest {
    originInfo?: OriginDetectionResult;
  }
}

export interface AppDependencies {
  config: AppConfig;
  authenticator: ApiKeyAuthenticator;
  accessValidator?: AccessValidator | undefined;
  inferenceClient: InferenceClient;
  quotaRepository: QuotaRepository;
  admissionController: AdmissionController;
  imageProcessor: ImageProcessor;
  clock: Clock;
  metricsRecorder: MetricsRecorder;
}

export function createApp(deps: AppDependencies): FastifyInstance {
  const app = fastify({
    bodyLimit: deps.config.maxBodyBytes,
    logger: {
      level: deps.config.nodeEnv === "test" ? "silent" : "info",
      redact: {
        paths: [
          "req.headers.authorization",
          "req.headers['authorization']",
          "req.headers['cf-access-client-secret']",
          "req.headers['cf-access-client-id']",
          "req.headers['x-signature']",
          "req.headers['x-signature-256']",
          "req.headers['x-hashed-token']",
          "req.headers.cookie",
          "*.apiSecret",
          "*.secret",
          "*.key"
        ],
        censor: "[REDACTED]"
      }
    }
  });

  // Construct application services via manual dependency injection
  const quotaService = new QuotaService(
    deps.quotaRepository,
    deps.clock,
    deps.config.dailyRequestQuota,
    deps.config.guestDailyQuota,
    deps.config.guestRateLimitPerMinute
  );

  const inferenceService = new InferenceService(
    deps.inferenceClient,
    quotaService,
    deps.admissionController,
    deps.imageProcessor,
    deps.metricsRecorder,
    {
      allowedModels: deps.config.hasExplicitAllowedModels ? deps.config.allowedModels : undefined,
      defaultModel: deps.config.defaultModel,
      maxPromptChars: deps.config.maxPromptChars,
      maxOutputTokens: deps.config.maxOutputTokens,
      maxNumCtx: deps.config.ollamaMaxNumCtx
    }
  );

  const controller = new ChatCompletionController(inferenceService);
  const modelCatalog = new OllamaModelCatalog(
    deps.config.ollamaBaseUrl,
    deps.config.allowedModels
  );

  // Global error handler: maps DomainError to OpenAI-compatible error schema
  app.setErrorHandler((error: unknown, _request, reply) => {
    if (error instanceof DomainError) {
      return reply.status(error.statusCode).send(error.toResponseJson());
    }

    if (
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      (error as { statusCode: unknown }).statusCode === 413
    ) {
      const payloadErr = new PayloadTooLargeError("Request body exceeds maximum size limit.");
      return reply.status(413).send(payloadErr.toResponseJson());
    }

    // Default unhandled error (sanitized, zero secret leakage)
    return reply.status(500).send({
      error: {
        message: "An internal server error occurred.",
        type: "server_error",
        param: null,
        code: "internal_error"
      }
    });
  });

  // Mandatory Early Security & Origin Gate (onRequest lifecycle)
  app.addHook("onRequest", createRequestSecurityGate({
    authenticator: deps.authenticator,
    accessValidator: deps.accessValidator,
    cfAccessBypassLocalHost: deps.config.cfAccessBypassLocalHost,
    clock: deps.clock
  }));

  // Root service status endpoint
  app.get("/", async (request, reply) => {
    return reply.status(200).send({
      service: "EdgeInference",
      status: "online",
      ...formatOriginMetadata(request.originInfo),
      timestamp: deps.clock.now().toISOString(),
      models: deps.config.allowedModels
    });
  });

  // Health endpoint
  app.get("/health", async (request, reply) => {
    const models = await modelCatalog.listModelNames();
    return reply.status(200).send({
      status: "healthy",
      ...formatOriginMetadata(request.originInfo),
      timestamp: deps.clock.now().toISOString(),
      models
    });
  });

  // OpenAI-Compatible Models Endpoint
  app.get("/v1/models", async (_request, reply) => {
    const catalog = await modelCatalog.listOpenAiModels();
    return reply.status(200).send(catalog);
  });

  // OpenAI-Compatible Chat Completions Endpoint
  app.post("/v1/chat/completions", async (request, reply) => {
    await controller.handle(request, reply);
  });

  return app;
}
