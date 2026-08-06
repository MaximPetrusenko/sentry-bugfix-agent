import { createHmac, timingSafeEqual } from 'crypto';
import type { Octokit } from '@octokit/rest';
import type express from 'express';
import { type Request, type Response } from 'express';
import type { SentryClientInterface } from '../context/sentry-client.js';
import type { AuditLog } from '../guardrails/audit-log.js';

export interface FeedbackHandlerOptions {
  octokit: Octokit;
  sentryClient: SentryClientInterface;
  auditLog: AuditLog;
  autoResolveOnMerge: boolean;
  /** Required: this route acts on the payload, so it has to be authenticated. */
  webhookSecret: string;
}

/** Request carrying the raw body captured by express.json's verify hook. */
export interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

/**
 * Verifies GitHub's `x-hub-signature-256` over the raw request body.
 *
 * The raw bytes matter: re-serializing the parsed body would not reproduce
 * GitHub's payload byte-for-byte, so the HMAC would not match.
 */
export function verifyGitHubSignature(
  rawBody: Buffer | undefined,
  signature: unknown,
  secret: string,
): boolean {
  if (rawBody === undefined || typeof signature !== 'string') return false;

  const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  const provided = Buffer.from(signature, 'utf-8');
  const computed = Buffer.from(expected, 'utf-8');

  if (provided.length !== computed.length) return false;
  return timingSafeEqual(provided, computed);
}

interface GithubPullRequest {
  number?: number;
  html_url?: string;
  title?: string;
  merged?: boolean;
  labels?: Array<{ name: string }>;
  head?: { ref?: string };
}

/**
 * Recovers the Sentry issue id from a PR the agent opened.
 *
 * The title's `[sentry-<id>]` marker is authoritative: it is explicitly
 * delimited. The branch name packs the id and a slug with the same `-`
 * separator, so an id containing a hyphen cannot be split back out of it — that
 * fallback exists only for PRs opened before the title marker was relied on.
 */
export function extractSentryIssueId(pr: {
  title?: string;
  head?: { ref?: string };
}): string | undefined {
  const fromTitle = /\[sentry-(.+?)\]\s*$/.exec(pr.title ?? '');
  if (fromTitle?.[1]) return fromTitle[1];

  return /^fix\/([^-]+)-/.exec(pr.head?.ref ?? '')?.[1];
}

interface GithubPrPayload {
  action?: string;
  pull_request?: GithubPullRequest;
}

/**
 * Register GitHub webhook handler routes for PR merge/close events.
 * Mount this on the same express app as the Sentry webhook.
 */
export function registerFeedbackRoutes(
  app: express.Express,
  options: FeedbackHandlerOptions,
): void {
  app.post('/webhook/github', (req: Request, res: Response) => {
    if (
      !verifyGitHubSignature(
        (req as RawBodyRequest).rawBody,
        req.headers['x-hub-signature-256'],
        options.webhookSecret,
      )
    ) {
      res.status(401).json({ error: 'Invalid webhook signature' });
      return;
    }

    const event = req.headers['x-github-event'];
    if (event !== 'pull_request') {
      res.status(200).json({ received: true, processed: false });
      return;
    }

    const payload = req.body as GithubPrPayload | undefined;
    const action = payload?.action ?? '';
    const pr = payload?.pull_request;
    const labels = (pr?.labels ?? []).map((l) => l.name);

    if (!labels.includes('agent-fix')) {
      res.status(200).json({ received: true, processed: false, reason: 'not an agent-fix PR' });
      return;
    }

    void handlePrEvent(action, pr, options).catch((err) => {
      console.error('[feedback] Error handling PR event:', err);
    });

    res.status(200).json({ received: true, processed: true });
  });
}

async function handlePrEvent(
  action: string,
  pr: GithubPullRequest | undefined,
  options: FeedbackHandlerOptions,
): Promise<void> {
  const prNumber = pr?.number ?? 0;
  const prUrl = pr?.html_url ?? '';

  const sentryIssueId = extractSentryIssueId(pr ?? {});
  if (!sentryIssueId) return;

  if (action === 'closed') {
    const merged = pr?.merged ?? false;

    if (merged) {
      await options.auditLog.append({
        issueId: sentryIssueId,
        phase: 'feedback',
        action: 'pr_merged',
        detail: { prNumber, prUrl, autoResolve: options.autoResolveOnMerge },
      });

      if (options.autoResolveOnMerge) {
        try {
          await options.sentryClient.resolveIssue(
            sentryIssueId,
            `Resolved by agent-generated fix. PR: ${prUrl}`,
          );
          console.log(
            `[feedback] Resolved Sentry issue ${sentryIssueId} after PR ${prNumber} merged`,
          );
        } catch (err) {
          console.error(`[feedback] Failed to resolve Sentry issue ${sentryIssueId}:`, err);
        }
      } else {
        console.log(
          `[feedback] PR ${prNumber} merged for issue ${sentryIssueId} — autoResolveOnMerge is off, resolve manually in Sentry`,
        );
      }
    } else {
      // PR closed without merging — mark for manual handling
      await options.auditLog.append({
        issueId: sentryIssueId,
        phase: 'feedback',
        action: 'pr_rejected',
        detail: { prNumber, prUrl },
      });
      console.log(
        `[feedback] PR ${prNumber} closed unmerged for issue ${sentryIssueId} — flagged for manual handling`,
      );
    }
  }
}
