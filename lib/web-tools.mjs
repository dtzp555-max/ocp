// Web tools over MCP (ADR 0029): Claude Code's own WebSearch and WebFetch, served to MCP clients at
// `POST /mcp`, through ONE long-lived `claude mcp serve` child instead of a `claude` spawn per call.
//
// WHY A CHILD THAT STAYS UP. A `claude -p` spawn costs ~3.8 s before it does anything on a small
// container (measured: init event 3.7-3.9 s after spawn, ~1 s of API time for a one-word answer),
// and it would spend a model turn deciding to call the tool it was asked to call. `claude mcp serve`
// runs a tool directly on `tools/call`, so one process answers every call: no spawn and no extra
// model turn per call (measured on the same container: ~4.2 s per WebSearch after the first, all of
// it the search itself; two calls in parallel answered).
//
// WHY THE CHILD IS NEVER REACHABLE. `claude mcp serve` offers ~25 tools, Bash and Write among them,
// and IGNORES `permissions.deny` (measured: a denied Bash still ran). So the child is spoken to only
// over its own stdio, by this module, and the only `tools/call` this module can send is one built from
// WEB_TOOLS below: a fixed CLI tool name and arguments rebuilt field by field from a validated request.
// No client value ever chooses the method, the tool name or an argument key. That is the boundary,
// and it is in code: there is no configuration that widens it.
//
// Pure apart from what the caller injects (spawnChild, log, now), so it is testable without a real
// `claude`. server.mjs owns the spawn (environment, token, HOME) and the HTTP plumbing.

export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
export const MAX_RESULT_CHARS = 100_000;

const DOMAIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

function str(v, name, min, max) {
  if (typeof v !== "string") return `${name} must be a string`;
  const t = v.trim();
  if (t.length < min) return `${name} must have at least ${min} characters`;
  if (t.length > max) return `${name} must have at most ${max} characters`;
  return null;
}

function domains(v, name) {
  if (!Array.isArray(v)) return `${name} must be an array of domain names`;
  if (v.length > 20) return `${name} may list at most 20 domains`;
  for (const d of v) if (typeof d !== "string" || !DOMAIN_RE.test(d)) return `${name} contains an invalid domain name`;
  return null;
}

// The MCP tools this module serves. `cli` is the Claude Code tool it calls; `build` returns the
// arguments for that tool from a client's arguments, or an error string. Only fields named here
// reach the child; any other key is refused, not dropped, so a client learns its call was not run as sent.
export const WEB_TOOLS = {
  web_search: {
    cli: "WebSearch",
    definition: {
      name: "web_search",
      description: "Search the web with Claude Code's WebSearch tool (Anthropic's web search). Returns the results' titles and URLs.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 2, maxLength: 500, description: "The search query." },
          allowed_domains: { type: "array", items: { type: "string" }, maxItems: 20, description: "Only return results from these domains." },
          blocked_domains: { type: "array", items: { type: "string" }, maxItems: 20, description: "Never return results from these domains." },
        },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    build(a) {
      const extra = Object.keys(a).filter((k) => !["query", "allowed_domains", "blocked_domains"].includes(k));
      if (extra.length) return `unknown argument: ${extra[0]}`;
      const e = str(a.query, "query", 2, 500)
        || (a.allowed_domains !== undefined && domains(a.allowed_domains, "allowed_domains"))
        || (a.blocked_domains !== undefined && domains(a.blocked_domains, "blocked_domains"));
      if (e) return e;
      if (a.allowed_domains !== undefined && a.blocked_domains !== undefined) return "use allowed_domains or blocked_domains, not both";
      const out = { query: a.query.trim() };
      if (a.allowed_domains !== undefined) out.allowed_domains = [...a.allowed_domains];
      if (a.blocked_domains !== undefined) out.blocked_domains = [...a.blocked_domains];
      return out;
    },
  },
  web_fetch: {
    cli: "WebFetch",
    definition: {
      name: "web_fetch",
      description: "Fetch a web page with Claude Code's WebFetch tool and get an answer to `prompt` about it (a small model reads the page; the raw page is not returned). The page is fetched from the proxy's host.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", maxLength: 2000, description: "An http or https URL." },
          prompt: { type: "string", minLength: 1, maxLength: 4000, description: "What to extract from or answer about the page." },
        },
        required: ["url", "prompt"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    build(a) {
      const extra = Object.keys(a).filter((k) => !["url", "prompt"].includes(k));
      if (extra.length) return `unknown argument: ${extra[0]}`;
      const e = str(a.url, "url", 8, 2000) || str(a.prompt, "prompt", 1, 4000);
      if (e) return e;
      let u;
      try { u = new URL(a.url.trim()); } catch { return "url is not a valid URL"; }
      if (u.protocol !== "http:" && u.protocol !== "https:") return "url must be http or https";
      if (u.username || u.password) return "url must not contain credentials";
      return { url: u.href, prompt: a.prompt.trim() };
    },
  },
};

