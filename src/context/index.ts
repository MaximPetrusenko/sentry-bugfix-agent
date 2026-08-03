import type { TriageResult, IssueContext, SentryIssueDetails, RepoFile } from '../types.js';
import type { SentryClientInterface } from './sentry-client.js';
import type { RepoSource } from './repo-source.js';
import { selectFramePaths, languageForPath } from './frame-mapper.js';

export interface ContextAssembler {
  assemble(triageResult: TriageResult): Promise<IssueContext>;
}

/** Cap on files read per issue, so a deep stack cannot fan out into many requests. */
const MAX_FILES = 10;

export function createContextAssembler(
  sentryClient: SentryClientInterface,
  repoSource: RepoSource,
): ContextAssembler {
  return {
    async assemble(triageResult: TriageResult): Promise<IssueContext> {
      const { event, issueId } = triageResult;

      // Fetch full issue details from Sentry in parallel
      const [issue, eventCount24h] = await Promise.all([
        sentryClient.getIssue(issueId),
        sentryClient.getEventCount24h(issueId),
      ]);

      const sentryDetails: SentryIssueDetails = {
        issue,
        latestEvent: event,
        eventCount24h,
      };

      // Read the files the stack trace points at, from the repo the issue
      // belongs to — not from whatever is on the agent's local disk.
      const candidatePaths = selectFramePaths(event.stackTrace).slice(0, MAX_FILES);
      const fetched = await Promise.all(
        candidatePaths.map(async (path) => ({ path, content: await repoSource.readFile(path) })),
      );

      const relevantFiles: RepoFile[] = fetched
        .filter((f): f is { path: string; content: string } => f.content !== null)
        .map((f) => ({ path: f.path, content: f.content, language: languageForPath(f.path) }));

      const gitHistory = await repoSource.listCommits(
        relevantFiles.map((f) => f.path),
        10,
      );

      return {
        triageResult,
        relevantFiles,
        gitHistory,
        sentryDetails,
      };
    },
  };
}
