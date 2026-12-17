import type { OperationContext } from '../contracts/raw.js';
import type { LocalAIProviderStatus, SafeFrameView } from '../contracts/types.js';

export interface LocalAISummarizeRequest {
  schema_version: '1';
  template_version: 'ui-summary-v1';
  task: 'ui_summary' | 'summarize';
  max_tokens: number;
  safe_frame: SafeFrameView;
  candidate_keys: readonly string[];
  /**
   * 可安全展示给模型的候选映射：键→标签/角色。candidate_key 是带盐哈希，
   * 模型只有拿到该映射才能可靠地输出合法候选，而不是猜测不透明键名。
   */
  candidate_offers?: readonly { candidate_key: string; label: string; role: string }[];
  signal: AbortSignal;
}

export interface LocalAIProviderResponse {
  raw_json: string;
  model_id: string;
  model_version: string;
  latency_ms: number;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** Optional vision/OCR request used only when no SafeTree is usable. */
export interface LocalAIVisionRequest {
  schema_version: '1';
  template_version: 'ui-ocr-v1';
  task: 'ocr';
  max_tokens: number;
  vision_model: string;
  image_mime: string;
  /** Base64 of the already-redacted safe image artifact (never raw pixels). */
  image_base64: string;
  signal: AbortSignal;
}

export interface LocalAIPort {
  getStatus(ctx: OperationContext): Promise<LocalAIProviderStatus>;
  summarize(req: LocalAISummarizeRequest, ctx: OperationContext): Promise<LocalAIProviderResponse>;
  /** Optional OpenAI-compatible vision/OCR route; absent ports fail closed for no-structure summaries. */
  extractText?(req: LocalAIVisionRequest, ctx: OperationContext): Promise<LocalAIProviderResponse>;
  unload(ctx: OperationContext): Promise<void>;
  dispose(): Promise<void>;
  probe?(ctx: OperationContext): Promise<LocalAIProviderStatus>;
}