// No prototype: `OCP_WEB_TOOLS=constructor` must be an unknown name, not a hit on Object.prototype.
const CLI_NAME = Object.assign(Object.create(null), Object.fromEntries(Object.entries(WEB_TOOLS).map(([k, v]) => [v.cli, k])));

// OCP_WEB_TOOLS: comma-separated Claude Code tool names (WebSearch, WebFetch). Unset or empty = the
// endpoint does not exist (404, as before this feature). An unknown name is a boot error, not a
// silent drop: a typo must not quietly leave a tool off (or, worse, look like it is on).
export function parseWebTools(value) {
  const names = String(value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const out = new Set();
  for (const n of names) {
    if (!CLI_NAME[n]) throw new Error(`OCP_WEB_TOOLS: unknown tool "${n}" (allowed: ${Object.keys(CLI_NAME).join(", ")})`);
    out.add(CLI_NAME[n]);
  }
  return out;
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function toolError(text) {
  return { content: [{ type: "text", text }], isError: true };
}

// The CLI names files it saved on this host in its answers (a PDF fetch ends with "also saved to
// <HOME>/.claude/projects/.../x.pdf"). A client cannot open them, and the path carries the operator's
// user name. Match by directory, not by the CLI's wording, which has several forms and changes: every
// path at or under one of `dirs` becomes HIDDEN_PATH. The path sits inside a JSON string, where Windows
// doubles its backslashes: the first separator found (`\` or `\\`) is the one required from there on, so the
// backslash of a `\n` after the path is not taken for one more separator.
export const HIDDEN_PATH = "<file on the OCP host>";
export function hostPathHider(dirs) {
  // longest first: on macOS /var/x is also the tail of its resolved form, /private/var/x
  const res = [...new Set(dirs)].sort((a, b) => b.length - a.length).map((d) => {
    const win = d.includes("\\"), sep = win ? "(?:\\1|/)" : "/+";
    const [first, ...rest] = d.split(/[\\/]+/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    // one "/" to begin with, not "/+": that would rescan a long run of slashes from every position in it
    const root = first + (win ? "(\\\\{1,2}|/)" : "/") + rest.join(sep);
    return new RegExp(`${root}(?:${sep}[\\w.@+~-]+)*`, "g");
  });
  return (text) => res.reduce((t, re) => t.replace(re, HIDDEN_PATH), text);
}

// Keep only text content, capped, so a huge page summary cannot flood a client's context. `hide` runs
// before the cap: a path cut in half by it would no longer match.
export function shapeResult(r, hide = (t) => t) {
  const parts = Array.isArray(r?.content) ? r.content.filter((c) => c && c.type === "text" && typeof c.text === "string") : [];
  let text = hide(parts.map((c) => c.text).join("\n"));
  if (text.length > MAX_RESULT_CHARS) text = text.slice(0, MAX_RESULT_CHARS) + `\n[truncated by OCP at ${MAX_RESULT_CHARS} characters]`;
  return r?.isError ? toolError(text || "the tool failed") : { content: [{ type: "text", text }] };
}

// The long-lived `claude mcp serve` child: newline-delimited JSON-RPC over stdio, calls multiplexed
// by id. Started on demand (and once at boot by server.mjs, so the first call does not pay the
// start), replaced when it dies or when it is older than maxAgeMs and idle (it holds the token it was
// started with). A child that dies young is not restarted for backoffMs, so a broken CLI cannot spin.
export class CliMcpChild {
  constructor({ spawnChild, log = () => {}, now = Date.now, callTimeoutMs = 120_000, maxInFlight = 2, maxQueue = 8,
    maxAgeMs = 3_600_000, backoffMs = 30_000, clientInfo = { name: "ocp", version: "0" } }) {
    Object.assign(this, { spawnChild, log, now, callTimeoutMs, maxInFlight, maxQueue, maxAgeMs, backoffMs, clientInfo });
    this.proc = null; this.ready = null; this.pending = new Map(); this.nextId = 1;
    this.inFlight = 0; this.queue = []; this.startedAt = 0; this.blockedUntil = 0; this.stopped = false;
  }

  async ensure() {
    if (this.ready) return this.ready;
    if (this.stopped) throw new Error("web tools are shutting down");
    if (this.now() < this.blockedUntil) throw new Error("web tools are restarting after a failure; try again shortly");
    this.ready = this.start().catch((e) => { this.kill(); this.blockedUntil = this.now() + this.backoffMs; throw e; });
    return this.ready;
  }

  async start() {
    const proc = await this.spawnChild();
    this.proc = proc; this.startedAt = this.now();
    let buf = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        const p = msg && msg.id !== undefined ? this.pending.get(msg.id) : null;
        if (p) { this.pending.delete(msg.id); clearTimeout(p.timer); p.resolve(msg); }
      }
    });
    proc.stderr?.on("data", () => { /* the CLI's own diagnostics: not a channel we read */ });
    proc.stdin.on("error", () => { /* surfaced by 'exit' */ });
    proc.on("exit", (code, signal) => {
      if (this.proc !== proc) return;
      const young = this.now() - this.startedAt < 10_000;
      this.log(young ? "warn" : "info", "web_tools_child_exit", { code, signal, ageMs: this.now() - this.startedAt });
      this.proc = null; this.ready = null;
      if (young && !this.stopped) this.blockedUntil = this.now() + this.backoffMs;
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error("the web tools process exited")); }
      this.pending.clear();
    });
    const init = await this.rpc("initialize", { protocolVersion: PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: this.clientInfo }, 60_000);
    if (init.error) throw new Error(`claude mcp serve refused initialize: ${init.error.message}`);
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    this.log("info", "web_tools_child_ready", { startMs: this.now() - this.startedAt });
  }

  send(msg) { this.proc.stdin.write(JSON.stringify(msg) + "\n"); }

  rpc(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.proc) return reject(new Error("the web tools process is not running"));
      const id = this.nextId++;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  // The only way anything reaches the child's tools. `cliTool` comes from WEB_TOOLS, never from a request.
  async call(cliTool, args) {
    if (!CLI_NAME[cliTool]) throw new Error(`not a web tool: ${cliTool}`);
    // Recycle only between calls: the child holds the token it was started with.
    if (this.proc && this.inFlight === 0 && this.now() - this.startedAt > this.maxAgeMs) {
      this.log("info", "web_tools_child_recycle", { ageMs: this.now() - this.startedAt });
      this.kill();
    }
    if (this.inFlight >= this.maxInFlight) {
      if (this.queue.length >= this.maxQueue) { const e = new Error("too many web tool calls at once; try again shortly"); e.busy = true; throw e; }
      await new Promise((r) => this.queue.push(r));
    }
    this.inFlight++;
    try {
      await this.ensure();
      return await this.rpc("tools/call", { name: cliTool, arguments: args }, this.callTimeoutMs);
    } finally {
      this.inFlight--;
      const next = this.queue.shift();
      if (next) next();
    }
  }

  kill() {
    const p = this.proc;
    this.proc = null; this.ready = null;
    if (p) { try { p.kill("SIGTERM"); } catch { /* already gone */ } }
    for (const [, x] of this.pending) { clearTimeout(x.timer); x.reject(new Error("the web tools process was stopped")); }
    this.pending.clear();
  }

  stop() { this.stopped = true; this.kill(); }
}

