import type { Config } from './config.js';
import type { SentryEvent, TriageResult } from './types.js';
import type { AuditLog } from './guardrails/audit-log.js';
import { createInMemoryDedupStore, type DedupStore } from './triage/dedup.js';
import type { RateLimiter } from './guardrails/rate-limiter.js';
import { resolveRepo } from './config.js';
import { createTriageEngine } from './triage/index.js';
import { createContextAssembler } from './context/index.js';
import { createRepoSource } from './context/repo-source.js';
import { createGuardrails } from './guardrails/index.js';
import { createAgentDispatcher } from './agent/index.js';
import { connectAgentTools, type AgentTools } from './agent/tools.js';
import { createPipelineMcpServer } from './mcp-server/index.js';
import { createDelivery } from './delivery/index.js';
import { SentryMcpClient } from './context/sentry-client.js';
import { Octokit } from '@octokit/rest';

export interface Pipeline {
  processEvent(event: SentryEvent): Promise<void>;
}

export interface PipelineStores {
  /** Defaults to a per-process store; pass a Redis-backed one to share state across instances. */
  dedupStore?: DedupStore;
  rateLimiter?: RateLimiter;
}

export function createPipeline(
  config: Config,
  auditLog: AuditLog,
  stores: PipelineStores = {},
): Pipeline {
  const sentryClient = new SentryMcpClient({
    token: config.sentry.token,
    organization: config.sentry.organization,
  });

  const octokit = new Octokit({ auth: config.github.token });

  const dedupStore = stores.dedupStore ?? createInMemoryDedupStore();

  // A run that stops before the model has answered gives its claim back, so a
  // later event of the issue is processed. A run the model did answer keeps
  // the claim: no diff, a blocked diff or a failed delivery would cost a full
  // agent run on every retry.
  //
  // A failure that used up a slot of the run limit is retried three times at
  // most, so an issue that fails every time cannot take the whole limit.
  // shortcut: the count is per process and never pruned; move it into the
  // dedup store if many instances or millions of issues make that matter.
  const MAX_RETRIES = 3;
  const retries = new Map<string, number>();
  async function retryLater(issueId: string, usedRunSlot: boolean): Promise<void> {
    if (usedRunSlot) {
      const count = retries.get(issueId) ?? 0;
      if (count >= MAX_RETRIES) return;
      retries.set(issueId, count + 1);
    }
    await dedupStore.release(issueId);
  }

  const triage = createTriageEngine(
    config.triage,
    config.sentry.environments,
    config.sentry.projects,
    config.sentry.blockedProjects,
    dedupStore,
  );
  const guardrails = createGuardrails(config.guardrails, auditLog, stores.rateLimiter);
  const dispatcher = createAgentDispatcher(config, auditLog);

  return {
    async processEvent(event: SentryEvent): Promise<void> {
      const issueId = event.issueId;

      await auditLog.append({
        issueId,
        phase: 'intake',
        action: 'event_received',
        detail: {
          eventId: event.id,
          environment: event.environment,
          errorType: event.errorType,
          project: event.projectSlug,
        },
      });

      // Triage
      let triageResult: TriageResult;
      try {
        triageResult = await triage.evaluate(event);
      } catch (err) {
        await auditLog.append({
          issueId,
          phase: 'triage',
          action: 'triage_error',
          detail: { error: String(err) },
        });
        return;
      }

      await auditLog.append({
        issueId,
        phase: 'triage',
        action: 'triage_complete',
        detail: {
          severity: triageResult.severity,
          shouldAutoFix: triageResult.shouldAutoFix,
          reason: triageResult.reason,
        },
      });

      if (!triageResult.shouldAutoFix) {
        console.log(
          `[pipeline] Issue ${issueId} skipped: ${triageResult.reason} (severity=${triageResult.severity})`,
        );
        return;
      }

      // Resolve the target GitHub repo for this Sentry project
      const repoConfig = resolveRepo(config, event.projectSlug);
      if (!repoConfig) {
        await auditLog.append({
          issueId,
          phase: 'triage',
          action: 'no_repo_mapping',
          detail: { projectSlug: event.projectSlug },
        });
        console.warn(
          `[pipeline] No GitHub repo mapped for Sentry project "${event.projectSlug}", skipping`,
        );
        await retryLater(issueId, false);
        return;
      }

      // Check rate limits before doing expensive work
      const rateLimitOk = await guardrails.checkRateLimit(issueId);
      if (!rateLimitOk) {
        await auditLog.append({
          issueId,
          phase: 'guardrail_check',
          action: 'rate_limit_exceeded',
          detail: {},
        });
        console.warn(`[pipeline] Rate limit exceeded, skipping issue ${issueId}`);
        await retryLater(issueId, false);
        return;
      }

      // Context assembly — read from the repo this issue belongs to
      const repoSource = createRepoSource(octokit, repoConfig);
      const context = createContextAssembler(sentryClient, repoSource);
      let issueContext;
      try {
        issueContext = await context.assemble(triageResult);
      } catch (err) {
        await auditLog.append({
          issueId,
          phase: 'context',
          action: 'context_error',
          detail: { error: String(err) },
        });
        console.error(`[pipeline] Context assembly failed for ${issueId}:`, err);
        await retryLater(issueId, true);
        return;
      }

      // Agent dispatch. The agent's only tools are the ones our MCP server
      // serves, bound to this issue and this repo for the length of the run.
      let agentResult;
      let tools: AgentTools | undefined;
      try {
        tools = await connectAgentTools(
          createPipelineMcpServer({
            paths: config.guardrails,
            sentryClient,
            repoSource,
            auditLog,
            issueId,
          }),
        );
        agentResult = await dispatcher.dispatch(issueContext, tools);
      } catch (err) {
        await auditLog.append({
          issueId,
          phase: 'agent',
          action: 'agent_error',
          detail: { error: String(err) },
        });
        console.error(`[pipeline] Agent dispatch failed for ${issueId}:`, err);
        await retryLater(issueId, true);
        return;
      } finally {
        await tools?.close();
      }

      if (!agentResult.success || !agentResult.diff) {
        await auditLog.append({
          issueId,
          phase: 'agent',
          action: 'agent_no_fix',
          detail: { error: agentResult.error, retryable: agentResult.retryable ?? false },
        });
        console.warn(
          `[pipeline] Agent could not produce a fix for ${issueId}: ${agentResult.error}`,
        );
        if (agentResult.retryable) await retryLater(issueId, true);
        return;
      }

      // Guardrail validation of the produced diff
      const guardrailResult = await guardrails.validate(agentResult.diff, issueId);
      if (!guardrailResult.passed) {
        await auditLog.append({
          issueId,
          phase: 'guardrail_check',
          action: 'guardrail_failed',
          detail: { reason: guardrailResult.reason },
        });
        console.warn(`[pipeline] Guardrail blocked fix for ${issueId}: ${guardrailResult.reason}`);
        return;
      }

      // Delivery — use the resolved repo config
      const delivery = createDelivery(octokit, repoConfig, {
        draftPullRequests: config.github.draftPullRequests,
      });
      try {
        const pr = await delivery.deliver({ issueContext, agentResult, triageResult });
        await auditLog.append({
          issueId,
          phase: 'delivery',
          action: 'pr_opened',
          detail: { prUrl: pr.url, prNumber: pr.number, branch: pr.branch, repo: repoConfig.repo },
        });
        console.log(`[pipeline] PR opened for ${issueId}: ${pr.url}`);
      } catch (err) {
        await auditLog.append({
          issueId,
          phase: 'delivery',
          action: 'delivery_error',
          detail: { error: String(err) },
        });
        console.error(`[pipeline] Delivery failed for ${issueId}:`, err);
      }
    },
  };
}
