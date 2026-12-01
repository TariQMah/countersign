import { z } from 'zod';

export const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'max'] as const;
export const ACTION_TYPES = [
  'merge',
  'deploy',
  'email_send',
  'ad_campaign_create',
  'ad_campaign_pause',
  'ad_budget_raise',
  'post_owned_channel',
  'refund',
  'data_delete',
  'schema_migration',
  'recurring_cost',
  'pricing_change',
  'legal_terms',
] as const;
export const VISIBILITIES = ['internal', 'customer', 'public'] as const;
export const DATA_CLASSES = ['none', 'reddit', 'personal'] as const;

export const effort = z.enum(EFFORTS);
export const actionType = z.enum(ACTION_TYPES);
export type Effort = z.infer<typeof effort>;
export type ActionType = z.infer<typeof actionType>;
export type Visibility = (typeof VISIBILITIES)[number];
export type DataClass = (typeof DATA_CLASSES)[number];

const int = z.number().int();
const nonNeg = int.nonnegative();
const pos = int.positive();
const share = z.number().min(0).max(1);
const modelStep = z.object({ model: z.string().min(1), effort }).strict();

// 7.1 config/platform.yaml
export const platformSchema = z
  .object({
    dispatch_interval_seconds: pos,
    max_concurrent_runs: pos,
    requeue_delay_minutes: nonNeg,
    max_requeues: nonNeg,
    recover_stale_minutes: pos,
    max_recoveries: nonNeg,
    max_revisions: nonNeg,
    check_timeout_seconds: pos,
    review_max_chars: pos,
    approval_expiry_days: pos,
    proposal_expiry_days: pos,
    backup_retention_days: pos,
    notes_max_lines: pos,
    ask_max_per_run: nonNeg,
    fanout: z
      .object({
        pilot_size: pos,
        concurrency: pos,
        sample_size: pos,
        sample_size_sensitive: pos,
        max_reruns: nonNeg,
        max_items: pos,
        max_failed_share: share,
        default_worker_escalation: z.array(modelStep).min(1),
      })
      .strict(),
    warehouse: z
      .object({
        search_max_results: pos,
        search_min_score: share,
        call_timeout_seconds: pos,
        call_output_max_chars: pos,
        quarantine_window: pos,
        quarantine_min_calls: pos,
        quarantine_fail_share: share,
        stable_after_ok_calls: pos,
        archive_after_days: pos,
        duplicate_score: share,
        candidate_uses_to_contribute: pos,
      })
      .strict(),
    email: z
      .object({ human_above_7d: nonNeg, rate_per_second: pos, max_fail_share: share })
      .strict(),
  })
  .strict();
export type PlatformConfig = z.infer<typeof platformSchema>;

// 7.2 config/businesses/<business>/business.yaml
export const businessSchema = z
  .object({
    slug: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
    name: z.string().min(1),
    timezone: z.string().refine(
      (tz) => {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: tz });
          return true;
        } catch {
          return false;
        }
      },
      { message: 'not an IANA timezone name' },
    ),
    goal: z.string().min(1),
    product_one_liner: z.string().min(1),
    digest_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    landing_url: z
      .string()
      .url()
      .refine((u) => !u.endsWith('/'), { message: 'no trailing slash' }),
    allowed_domains: z.array(z.string().min(1)),
    d1_database_id: z.string(),
    deposit_url: z.string().url().nullable(),
    audit_tuning_monthly_cap_musd: nonNeg,
    pricing_question: z
      .object({ text: z.string().min(1), options: z.array(z.string().min(1)).min(1) })
      .strict(),
  })
  .strict();
export type BusinessConfig = z.infer<typeof businessSchema>;

// 7.3 config/businesses/<business>/repos.yaml
export const repoSchema = z
  .object({
    // HTTPS form. file:// is accepted for local test repositories only.
    git_url: z
      .string()
      .regex(/^(https:\/\/[^\s]+\.git|file:\/\/\/[^\s]+)$/, 'git_url must be an HTTPS .git URL'),
    default_branch: z.string().min(1),
    install_command: z.string().min(1),
    test_command: z.string().min(1),
    lint_command: z.string().min(1),
    deploy_command: z.string().min(1).nullable(),
    migration_globs: z.array(z.string()).default([]),
    pii_allow_globs: z.array(z.string()).default([]),
    allowed_paths: z.array(z.string()).nullable().default(null),
  })
  .strict();
