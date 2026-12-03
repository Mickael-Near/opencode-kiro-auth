import { z } from 'zod'

/**
 * Kiro effort levels control thinking/reasoning depth.
 * - low: minimal reasoning
 * - medium: balanced (default when thinking enabled)
 * - high: deeper reasoning
 * - xhigh: extended reasoning (not accepted by every model)
 * - max: maximum reasoning depth (up to 128k thinking tokens on the deepest models)
 *
 * The order is load-bearing: model-catalog.ts sorts each model's effort ladder by
 * it, and effort.ts reads the last entry as the deepest level a model accepts.
 */
export const EffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max'])
export type Effort = z.infer<typeof EffortSchema>

/** Every effort level, lowest to highest reasoning depth. */
export const EFFORT_LEVELS: readonly Effort[] = EffortSchema.options

export const RegionSchema = z.enum([
  'us-east-1',
  'us-east-2',
  'us-west-1',
  'us-west-2',
  'af-south-1',
  'ap-east-1',
  'ap-south-2',
  'ap-southeast-3',
  'ap-southeast-5',
  'ap-southeast-4',
  'ap-south-1',
  'ap-southeast-6',
  'ap-northeast-3',
  'ap-northeast-2',
  'ap-southeast-1',
  'ap-southeast-2',
  'ap-east-2',
  'ap-southeast-7',
  'ap-northeast-1',
  'ca-central-1',
  'ca-west-1',
  'eu-central-1',
  'eu-west-1',
  'eu-west-2',
  'eu-south-1',
  'eu-west-3',
  'eu-south-2',
  'eu-north-1',
  'eu-central-2',
  'il-central-1',
  'mx-central-1',
  'me-south-1',
  'me-central-1',
  'sa-east-1'
])

export const KiroConfigSchema = z.object({
  $schema: z.string().optional(),

  idc_start_url: z.string().url().optional(),
  idc_region: RegionSchema.optional(),
  idc_profile_arn: z.string().optional(),

  default_region: RegionSchema.default('us-east-1'),

  rate_limit_retry_delay_ms: z.number().min(1000).max(60000).default(5000),

  rate_limit_max_retries: z.number().min(0).max(10).default(3),

  max_request_iterations: z.number().min(5).max(1000).default(20),

  request_timeout_ms: z.number().min(30000).max(600000).default(120000),

  /**
   * How long a Kiro stream may go without a single event before the plugin
   * aborts it. A cut upstream connection otherwise leaves OpenCode waiting
   * forever because the SDK treats a severed stream as a clean end.
   */
  stream_idle_timeout_ms: z.number().int().min(10000).max(600000).default(120000),

  token_expiry_buffer_ms: z.number().min(30000).max(300000).default(300000),

  usage_sync_max_retries: z.number().min(0).max(5).default(3),

  auth_server_port_start: z.number().min(1024).max(65535).default(19847),

  auth_server_port_range: z.number().min(1).max(100).default(10),

  usage_tracking_enabled: z.boolean().default(true),
  auto_sync_kiro_cli: z.boolean().default(true),
  enable_log_api_request: z.boolean().default(false),

  /**
   * How many recent user turns keep their images in the replayed history.
   * Zero keeps all images; 1 keeps only the current turn, 2 the current and
   * previous turn, and so on. Dropped images are replaced by a text note.
   */
  history_image_turns: z.number().int().min(0).max(100).default(0),

  /**
   * How many recent user turns keep their documents in the replayed history.
   * Zero keeps all documents; 1 keeps only the current turn, 2 the current and
   * previous turn, and so on. Dropped documents are replaced by a text note.
   *
   * PDFs are large, so a low value cuts input credits on long document sessions.
   */
  history_document_turns: z.number().int().min(0).max(100).default(0),

  /**
   * Kiro requests allowed in flight at once. The old global serialization
   * matched single-account pacing, but stalls parallel subagents. A small
   * limit keeps concurrency while leaving the 429 retry path in control.
   */
  max_concurrent_requests: z.number().int().min(1).max(10).default(2),

  /**
   * Default effort level for thinking models. Controls reasoning depth.
   * When set, this overrides the automatic budget-based mapping.
   * Values: 'low', 'medium', 'high', 'xhigh', 'max'. A level the model rejects
   * is clamped to the deepest one it accepts.
   */
  effort: EffortSchema.optional(),

  /**
   * Enable automatic effort mapping from OpenCode's thinking budget.
   * When true (default), maps budget ranges to effort levels.
   * When false, only uses explicit effort config or falls back to 'medium'.
   */
  auto_effort_mapping: z.boolean().default(true),

  // Expose Kiro's server-side web search as a `kiro_web_search` tool. Kiro runs
  // the search on its own infrastructure (billed as Kiro credits) and returns
  // structured results. Requires a Pro account (profileArn); on free Builder ID
  // accounts the tool is not registered. Disable to avoid overlap with other
  // search tools/MCP servers.
  web_search_enabled: z.boolean().default(true)
})

export type KiroConfig = z.infer<typeof KiroConfigSchema>

export const DEFAULT_CONFIG: KiroConfig = {
  default_region: 'us-east-1',
  rate_limit_retry_delay_ms: 5000,
  rate_limit_max_retries: 3,
  max_request_iterations: 20,
  request_timeout_ms: 120000,
  stream_idle_timeout_ms: 120000,
  token_expiry_buffer_ms: 300000,
  usage_sync_max_retries: 3,
  auth_server_port_start: 19847,
  auth_server_port_range: 10,
  usage_tracking_enabled: true,
  auto_sync_kiro_cli: true,
  enable_log_api_request: false,
  history_image_turns: 0,
  history_document_turns: 0,
  max_concurrent_requests: 2,
  auto_effort_mapping: true,
  web_search_enabled: true
}
