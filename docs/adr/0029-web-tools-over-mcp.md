# ADR 0029 — Claude Code's web tools over MCP (`POST /mcp`)

**Date:** 2026-12-21
**Status:** Accepted (maintainer decision on #562, 2026-12-24)
**Scope:** Class B.2 — a new OCP-owned endpoint, `POST /mcp`, off unless `OCP_WEB_TOOLS` is set.
Protocol authority: the Model Context Protocol specification, revision 2025-06-18, "Transports →
Streamable HTTP" (the stateless subset: one JSON-RPC message per POST, `application/json` answer)
and "Server features → Tools" (`tools/list`, `tools/call`, `isError`).
**Related:** [ADR 0022](0022-openai-tool-calling-over-a-stateless-mcp-bridge.md) (the stateless MCP bridge, and
the in-tree JSON-RPC style this follows), [ADR 0028](0028-require-key.md) and
[ADR 0025](0025-trust-loopback.md) (the auth step this endpoint relies on), #328 (inbound
credentials never reach a child).

---

## Context

An agent that reaches Claude through OCP's `/v1/chat/completions` cannot use Claude Code's own
WebSearch and WebFetch: OCP spawns `-p` with `--tools ""` (multi mode) or the bridge's tools only, so
the CLI's web tools are never on. Agents that run their own tool loop (an MCP client behind a gateway,
for example) want those two tools as tools, not a chat turn that happens to search.

Two ways to serve them were measured on a small container (2 vCPU, `claude` 2.1.332, OCP 3.45.0):

| approach | per call | why |
|---|---|---|
| `claude -p --tools WebSearch,WebFetch --allowedTools …` per call | ~3.8 s before any work, plus a model turn to decide to call the tool | spawn + CLI start every time |
| one long-lived `claude mcp serve`, `tools/call` per call | ~4.2 s per WebSearch after the first (the search itself); start 325 ms; two calls in parallel answered (7.2 s and 9.4 s) | no spawn, no model turn |

`claude mcp serve` is the CLI's own MCP server: it runs a tool directly on `tools/call`, with the
CLI's own implementation, auth and egress. That is the authority for *what the tools do*; OCP adds
only transport and a boundary.

**The boundary is the hard part.** `claude mcp serve` offers about 25 tools (Bash, Write, Edit, …)
and does **not** apply `permissions.deny` to them (measured: a denied `Bash` still ran). Exposing it,
or forwarding a client's `tools/call` to it, would hand any caller a shell on the OCP host.

## Decision

1. **Off by default.** `OCP_WEB_TOOLS` lists Claude Code tool names: `WebSearch`, `WebFetch` or both.
   Unset or empty: no `/mcp` route (404, as before) and no child. An unknown name is a boot error
   (`FATAL:` + exit 1), so a typo cannot silently leave a tool off or appear to turn one on.
2. **One child, never reachable.** OCP starts one `claude mcp serve` at boot (so the first call does
   not pay for it) and speaks to it only over its stdio. It is replaced when it exits, and between
   calls once it is an hour old (it holds the token it started with). A child that dies within 10 s
   is not restarted for 30 s, so a broken CLI cannot spin.
3. **The only message OCP can send it is a web `tools/call` it built itself** (`lib/web-tools.mjs`):
   the tool name comes from a fixed table (`web_search` → `WebSearch`, `web_fetch` → `WebFetch`), and
   the arguments are rebuilt field by field from validated input (`query` 2–500 characters, up to 20
   `allowed_domains` or `blocked_domains`; `url` http/https without credentials, `prompt` up to 4000
   characters). An unknown argument is refused, not dropped. No client value chooses the method, the
   tool name or an argument key. There is no setting that widens this.
