# ADR 002: Use MCP to mediate all agent tool calls

**Status**: Accepted  
**Date**: 2024-01-01

## Context

The AI coding agent needs to read files and fetch issue context. The simplest approach would be to include all relevant file contents in the prompt (context stuffing) or give the agent a shell tool. Both approaches have safety problems.

## Decision

Implement a small MCP server (`src/mcp-server/`) that exposes exactly three tools:

- `read_repo_file` — reads a file from the repo, path-checked against guardrails before serving
- `get_issue_context` — fetches Sentry issue details via the mediated client
- `propose_diff` — accepts the agent's proposed diff for recording

Every tool call is logged. Path checking runs inside the MCP server before any file is served.

## Update, 2026-12-11

Until this date nothing connected the agent to the server: the model was called without tools, so the decision above was not in force. It is now. The pipeline starts one server per agent run, bound to that run's issue and repo, and the agents reach it through an in-process MCP client (`src/agent/tools.ts`).

What changed against the text above:

- **Two tools, not three.** `propose_diff` is removed. It answered that the diff was "recorded" and recorded nothing, and the diff already has one way out: the fenced block in the agent's answer, which the guardrails validate.
- `read_repo_file` reads through the same `RepoSource` as context assembly (GitHub API or a local checkout), not from the working directory. Before the path rules run, the path is normalized, so `src/../.env` is judged as `.env`.
- `get_issue_context` serves only the issue the run is fixing. The error text in the prompt is written by whoever sends the event, and it should not be able to make the model read other issues.
- Every call is written to the audit log as `tool_call`, served or refused.

## Consequences

- Agent tool calls are fully auditable — the MCP server is in our code, not a black box.
- Path guardrails apply at the read layer, not just the write layer. The agent cannot even read files outside the allowed paths.
- The agent interface is well-defined and stable. Adding a new tool capability means adding an MCP tool with explicit logging, not expanding shell access.
- Slightly more complex than context stuffing, but avoids prompt length blowup for large files and enables interactive agent loops.

## Alternatives considered

- Context stuffing only: rejected. For large repos, including all relevant files upfront hits context limits. Interactive file reading is more efficient and more like how a human developer works.
- Raw shell access (`bash` tool): rejected. Impossible to guardrail reliably. An agent with shell access could run `git push`, install packages, or modify any file.
- No MCP (direct API calls in the agent loop): rejected. Would require re-implementing tool call dispatch in this codebase, duplicating what MCP already provides.