// One stateless Streamable-HTTP MCP POST. Returns { status, body } (body null = no content).
// `child` needs call(cliTool, args); `enabled` is a Set of MCP tool names (parseWebTools).
// Metering (ADR 0029 decision 8) happens only for a call that passed validation: `quota()` returns a
// message when the key has used up its quota (the call is then refused with 429 and not recorded), and
// `record()` is told about every call handed to the child, once, whatever its outcome.
// `hide` (hostPathHider) runs on every text that comes from the child or from a failure to run it.
export async function handleMcpPost(raw, { enabled, child, version = "0", log = () => {}, keyName = null, quota = () => null, record = () => {}, hide = (t) => t }) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return { status: 400, body: rpcError(null, -32700, "parse error") }; }
  if (Array.isArray(msg)) return { status: 400, body: rpcError(null, -32600, "batched requests are not supported") };
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { status: 400, body: rpcError(msg?.id, -32600, "invalid request") };
  }
  if (msg.id === undefined || msg.id === null) return { status: 202, body: null }; // notification
  const { id, method } = msg;
  const params = msg.params && typeof msg.params === "object" ? msg.params : {};

  if (method === "initialize") {
    const asked = params.protocolVersion;
    return { status: 200, body: { jsonrpc: "2.0", id, result: {
      protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "ocp-web-tools", version },
    } } };
  }
  if (method === "ping") return { status: 200, body: { jsonrpc: "2.0", id, result: {} } };
  if (method === "tools/list") {
    return { status: 200, body: { jsonrpc: "2.0", id, result: { tools: [...enabled].map((n) => WEB_TOOLS[n].definition) } } };
  }
  if (method !== "tools/call") return { status: 200, body: rpcError(id, -32601, `method not found: ${method}`) };

  const name = params.name;
  if (typeof name !== "string" || !enabled.has(name)) return { status: 200, body: rpcError(id, -32602, `unknown tool: ${String(name)}`) };
  const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
  const built = WEB_TOOLS[name].build(args);
  if (typeof built === "string") return { status: 200, body: rpcError(id, -32602, `invalid arguments for ${name}: ${built}`) };

  const refused = quota();
  if (refused) return { status: 429, body: rpcError(id, -32000, refused) };

  const t0 = Date.now();
  const done = (result) => {
    record({ tool: name, promptChars: JSON.stringify(built).length, responseChars: result.isError ? 0 : result.content[0].text.length,
      elapsedMs: Date.now() - t0, success: !result.isError });
    return { status: 200, body: { jsonrpc: "2.0", id, result } };
  };
  try {
    const r = await child.call(WEB_TOOLS[name].cli, built);
    if (r.error) {
      log("warn", "web_tool_error", { tool: name, key: keyName, elapsed: Date.now() - t0, message: String(r.error.message).slice(0, 200) });
      return done(toolError(hide(`the web tool failed: ${r.error.message}`)));
    }
    const result = shapeResult(r.result, hide);
    log(result.isError ? "warn" : "info", result.isError ? "web_tool_error" : "web_tool_ok", { tool: name, key: keyName, elapsed: Date.now() - t0 });
    return done(result);
  } catch (e) {
    log("warn", "web_tool_error", { tool: name, key: keyName, elapsed: Date.now() - t0, message: String(e.message).slice(0, 200) });
    return done(toolError(hide(String(e.message))));
  }
}
