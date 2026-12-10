import type { SentryEvent, SentryIssue, TriageResult } from '../types.js';
import type { Config } from '../config.js';
import { createInMemoryDedupStore, type DedupStore } from './dedup.js';
import { classifySeverity, matchesPattern } from './severity.js';

export interface TriageEngine {
  evaluate(event: SentryEvent, eventCount24h?: number): Promise<TriageResult>;
}

export function createTriageEngine(
  config: Config['triage'],
  allowedEnvironments: string[],
  allowedProjects: string[],
  blockedProjects: string[],
  dedupStore: DedupStore = createInMemoryDedupStore(),
): TriageEngine {
  return {
    async evaluate(event: SentryEvent, eventCount24h = 0): Promise<TriageResult> {
      const stub: SentryIssue = {
        id: event.issueId,
        title: event.message,
        culprit: event.culprit,
        permalink: '',
        firstSeen: event.timestamp,
        lastSeen: event.timestamp,
        count: String(eventCount24h),
        userCount: 0,
        status: 'unresolved',
        level: event.errorType,
        platform: 'node',
        tags: [],
        project: { slug: event.projectSlug },
      };

      // Blocked project filter (hard deny — e.g. infra repos)
      if (blockedProjects.includes(event.projectSlug)) {
        return {
          issueId: event.issueId,
          severity: 'minor',
          shouldAutoFix: false,
          reason: `Project "${event.projectSlug}" is in the blocked list`,
          event,
          issue: stub,
        };
      }

      // Allowed project filter
      if (!allowedProjects.includes('*') && !allowedProjects.includes(event.projectSlug)) {
        return {
          issueId: event.issueId,
          severity: 'minor',
          shouldAutoFix: false,
          reason: `Project "${event.projectSlug}" is not in the allowed projects list`,
          event,
          issue: stub,
        };
      }

      // Environment filter
      if (!allowedEnvironments.includes(event.environment)) {
        return {
          issueId: event.issueId,
          severity: 'minor',
          shouldAutoFix: false,
          reason: `Environment "${event.environment}" is not in the allowed list`,
          event,
          issue: stub,
        };
      }

      // Not fixable by a code change. Checked before the claim, and on the error
      // type and message only: a culprit or tag can contain these words by chance.
      const subject = `${event.errorType} ${event.message}`.toLowerCase();
      const skipPattern = config.skipPatterns.find((p) => matchesPattern(subject, {}, p));
      if (skipPattern !== undefined) {
        return {
          issueId: event.issueId,
          severity: 'minor',
          shouldAutoFix: false,
          reason: `Not fixable by a code change — matched skip pattern: ${skipPattern}`,
          event,
          issue: stub,
        };
      }

      // Dedup — atomically claim the issue so that only one instance proceeds
      if (!(await dedupStore.markIfNew(event.issueId))) {
        return {
          issueId: event.issueId,
          severity: 'minor',
          shouldAutoFix: false,
          reason: 'Issue already processed',
          event,
          issue: stub,
        };
      }

      const severityResult = classifySeverity(event, eventCount24h, config.severity);

      if (severityResult.severity === 'security') {
        return {
          issueId: event.issueId,
          severity: 'security',
          shouldAutoFix: false,
          reason: `Security issue — filed for human review: ${severityResult.reason}`,
          event,
          issue: stub,
        };
      }

      return {
        issueId: event.issueId,
        severity: severityResult.severity,
        shouldAutoFix: true,
        reason: severityResult.reason,
        event,
        issue: stub,
      };
    },
  };
}
