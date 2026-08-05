import { createHmac, timingSafeEqual } from 'crypto';
import express, { type Request, type Response } from 'express';
import type { Config } from '../config.js';
import type { Pipeline } from '../pipeline.js';
import type { SentryEvent } from '../types.js';
import { registerFeedbackRoutes } from '../delivery/feedback.js';
import type { FeedbackHandlerOptions, RawBodyRequest } from '../delivery/feedback.js';

export function createWebhookServer(
  config: Config,
  pipeline: Pipeline,
  feedbackOptions?: Omit<FeedbackHandlerOptions, 'autoResolveOnMerge' | 'webhookSecret'>,
): express.Express {
  const app = express();
  app.use(
    express.json({
      limit: '1mb',
      // Keep the raw bytes: GitHub's HMAC is over the exact payload, and
      // re-serializing the parsed body would not reproduce it.
      verify: (req, _res, buf: Buffer) => {
        (req as RawBodyRequest).rawBody = buf;
      },
    }),
  );

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.post('/webhook/sentry', (req: Request, res: Response) => {
    const signature = req.headers['sentry-hook-signature'];
    if (typeof signature !== 'string') {
      res.status(401).json({ error: 'Missing sentry-hook-signature header' });
      return;
    }

    if (!verifySignature(req.body as string, signature, config.sentry.webhookSecret)) {
      res.status(401).json({ error: 'Invalid webhook signature' });
      return;
    }

    const resource = req.headers['sentry-hook-resource'];
    if (resource !== 'event_alert' && resource !== 'issue') {
      // Acknowledge but ignore non-event webhooks
      res.status(200).json({ received: true, processed: false });
      return;
    }

    const event = parseSentryWebhookPayload(req.body);
    if (!event) {
      res.status(200).json({ received: true, processed: false, reason: 'unparseable' });
      return;
    }

    if (!config.sentry.environments.includes(event.environment)) {
      res.status(200).json({ received: true, processed: false, reason: 'environment_filtered' });
      return;
    }

    // Fire-and-forget — respond immediately to Sentry
    void pipeline.processEvent(event).catch((err: unknown) => {
      console.error('[webhook] Pipeline error:', err);
    });

    res.status(200).json({ received: true, processed: true });
  });

  if (feedbackOptions) {
    // Fail closed: an unverified feedback route lets anyone forge a "PR merged"
    // event and resolve arbitrary Sentry issues, so no secret means no route.
    if (config.github.webhookSecret) {
      registerFeedbackRoutes(app, {
        ...feedbackOptions,
        autoResolveOnMerge: config.feedback.autoResolveOnMerge,
        webhookSecret: config.github.webhookSecret,
      });
    } else {
      console.warn('[webhook] github.webhookSecret is not set — the PR feedback route is disabled');
    }
  }

  return app;
}

export function verifySignature(body: unknown, signature: string, secret: string): boolean {
  const bodyStr = typeof body === 'string' ? body : JSON.stringify(body);
  const expected = createHmac('sha256', secret).update(bodyStr, 'utf-8').digest('hex');
  try {
    return timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

interface RawFrame {
  filename?: string | null;
  function?: string | null;
  lineno?: number | null;
  colno?: number | null;
  context_line?: string | null;
  in_app?: boolean;
  module?: string | null;
}

interface RawBreadcrumb {
  type?: string;
  category?: string;
  message?: string;
  timestamp?: string;
  level?: string;
}

interface RawEvent {
  event_id?: string;
  id?: string;
  groupID?: string;
  issue?: { id?: string };
  project?: string;
  environment?: string;
  level?: string;
  message?: string;
  title?: string;
  culprit?: string;
  transaction?: string;
  timestamp?: string;
  release?: string | null;
  tags?: Array<[string, string]> | { environment?: string };
  exception?: {
    values?: Array<{ type?: string; value?: string; stacktrace?: { frames?: RawFrame[] } }>;
  };
  breadcrumbs?: { values?: RawBreadcrumb[] };
}

interface RawPayload {
  data?: {
    event?: RawEvent;
    issue?: { id?: string };
    project?: { slug?: string };
  };
}

function parseSentryWebhookPayload(payload: unknown): SentryEvent | null {
  try {
    const typed = payload as RawPayload | undefined;
    // Sentry sends either event_alert or issue webhook formats
    const data = typed?.data?.event ?? (typed?.data as RawEvent | undefined);
    if (!data) return null;

    return normalizeSentryEvent(data, typed);
  } catch {
    return null;
  }
}

function normalizeSentryEvent(event: RawEvent, payload: RawPayload | undefined): SentryEvent {
  const tagPairs = Array.isArray(event.tags) ? event.tags : [];
  const tagObject = Array.isArray(event.tags) ? undefined : event.tags;

  const issueId = String(event.issue?.id ?? payload?.data?.issue?.id ?? event.groupID ?? '');
  const environment = String(event.environment ?? tagObject?.environment ?? 'unknown');

  const exceptions = event.exception?.values ?? [];
  const frames = exceptions
    .flatMap((ex) => ex.stacktrace?.frames ?? [])
    .map((f) => ({
      filename: f.filename ?? null,
      function: f.function ?? null,
      lineNo: f.lineno ?? null,
      colNo: f.colno ?? null,
      context: f.context_line
        ? ([[f.lineno ?? 0, String(f.context_line)]] as Array<[number, string]>)
        : ([] as Array<[number, string]>),
      inApp: Boolean(f.in_app),
      module: f.module ?? null,
    }));

  return {
    id: String(event.event_id ?? event.id ?? ''),
    issueId,
    projectSlug: String(event.project ?? payload?.data?.project?.slug ?? ''),
    environment,
    errorType: String(exceptions[0]?.type ?? event.level ?? 'error'),
    message: String(exceptions[0]?.value ?? event.message ?? event.title ?? ''),
    culprit: String(event.culprit ?? event.transaction ?? ''),
    timestamp: String(event.timestamp ?? new Date().toISOString()),
    stackTrace: frames,
    tags: Object.fromEntries(tagPairs),
    breadcrumbs: (event.breadcrumbs?.values ?? []).map((b) => ({
      type: b.type ?? 'default',
      category: b.category ?? '',
      message: b.message ?? '',
      timestamp: b.timestamp ?? '',
      level: b.level ?? 'info',
    })),
    release: event.release ?? null,
  };
}
