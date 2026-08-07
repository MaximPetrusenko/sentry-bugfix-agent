# sentry-bugfix-agent

**An independent open-source project, not affiliated with or endorsed by Sentry (Functional Software, Inc.).**

A production-ready, agent-driven bug-fixing pipeline that connects your Sentry error tracker to AI coding agents via the Model Context Protocol (MCP). When a new error appears in Sentry for a configured staging or development environment, the pipeline automatically triages it, gathers full context (stack trace, source files, git history), dispatches an AI coding agent to produce a fix on a branch, and opens a pull request for human review. Humans only review — the pipeline does everything else.

---

## How this differs from Sentry Seer

[Sentry Seer](https://sentry.io/features/ai-autofix/) is Sentry's own AI bug-fixing feature, deeply integrated into the Sentry product. `sentry-bugfix-agent` takes a different approach:

|                  | sentry-bugfix-agent                             | Sentry Seer                          |
| ---------------- | ----------------------------------------------- | ------------------------------------ |
| **License**      | MIT open source                                 | Vendor feature                       |
| **Hosting**      | Self-hosted in your infra                       | Sentry cloud                         |
| **LLM**          | Bring your own (Anthropic, configurable)        | Sentry-managed                       |
| **Protocol**     | MCP — all agent tools are auditable             | Proprietary                          |
| **Guardrails**   | Enforced in code, not in the prompt             | Vendor-controlled                    |
| **Merge policy** | Never merges — human required                   | Configurable                         |
| **Target**       | Teams wanting full control over agentic tooling | Teams wanting a plug-and-play add-on |

Both are good choices. This project is for teams who want the full pipeline under their own control, with their own LLM keys, their own guardrails, and full auditability.

---

## Architecture

```mermaid
graph TD
    S[Sentry] -->|Webhook| WH[Intake: Webhook Server]
    S -->|Polling fallback| PL[Intake: Poller]
    WH --> T[Triage Engine]
    PL --> T
    T -->|security → skip| HR[Human Review Queue]
    T -->|minor/major/critical → proceed| CX[Context Assembler]
    CX -->|Sentry MCP| SI[Sentry Issue Details]
    CX -->|Stack frames → repo files| RF[Relevant Source Files]
    CX -->|git log| GH[Git History]
    SI & RF & GH --> AD[Agent Dispatcher]
    AD -->|Anthropic API + MCP tools| AG[AI Coding Agent]
    AG -->|proposed diff| GR[Guardrails]
    GR -->|path check| PC[Path Allowlist/Denylist]
    GR -->|diff size check| DS[Max 200 Lines]
    GR -->|no new deps| ND[Dependency Check]
    GR -->|rate limit| RL[Per-hour/per-day Limits]
    GR -->|PASS| DL[Delivery]
    GR -->|FAIL| HR
    DL --> BR[Create fix/ Branch]
    BR --> PR[Open Pull Request]
    PR -->|agent-fix label| HRV[Human Review]
    HRV -->|Merge| FB1[Resolve Sentry Issue]
    HRV -->|Close unmerged| FB2[Flag for Manual Handling]
    AD -->|every action| AL[JSONL Audit Log]
```

---

## Why guardrails are the hard part

Agentic code generation is powerful but requires serious safety design. The credibility of this project rests entirely on its guardrails — without them, an agent could modify CI pipelines, inject dependencies, or produce unboundedly large diffs that sneak past review.

Every guardrail in this project is **enforced in code and covered by tests**:

**1. Severity routing.** The triage engine classifies every error before the agent sees it. Security-tagged issues are never dispatched to the agent — they go directly to human review. This is not a prompt instruction; it is a hard code gate.

**2. Security-issue exclusion.** Issues matching any security pattern (SQL injection, XSS, auth-related) are classified as `severity: security` and `shouldAutoFix: false`. The pipeline stops there and files the issue for humans. The agent never receives the context.

**3. Path allowlist/denylist.** The agent's diff is parsed to extract every modified file path. Each path is checked against the configured allowlist and denylist using glob matching. Any match against a denied pattern (e.g. `infra/**`, `.github/**`, `**/*.lock`) aborts delivery and files the issue for humans.

**4. Diff size limit.** Changed lines (additions + deletions) are counted. If the diff exceeds the configured limit (default 200 lines), it is rejected. Large diffs are a signal that the fix is too broad to review safely.

**5. No new dependencies.** The diff is scanned for modifications to known dependency manifests (`package.json`, `requirements.txt`, `Gemfile`, `go.mod`, etc.). Any such modification is rejected.

**6. Rate limits.** A sliding-window rate limiter prevents runaway behavior — the pipeline will not dispatch more than N agent runs per hour or per day (both configurable).

**7. No auto-merge, ever.** The pipeline has no merge call in it — it opens a PR and stops. PRs are opened **as drafts**, which GitHub refuses to merge until a human explicitly marks them ready, and labelled `agent-fix`. The GitHub Actions workflow on `fix/**` branches runs CI and posts a comment.

Be precise about what is enforced where: the draft state is enforced by GitHub, and the pipeline never merging is enforced by this code. **Requiring an approving review is not something this pipeline can enforce** — that is branch protection on your repository, and you should configure it. See [Locking down the review gate](#locking-down-the-review-gate).

**8. Full audit log.** Every phase of every run is recorded to a JSONL file: which issue was received, how it was triaged, what context was assembled, every agent turn (input tokens, output tokens, stop reason), every tool call the agent made (which file it asked for, and whether it was served), which guardrails ran and what they decided, and whether a PR was opened. The audit log ID is embedded in the PR description for traceability.

---

## Quickstart (docker-compose)

### Prerequisites

- Docker and Docker Compose
- A Sentry account with a project (free tier works)
- An Anthropic API key
- A GitHub personal access token with `repo` scope
- A Sentry auth token with `project:read`, `event:read`, `issue:write` scopes

### 1. Configure

```bash
cp bugfix-agent.config.example.yaml bugfix-agent.config.yaml
# Edit bugfix-agent.config.yaml with your Sentry org/project, GitHub repo, etc.
```

### 2. Set environment variables

```bash
export SENTRY_TOKEN=sntrys_...
export SENTRY_WEBHOOK_SECRET=your-webhook-secret
export GITHUB_TOKEN=ghp_...
export GITHUB_WEBHOOK_SECRET=your-github-webhook-secret
export ANTHROPIC_API_KEY=sk-ant-...
```

### 3. Start the pipeline

```bash
docker-compose up -d agent
```

### 4. Register the Sentry webhook

In your Sentry project settings, add a webhook pointing to:

```
http://your-server:3000/webhook/sentry
```

With secret matching `SENTRY_WEBHOOK_SECRET`.

### 4b. Register the GitHub webhook (optional, for the feedback loop)

To have merges recorded — and optionally resolve the Sentry issue — add a repository webhook for **Pull requests** pointing to:

```
http://your-server:3000/webhook/github
```

With secret matching `GITHUB_WEBHOOK_SECRET`. This route is only registered when `github.webhookSecret` is configured: it acts on the payload it receives, so an unverified route would let anyone forge a "PR merged" event.

### 5. Trigger a demo bug (optional)

```bash
# Start the demo app
docker-compose --profile demo up -d demo-app

# Trigger errors (hits the buggy endpoints)
curl http://localhost:4000/divide?a=10\&b=0
curl http://localhost:4000/user/1

# Seed the pipeline directly (bypasses the real Sentry webhook)
WEBHOOK_SECRET=your-webhook-secret npx tsx demo/seed.ts
```

### 6. Watch the pipeline work

```bash
# Follow logs
docker-compose logs -f agent

# Watch the audit log
tail -f audit.jsonl | jq .
```

A PR will appear in your GitHub repository within minutes.

---

## Configuration reference

Full example: [bugfix-agent.config.example.yaml](bugfix-agent.config.example.yaml)

| Key                                           | Type     | Default           | Description                                     |
| --------------------------------------------- | -------- | ----------------- | ----------------------------------------------- |
| `sentry.token`                                | string   | required          | Sentry auth token                               |
| `sentry.webhookSecret`                        | string   | required          | Webhook signature secret                        |
| `sentry.organization`                         | string   | required          | Sentry org slug                                 |
| `sentry.project`                              | string   | required          | Sentry project slug                             |
| `sentry.environments`                         | string[] | required          | Allowed environments (never `production`)       |
| `sentry.pollIntervalSeconds`                  | number   | 60                | Polling interval; set 0 to disable              |
| `github.token`                                | string   | required          | GitHub PAT                                      |
| `github.webhookSecret`                        | string   | optional          | Verifies GitHub webhooks; required for feedback |
| `github.owner`                                | string   | required          | GitHub org or user                              |
| `github.repo`                                 | string   | required          | Repository name                                 |
| `github.baseBranch`                           | string   | `main`            | Branch to base fix branches on                  |
| `github.repos[].repoRoot`                     | string   | optional          | Local checkout to read from instead of the API  |
| `anthropic.apiKey`                            | string   | required          | Anthropic API key                               |
| `anthropic.model`                             | string   | `claude-opus-4-8` | Model for agent loop                            |
| `anthropic.maxTokensPerTurn`                  | number   | 8192              | Max tokens per agent turn                       |
| `guardrails.allowedPaths`                     | string[] | required          | Glob patterns the agent may touch               |
| `guardrails.deniedPaths`                      | string[] | see example       | Glob patterns always denied (takes precedence)  |
| `guardrails.maxDiffLines`                     | number   | 200               | Max changed lines before aborting               |
| `guardrails.maxAgentRunsPerHour`              | number   | 5                 | Hourly rate limit                               |
| `guardrails.maxAgentRunsPerDay`               | number   | 20                | Daily rate limit                                |
| `triage.severity.criticalPatterns`            | string[] | []                | Regex → critical severity                       |
| `triage.severity.majorPatterns`               | string[] | []                | Regex → major severity                          |
| `triage.severity.securityPatterns`            | string[] | see example       | Regex → security (never auto-fixed)             |
| `triage.severity.frequencyThreshold.major`    | number   | 10                | Events/24h → at least major                     |
| `triage.severity.frequencyThreshold.critical` | number   | 100               | Events/24h → critical                           |
| `triage.skipPatterns`                         | string[] | see example       | Regex → not fixable in code (no agent run)      |
| `triage.useLlmClassification`                 | boolean  | false             | Enable secondary LLM triage pass                |
| `audit.logPath`                               | string   | `./audit.jsonl`   | JSONL audit log path                            |
| `server.port`                                 | number   | 3000              | Webhook server port                             |
| `server.host`                                 | string   | `0.0.0.0`         | Webhook server bind address                     |
| `redis.url`                                   | string   | optional          | Enables shared dedup + rate limiting            |
| `redis.keyPrefix`                             | string   | `bugfix-agent`    | Key namespace for this deployment               |
| `redis.dedupTtlSeconds`                       | number   | 604800            | How long a processed issue is remembered        |

---

## Locking down the review gate

Two of the three layers here are enforced outside your control, and one is yours to configure. Worth knowing which is which before you point this at a repo that matters.

| Layer                           | Enforced by                            | What it actually stops                    |
| ------------------------------- | -------------------------------------- | ----------------------------------------- |
| The pipeline never merges       | This codebase — there is no merge call | The agent merging its own work            |
| PRs open as drafts              | GitHub                                 | Merging before a human marks the PR ready |
| An approving review is required | **Your branch protection**             | Merging without someone signing off       |

The third is the one people assume is automatic. It is not — any repo collaborator can mark a draft ready and merge it themselves. If that matters to you, protect the branch the PRs target:

```bash
gh api -X PUT repos/OWNER/REPO/branches/BASE_BRANCH/protection \
  -F required_pull_request_reviews[required_approving_review_count]=1 \
  -F enforce_admins=true \
  -F required_status_checks[strict]=true \
  -F 'required_status_checks[contexts][]=Test & Lint' \
  -F restrictions=null
```

Drafts need a paid plan on private repositories. If they are unavailable, set `github.draftPullRequests: false` and rely on branch protection alone — but do configure it, because that leaves the label and the PR body as the only signals, and neither stops a merge.

---

## Multi-instance deployments

A single instance works with no extra infrastructure, but dedup and rate-limit state then live in process memory: both reset on restart, and two instances will each admit the configured number of agent runs and can both pick up the same Sentry issue.

Configuring Redis moves both into shared state:

```yaml
redis:
  url: '${REDIS_URL}'
```

`docker-compose.yml` includes a `redis` service, so `docker-compose up -d agent` starts one alongside the agent.

Two properties matter here, and both are covered by tests that run against a real Redis in CI:

- **Issue claiming is atomic.** Claiming an issue is a single `SET NX EX`, not a read followed by a write, so exactly one instance can win a given issue. A check-then-act pair would let two instances both observe "unprocessed" and both open a PR.
- **The rate limit is a shared sliding window.** Both windows live in one sorted set, and the trim/count/insert sequence runs as a Lua script so it is atomic. Concurrent instances cannot both read an under-limit count and both consume a slot.

---

## Limitations & non-goals

- **Watching production is fine; fixes never land there.** `sentry.environments` says which environments to _watch_, and production is allowed — that is usually where the errors worth fixing show up. Where a fix _goes_ is a separate setting: every PR targets the repo's `baseBranch`, so point that at your development branch and the fix flows through your normal promotion path. The pipeline has no route from a production error to a production deploy.

- **Production volume is your throttle to set.** A busy production project generates far more events than staging. `guardrails.maxAgentRunsPerHour` and `maxAgentRunsPerDay` are what stop that turning into a flood of PRs — set them deliberately, and back them with Redis if you run more than one instance.

- **A stopped run is retried only if the model never answered.** An issue turned away by the rate limit or a missing repo mapping is processed again on its next event. So is one whose context could not be assembled or whose model call failed on the network, a 429 or a 5xx — three times at most, so an issue that fails every time cannot use up the run limit. An issue the model did answer (no diff, a diff the guardrails blocked, a failed delivery) is not retried: each retry would cost a full agent run. The poller hands an issue over once per process, so with polling alone the retry comes after a restart.

- **Not a replacement for code review.** AI fixes can be wrong, incomplete, or subtly incorrect. Every PR requires human review. The pipeline exists to save you the time of triaging, gathering context, and drafting an initial fix — not to replace engineering judgment.

- **LLM fixes can be wrong.** That is why review is mandatory, guardrails block the most dangerous operations, and the full audit log is always available. Treat every agent-generated PR as a starting point, not a final answer.

- **No UI.** The interface is: logs, JSONL audit files, and GitHub PRs. This is intentional — the pipeline is infrastructure, not an application.

- **Dedup and rate limiting are per-process unless Redis is configured.** Without a `redis` block the default implementations keep state in memory: it resets on restart, and if you run more than one instance each enforces its own copy of the rate limits. Set `redis.url` to share both across instances — see [Multi-instance deployments](#multi-instance-deployments).

- **Source files are read over the GitHub API by default.** Stack-frame paths are resolved against the configured repo at its `baseBranch`, which costs one API call per file (capped at 10 per issue). During its run the agent can ask for more files through the `read_repo_file` tool, one call each, from the same source and only inside `guardrails.allowedPaths`. Set `github.repos[].repoRoot` to read from a local checkout instead — only do that when the agent genuinely has that repo on disk.

---

## Development

```bash
npm install
npm run dev         # tsx watch mode
npm test            # run all tests
npm run test:coverage
npm run lint
npm run format
```

---

## Optional: AWS deployment

A minimal Terraform module for AWS ECS Fargate is in [deploy/terraform/](deploy/terraform/). It deploys the agent as a Fargate service with secrets stored in AWS SSM Parameter Store. See [deploy/terraform/README.md](deploy/terraform/README.md) for usage.

---

## License

MIT © Contributors. See [LICENSE](LICENSE).