4. **Same spawn discipline as `-p`.** No inbound OCP credential (#328), no `ANTHROPIC_*` override, no
   CLAUDE.md or auto-memory, the isolated HOME and spawn token. It never takes the real-HOME fallback
   mutex (a spawn holds it for its lifetime, and this one lives indefinitely): without a resolvable
   spawn token, or with the isolation switched off (`OCP_SPAWN_REAL_HOME=1`), the child does not start
   and calls answer `isError`.
5. **Callers OCP can name.** The shared auth step runs first, as for every route. Then `/mcp` admits
   only the admin key, a named DB key, the shared key or a trusted loopback caller; an anonymous caller
   gets 403 even where anonymous chat is allowed, because WebFetch makes requests from the OCP host.
6. **Stateless Streamable HTTP.** `POST` only (GET/DELETE answer 405: no server-initiated stream, no
   session). `initialize`, `ping`, `tools/list`, `tools/call`; notifications answer 202; other methods
   -32601; batches are refused. No `instructions` in `initialize` (it would enter every client session).
   Bodies over 64 KiB answer 413.
7. **Bounded.** `OCP_WEB_MAX_CONCURRENT` calls at once (default 2), 8 more wait, the rest are refused
   at once; 120 s per call. Results keep text content only, capped at 100 000 characters.
   A path under the child's HOME is replaced by `<file on the OCP host>`: the CLI names files it saves
   there (a fetched PDF, for example), a client cannot open them, and the path holds the operator's
   user name.
8. **Metered like a chat request.** A `tools/call` that passed validation counts as ONE request, on the
   same per-key daily/weekly/monthly quota as `/v1/chat/completions`: a key over its quota gets HTTP 429
   with a JSON-RPC error (-32000), and the child is not called. Every call handed to the child is one
   usage row, with the MCP tool name (`web_search`, `web_fetch`) as its `model`, the length of the
   rebuilt arguments as prompt characters and of the returned text as response characters. The existing
   rules hold unchanged: a failed call (`isError`, including "too many calls at once") is recorded as an
   error and does not use up quota; callers without a key id (admin, shared, loopback) have no quota;
   concurrent calls at the boundary can overshoot (#111). Not metered: `initialize`, `ping`,
   `tools/list`, and calls refused for an unknown tool, invalid arguments or quota.

## Consequences

- One more long-lived process (~150–250 MB RSS when idle with `claude` 2.1.332). Operators who set
  `OCP_WEB_TOOLS` should allow for it in memory limits.
- WebFetch fetches from the OCP host, so the host's egress policy applies to it. On a host that only
  reaches `api.anthropic.com`, WebFetch answers `isError` and WebSearch still works (the search runs
  at Anthropic).
- **OCP's own port.** OCP trusts loopback callers as admin by default (ADR 0025), so a fetch of
  `http://127.0.0.1:<port>/settings` would matter. Measured (`claude` 2.1.352): WebFetch refuses
  `localhost`, `[::1]` and dotless names itself, and upgrades `http` to `https`, so OCP's plaintext port
  fails at the TLS handshake for `127.0.0.1` and for names resolving to it. A dotted name or address of
  an HTTPS service on the host or LAN is not refused by the CLI: that is the operator's egress policy to
  close. A literal-address filter in `web_fetch` would not close it either (DNS can point anywhere), so
  this ADR does not add one.
- Calls do not go through the `-p` semaphore or the circuit breaker: they are not chat turns, and
  their own cap (7) applies. They are logged as `web_tool_ok` / `web_tool_error` with the key name.
- **`/api/usage` now also counts web tool calls** where `OCP_WEB_TOOLS` is set: a key's `requests` is chat
  requests plus tool calls, and `web_search` / `web_fetch` appear where a model id was expected. A reader
  that needs chat only filters on those two names.
- No B.2 response key-set change for any existing endpoint.

## Rejected

- **Per-call `claude -p` with the web tools allowed.** Simplest, but ~4 s of overhead and a model turn
  per call (table above).
- **Proxying the child's tool list.** Even filtered, the child's surface would then follow the CLI's;
  a new tool in a CLI update could appear. The table in `lib/web-tools.mjs` is the whole surface.
- **Calling Anthropic's web search server tool directly.** That is a Messages API feature billed to an
  API key; OCP's job is to serve the operator's Claude Code subscription.
