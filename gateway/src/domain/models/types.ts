export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | ChatMessageContentPart[];
}

export type ChatMessageContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface InferenceRequest {
  model?: string | undefined;
  messages: ChatMessage[];
  stream?: boolean | undefined;
  temperature?: number | undefined;
  maxTokens?: number | undefined;
  /** Total tokens the model may hold: prompt, reasoning and answer together. */
  numCtx?: number | undefined;
}

export interface InferenceResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: "assistant";
      content: string;
      reasoning?: string | undefined;
    };
    finish_reason: "stop" | "length" | "abort";
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  } | undefined;
}

export interface InferenceChunkChoice {
  index: number;
  delta: {
    role?: "assistant" | undefined;
    content?: string | undefined;
    reasoning?: string | undefined;
  };
  finish_reason: "stop" | "length" | "abort" | null;
}

export interface InferenceEvent {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: InferenceChunkChoice[];
}

export type ClientRole = "owner" | "guest";

export type AuthenticationResult =
  | { authenticated: true; keyId: string; role?: ClientRole | undefined }
  | { authenticated: false; reason: string };

export interface QuotaReservation {
  granted: boolean;
  remaining: number;
  limit: number;
  resetAt: Date;
}

export interface InferenceLease {
  leaseId: string;
  acquiredAt: Date;
  release(): Promise<void>;
}

export interface ImageInput {
  buffer: Buffer;
  mimeType: string;
}

export interface NormalizedImage {
  buffer: Buffer;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  width: number;
  height: number;
  bytes: number;
}

export interface RequestMetric {
  requestId: string;
  keyId?: string | undefined;
  model: string;
  statusCode: number;
  durationMs: number;
  ttftMs?: number | undefined;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  imageCount: number;
  stream: boolean;
  error?: string | undefined;
}