export const reposSchema = z.record(z.string().regex(/^[a-z][a-z0-9_-]*$/), repoSchema);
export type RepoConfig = z.infer<typeof repoSchema>;
export type ReposConfig = z.infer<typeof reposSchema>;

// 7.5 config/seats.yaml
export const seatSchema = z
  .object({
    vendor: z.string().min(1),
    command: z.array(z.string()).min(1),
    prompt_via: z.literal('stdin'),
    efforts: z.array(effort).min(1),
    cap_patterns: z.array(z.string()).default([]),
    timeout_seconds: pos,
    mcp_args: z.array(z.string()).default([]),
  })
  .strict();
export const seatsSchema = z.record(z.string().regex(/^[a-z][a-z0-9_-]*$/), seatSchema);
export type SeatConfig = z.infer<typeof seatSchema>;
export type SeatsConfig = z.infer<typeof seatsSchema>;

// config/tiers.yaml
export const tiersSchema = z
  .object({
    always_owner: z.array(actionType),
    tier1_actions: z.array(actionType),
    tier0_max_musd: nonNeg,
    start_act_then_report: z.array(actionType),
    clean_approvals_to_earn: pos,
  })
  .strict();
export type TiersConfig = z.infer<typeof tiersSchema>;

// 7.7 config/agents/<agent>/models.yaml
const callSchema = z
  .object({ max_output_tokens: pos, escalation: z.array(modelStep).min(1) })
  .strict();
const seatStep = z.object({ seat: z.string().min(1), effort }).strict();
export const ticketTypeSchema = z
  .object({
    kind: z.enum(['seat_loop', 'workflow']),
    visibility: z.enum(VISIBILITIES),
    action_types: z.array(actionType).default([]),
    human_posts: z.boolean().default(false),
    data_class: z.enum(DATA_CLASSES).default('none'),
    deferrable: z.boolean().default(false),
    on_fail: z.enum(['escalate', 'cancel']).default('escalate'),
    off_peak_only: z.boolean().default(false),
    sensitive: z.boolean().default(false),
    max_steps: pos,
    max_tokens: pos,
    checks: z.array(z.string()).default([]),
    check_params: z.record(z.string(), z.unknown()).default({}),
    calls: z.record(z.string(), callSchema).optional(),
    escalation: z.array(seatStep).optional(),
  })
  .strict()
  .superRefine((t, ctx) => {
    if (t.kind === 'seat_loop' && !t.escalation)
      ctx.addIssue({
        code: 'custom',
        path: ['escalation'],
        message: 'seat_loop types need an escalation list',
      });
    if (t.kind === 'seat_loop' && t.calls)
      ctx.addIssue({ code: 'custom', path: ['calls'], message: 'seat_loop types have no calls' });
    if (t.kind === 'workflow' && t.escalation)
      ctx.addIssue({ code: 'custom', path: ['escalation'], message: 'workflow types use calls' });
  });
export const agentModelsSchema = z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), ticketTypeSchema);
export type TicketTypeConfig = z.infer<typeof ticketTypeSchema>;

// 7.4 config/models.catalog.yaml
const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
export const catalogModelSchema = z
  .object({
    vendor: z.string().min(1),
    openrouter_model: z.string().min(1),
    provider_pin: z.string().min(1),
    in: nonNeg,
    cached: nonNeg,
    out: nonNeg,
    trains_on_inputs: z.boolean(),
    china_hosted: z.boolean(),
    long_prompt: z
      .object({ threshold_tokens: pos, in: nonNeg, cached: nonNeg, out: nonNeg })
      .strict()
      .optional(),
    peak: z
      .object({
        multiplier: z.number().positive(),
        days: z.array(int.min(1).max(7)).min(1),
        windows_utc: z
          .array(
            z.string().refine((w) => {
              const [a, b] = w.split('-');
              return hhmm.test(a ?? '') && hhmm.test(b ?? '');
            }, 'window must look like 01:00-04:00'),
          )
          .min(1),
      })
      .strict()
      .optional(),
  })
  .strict();
export const catalogSchema = z
  .object({
    models: z.record(z.string().regex(/^[a-z0-9][a-z0-9.-]*$/), catalogModelSchema),
    roles: z
      .object({
        l1_order: z.array(z.string()).min(1),
        l1_effort: effort,
        l2_model: z.string(),
        l2_effort: effort,
        l3_order: z.array(z.string()).min(1),
        l3_effort: effort,
        premortem_effort: effort,
      })
      .strict(),
  })
  .strict();
export type CatalogModel = z.infer<typeof catalogModelSchema>;
export type Catalog = z.infer<typeof catalogSchema>;

// 7.8 config/agents/<agent>/tools.yaml
export const toolsSchema = z
  .object({
    ask: z
      .object({ model: z.string(), effort, knowledge_globs: z.array(z.string()).default([]) })
      .strict(),
  })
  .strict();
export type ToolsConfig = z.infer<typeof toolsSchema>;

/** The L0 check names. */
export const CHECK_NAMES = [
  'tests',
  'lint',
  'protected_paths',
  'secret_scan',
  'pii_scan',
  'length',
  'link_policy',
  'banned_claims',
  'sub_rules',
  'merge_fields',
  'unsubscribe',
] as const;

// config/businesses/<business>/reddit.yaml
export const redditSchema = z
  .object({
    source: z.string(),
    drafts_per_day: nonNeg,
    min_fit: int.min(0).max(5),
    fresh_hours: pos,
    pain_categories: z.array(z.string().min(1)).min(1),
    subreddits: z.record(
      z.string().regex(/^[A-Za-z0-9_]+$/),
      z
        .object({
          allow_links: z.boolean(),
          allow_product_mention: z.boolean(),
          banned_phrases: z.array(z.string()).default([]),
          rules: z.string().min(1),
        })
        .strict(),
    ),
  })
  .strict();
export type RedditConfig = z.infer<typeof redditSchema>;

// config/businesses/<business>/ads.yaml
export const adsSchema = z
  .object({
    platform: z.literal('reddit_ads'),
    account_id: z.string(),
    max_active_campaigns: pos,
    max_campaign_days: pos,
    pause_at_budget_share: z.number().gt(0).max(1),
    ctr_min_impressions: pos,
    ctr_cut_below_share_of_best: z.number().gt(0).max(1),
    cps_min_signups: pos,
    cps_cut_above_factor_of_best: z.number().gt(1),
    targeting: z
      .object({
        subreddits: z.array(z.string().regex(/^[A-Za-z0-9_]+$/)).min(1),
        countries: z.array(z.string().regex(/^[A-Z]{2}$/)).min(1),
      })
      .strict(),
  })
  .strict();
export type AdsConfig = z.infer<typeof adsSchema>;

// config/businesses/<business>/segments.yaml
export const segmentsSchema = z
  .object({
    email_from: z.string().min(3),
    segments: z.record(
      z.string().regex(/^[a-z0-9_]{1,40}$/),
      z
        .object({
          pricing_option_in: z.array(z.string().min(1)).min(1).optional(),
          signed_up_within_days: pos.optional(),
        })
        .strict(),
    ),
  })
  .strict();
export type SegmentsConfig = z.infer<typeof segmentsSchema>;

// config/audit.yaml
const modelEffort = z.object({ model: z.string().min(1), effort }).strict();
export const auditSchema = z
  .object({
    auditor: modelEffort,
    sample_runs_per_agent: pos,
    replay: z
      .object({
        default_n: pos,
        coding_n: pos,
        cheaper_share: z.number().gt(0).max(1),
        max_pass_drop_points: z.number().min(0),
      })
      .strict(),
    shadow: z
      .object({
        ticket_type: z.string().min(1),
        call: z.string().min(1),
        challenger: modelEffort,
        share_percent: int.min(0).max(100),
      })
      .strict()
      .nullable(),
    optimizer: z
      .object({
        model: z.string().min(1),
        effort,
        rounds: pos,
        minibatch: pos,
        min_tasks: pos,
        max_length_factor: z.number().gt(1),
      })
      .strict(),
    trial: z
      .object({
        share_percent: int.min(1).max(100),
        min_candidate_runs: pos,
        rollback_drop_points: z.number().min(0),
      })
      .strict(),
    owner_minutes: z
      .object({
        approval: nonNeg,
        draft_decision: nonNeg,
        objection_reply: nonNeg,
        escalation: nonNeg,
        instruction: nonNeg,
      })
      .strict(),
  })
  .strict();
export type AuditConfig = z.infer<typeof auditSchema>;
