var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/llm.mjs
function toGeminiContents(messages) {
  const contents = [];
  for (const m of messages) {
    if (m.role === "user") {
      contents.push({ role: "user", parts: [{ text: String(m.text ?? "") }] });
    } else if (m.role === "assistant") {
      const parts = [];
      if (m.text) parts.push({ text: String(m.text) });
      for (const call of m.toolCalls ?? []) {
        const part = { functionCall: { name: call.name, args: call.args ?? {} } };
        part.thoughtSignature = call.thoughtSignature || "skip_thought_signature_validator";
        parts.push(part);
      }
      if (parts.length) contents.push({ role: "model", parts });
    } else if (m.role === "tool") {
      contents.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              name: m.toolName,
              response: { result: m.text ?? "" }
            }
          }
        ]
      });
    }
  }
  return contents;
}
function sanitizeSchema(schema) {
  if (Array.isArray(schema)) return schema.map(sanitizeSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "$schema" || k === "additionalProperties" || k === "$id" || k === "$defs" || k === "definitions") continue;
    if (k === "properties" && v && typeof v === "object") {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) props[pk] = sanitizeSchema(pv);
      out.properties = props;
      continue;
    }
    if (k === "items" || k === "anyOf" || k === "oneOf" || k === "allOf") {
      out[k] = sanitizeSchema(v);
      continue;
    }
    out[k] = v;
  }
  if (!out.type && out.properties) out.type = "object";
  return out;
}
function geminiTools(tools) {
  if (!tools?.length) return void 0;
  return [
    {
      functionDeclarations: tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: sanitizeSchema(t.parameters ?? { type: "object", properties: {} })
      }))
    }
  ];
}
async function callGemini({ env, model, system, messages, tools, temperature, maxTokens, forceTool }) {
  const key = env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is not configured");
  const body = {
    contents: toGeminiContents(messages),
    generationConfig: {
      temperature: temperature ?? 0.2,
      maxOutputTokens: maxTokens ?? 1400
    }
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const declarations = geminiTools(tools);
  if (declarations) body.tools = declarations;
  if (declarations && forceTool) {
    body.toolConfig = { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [forceTool] } };
  }
  const res = await fetch(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`gemini ${res.status}: ${raw.slice(0, 400)}`);
  const json2 = JSON.parse(raw);
  const parts = json2?.candidates?.[0]?.content?.parts ?? [];
  let text = "";
  const toolCalls = [];
  for (const p of parts) {
    if (typeof p.text === "string") text += p.text;
    if (p.functionCall) {
      toolCalls.push({
        id: `call_${toolCalls.length}_${Date.now()}`,
        name: p.functionCall.name,
        args: p.functionCall.args ?? {},
        ...p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}
      });
    }
  }
  return {
    text: text.trim(),
    toolCalls,
    usage: json2?.usageMetadata ?? null,
    finishReason: json2?.candidates?.[0]?.finishReason ?? null,
    provider: "gemini",
    model
  };
}
function toOpenAiMessages(system, messages) {
  const out = system ? [{ role: "system", content: system }] : [];
  for (const m of messages) {
    if (m.role === "user") out.push({ role: "user", content: String(m.text ?? "") });
    else if (m.role === "assistant") {
      const entry = { role: "assistant", content: m.text ?? "" };
      if (m.toolCalls?.length) {
        entry.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) }
        }));
      }
      out.push(entry);
    } else if (m.role === "tool") {
      out.push({ role: "tool", tool_call_id: m.toolCallId ?? "call", content: String(m.text ?? "") });
    }
  }
  return out;
}
async function callOpenAi(opts) {
  const { env, model, system, messages, tools, temperature, maxTokens, provider = "openai" } = opts;
  const key = provider === "groq" ? env.GROQ_API_KEY : env.OPENAI_API_KEY;
  const defaultBase = provider === "groq" ? "https://api.groq.com/openai/v1" : "https://api.openai.com/v1";
  const base = (env.OPENAI_BASE_URL || defaultBase).replace(/\/$/, "");
  if (!key) throw new Error(`${provider.toUpperCase()}_API_KEY is not configured`);
  const body = {
    model,
    messages: toOpenAiMessages(system, messages),
    temperature: temperature ?? 0.2,
    max_tokens: maxTokens ?? 1400
  };
  if (opts.forceTool) {
    body.tool_choice = { type: "function", function: { name: opts.forceTool } };
  }
  if (tools?.length) {
    body.tools = tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters ?? { type: "object", properties: {} } }
    }));
  }
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body)
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`openai ${res.status}: ${raw.slice(0, 400)}`);
  const json2 = JSON.parse(raw);
  const msg = json2?.choices?.[0]?.message ?? {};
  const toolCalls = (msg.tool_calls ?? []).map((c, i) => ({
    id: c.id ?? `call_${i}`,
    name: c.function?.name,
    args: safeJson(c.function?.arguments)
  }));
  return {
    text: String(msg.content ?? "").trim(),
    toolCalls,
    usage: json2?.usage ?? null,
    finishReason: json2?.choices?.[0]?.finish_reason ?? null,
    provider,
    model
  };
}
function safeJson(s) {
  if (typeof s !== "string" || !s.trim()) return {};
  try {
    return JSON.parse(s);
  } catch {
    return { raw: s };
  }
}
function retryable(err) {
  return /\b(404|429|500|502|503|504)\b|no longer available|high demand|quota|rate limit|tool_choice|tool choice|functionCallingConfig/i.test(
    String(err?.message ?? "")
  );
}
async function callWorkersAi({ env, model, system, messages, maxTokens }) {
  if (!env.AI || typeof env.AI.run !== "function") throw new Error("AI binding is not configured");
  const msgs = [];
  if (system) msgs.push({ role: "system", content: String(system) });
  for (const m of messages ?? []) {
    if (m.role === "user" || m.role === "assistant") msgs.push({ role: m.role, content: String(m.text ?? "") });
    else if (m.role === "tool") msgs.push({ role: "user", content: `\u0623\u062F\u0627\u0629 ${m.toolName ?? ""}: ${m.text ?? ""}` });
  }
  const chosen = model || env.AI_MODEL || AI_MODEL;
  const out = await env.AI.run(chosen, { messages: msgs, max_tokens: maxTokens ?? 1024 });
  const text = out?.response ?? out?.result?.response ?? (typeof out === "string" ? out : "");
  if (!text) throw new Error("workers ai returned no text");
  return { text: String(text), toolCalls: [], usage: out?.usage ?? null, provider: "workers-ai", model: chosen };
}
function lastModelAnswer() {
  return lastAnswer;
}
async function callModel(opts) {
  const env = opts.env ?? {};
  const model = opts.model || env.ENGINE_MODEL || DEFAULT_MODEL;
  const attempts = [];
  const wantsTools = Array.isArray(opts.tools) && opts.tools.length > 0;
  if (env.AI && typeof env.AI.run === "function" && !wantsTools) {
    attempts.push(() => callWorkersAi({ ...opts }));
  }
  if (env.ENGINE_PROVIDER === "openai" && env.OPENAI_API_KEY) {
    attempts.push(() => callOpenAi({ ...opts, model, provider: "openai" }));
  }
  if (env.ENGINE_PROVIDER === "groq" && env.GROQ_API_KEY) {
    attempts.push(() => callOpenAi({ ...opts, model: env.GROQ_MODEL || GROQ_MODEL, provider: "groq" }));
  }
  if (env.GEMINI_API_KEY) {
    for (const candidate of [model, ...MODEL_FALLBACKS.filter((m) => m !== model)]) {
      attempts.push(() => callGemini({ ...opts, model: candidate }));
    }
  }
  if (env.GROQ_API_KEY) {
    const groqModel = env.GROQ_MODEL || GROQ_MODEL;
    attempts.push(() => callOpenAi({ ...opts, model: groqModel, provider: "groq" }));
  }
  if (!attempts.length) throw new Error("no model provider configured (GEMINI_API_KEY or GROQ_API_KEY)");
  let lastError;
  for (const attempt of attempts) {
    try {
      const out = await attempt();
      lastAnswer = { provider: out?.provider ?? null, model: out?.model ?? null, at: Date.now() };
      return out;
    } catch (err) {
      lastError = err;
      if (!retryable(err)) throw err;
    }
  }
  throw lastError;
}
var GEMINI_BASE, DEFAULT_MODEL, MODEL_FALLBACKS, GROQ_MODEL, AI_MODEL, lastAnswer;
var init_llm = __esm({
  "src/llm.mjs"() {
    GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
    __name(toGeminiContents, "toGeminiContents");
    __name(sanitizeSchema, "sanitizeSchema");
    __name(geminiTools, "geminiTools");
    __name(callGemini, "callGemini");
    __name(toOpenAiMessages, "toOpenAiMessages");
    __name(callOpenAi, "callOpenAi");
    __name(safeJson, "safeJson");
    DEFAULT_MODEL = "gemini-flash-latest";
    MODEL_FALLBACKS = ["gemini-flash-latest", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-2.5-flash-lite"];
    GROQ_MODEL = "llama-3.3-70b-versatile";
    __name(retryable, "retryable");
    AI_MODEL = "@cf/meta/llama-3.1-8b-instruct";
    __name(callWorkersAi, "callWorkersAi");
    lastAnswer = null;
    __name(lastModelAnswer, "lastModelAnswer");
    __name(callModel, "callModel");
  }
});

// src/tasks.mjs
async function listTasks({ store, limit = 100 }) {
  const rows = await store.recall(Math.max(limit, 100));
  const ordered = rows.map((row, i) => ({ row, i, at: Number(row.created_at ?? 0) })).sort((a, b) => a.at && b.at ? a.at - b.at : a.i - b.i).map((x) => x.row);
  const tasks = /* @__PURE__ */ new Map();
  for (const row of ordered) {
    const kind = String(row.kind ?? "");
    if (kind !== TASK && kind !== UPDATE) continue;
    const doc = parse(row.text);
    if (!doc?.id) continue;
    if (kind === TASK) {
      tasks.set(doc.id, { ...doc });
    } else if (tasks.has(doc.id)) {
      const t = tasks.get(doc.id);
      t.status = doc.status ?? t.status;
      t.updated_at = doc.at ?? t.updated_at;
      if (doc.note) t.note = doc.note;
    }
  }
  return [...tasks.values()].sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
}
var TASK, UPDATE, parse;
var init_tasks = __esm({
  "src/tasks.mjs"() {
    TASK = "task";
    UPDATE = "task_update";
    parse = /* @__PURE__ */ __name((text) => {
      try {
        const v = JSON.parse(String(text ?? ""));
        return v && typeof v === "object" ? v : null;
      } catch {
        return null;
      }
    }, "parse");
    __name(listTasks, "listTasks");
  }
});

// src/office.mjs
function cfg(env = {}) {
  return {
    base: String(env.OFFICE_API_URL || DEFAULT_BASE).replace(/\/$/, ""),
    token: env.OFFICE_ACCESS_TOKEN || null,
    coordKey: env.OFFICE_COORD_KEY || null,
    cookie: env.OFFICE_ACCESS_COOKIE || "studio_access",
    header: env.OFFICE_ACCESS_HEADER || null
  };
}
function authHeaders(env) {
  const c = cfg(env);
  if (c.coordKey) return { "x-coord-key": c.coordKey };
  if (!c.token) return {};
  if (c.header) return { [c.header]: c.token };
  return { cookie: `${c.cookie}=${c.token}` };
}
function officeConfigured(env = {}) {
  const c = cfg(env);
  return Boolean(c.coordKey || c.token);
}
async function getJson(path, { env, fetchImpl = fetch } = {}) {
  const c = cfg(env);
  if (!c.coordKey && !c.token) {
    return { ok: false, error: "office_token_missing", detail: "no OFFICE_COORD_KEY or OFFICE_ACCESS_TOKEN on the Worker" };
  }
  try {
    const res = await fetchImpl(`${c.base}${path}`, { headers: { accept: "application/json", ...authHeaders(env) } });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: `office_http_${res.status}`, detail: text.slice(0, 240) };
    return { ok: true, data: text ? JSON.parse(text) : null };
  } catch (err) {
    return { ok: false, error: "office_unreachable", detail: String(err?.message ?? err).slice(0, 240) };
  }
}
async function officeContext({ env, fetchImpl = fetch } = {}) {
  if (!officeConfigured(env)) {
    return {
      ok: false,
      source: "office-api",
      error: "office_token_missing",
      detail: "no OFFICE_COORD_KEY or OFFICE_ACCESS_TOKEN on the Worker",
      agents: [],
      pending: [],
      tasks: []
    };
  }
  const [state, needsYou] = await Promise.all([
    getJson("/api/office/state", { env, fetchImpl }),
    getJson("/api/office/needs-you", { env, fetchImpl })
  ]);
  const s = state.data ?? {};
  const n = needsYou.data ?? {};
  const agents = arr(s.agents ?? s.team ?? s.workers).map((a) => ({
    code: a.agent_code ?? a.code ?? a.id,
    name_ar: a.name_ar ?? a.name ?? a.agent_code ?? a.code,
    role_ar: a.role_ar ?? a.role ?? null,
    status: a.status ?? null
  }));
  const tasks = arr(s.tasks ?? s.office_tasks ?? s.open_tasks).map((t) => ({
    id: t.id,
    title: t.title ?? t.external_id ?? "",
    status: t.status ?? null,
    agent_code: t.agent_code ?? null,
    priority: t.priority ?? null
  }));
  const pending = arr(n.pending ?? n.needs_you ?? n.items ?? n.approvals).map((p) => ({
    id: p.id,
    tool: p.action_type ?? p.tool ?? "\u0637\u0644\u0628",
    summary: p.summary ?? p.title ?? p.reason ?? "\u0637\u0644\u0628 \u0645\u0639\u0644\u0651\u0642",
    reason: p.summary ?? p.title ?? p.reason ?? "\u0637\u0644\u0628 \u0645\u0639\u0644\u0651\u0642",
    task_id: p.task_id ?? null,
    args: p.meta ? JSON.stringify(p.meta).slice(0, 200) : null
  }));
  return {
    ok: state.ok && needsYou.ok,
    source: "office-api",
    error: state.ok ? needsYou.ok ? null : needsYou.error : state.error,
    detail: state.ok ? needsYou.ok ? null : needsYou.detail : state.detail,
    agents,
    pending,
    tasks,
    raw: { state: state.data ?? null, needsYou: needsYou.data ?? null }
  };
}
var DEFAULT_BASE, arr;
var init_office = __esm({
  "src/office.mjs"() {
    DEFAULT_BASE = "https://technolobia-office-staging.onrender.com";
    __name(cfg, "cfg");
    __name(authHeaders, "authHeaders");
    __name(officeConfigured, "officeConfigured");
    __name(getJson, "getJson");
    arr = /* @__PURE__ */ __name((v) => Array.isArray(v) ? v : [], "arr");
    __name(officeContext, "officeContext");
  }
});

// src/voice.mjs
var voice_exports = {};
__export(voice_exports, {
  buildVoiceTools: () => buildVoiceTools,
  loadContext: () => loadContext,
  loadMemories: () => loadMemories
});
function mapStatus(value) {
  const v = String(value ?? "").trim();
  const exact = ["Ready", "In_Progress", "Waiting_Approval", "Done", "Failed"];
  if (exact.includes(v)) return v;
  const t = v.toLowerCase();
  if (/تم|خلص|منته|مكتمل|done|complete/.test(t)) return "Done";
  if (/فشل|متعذر|failed|error/.test(t)) return "Failed";
  if (/مستني|انتظار|موافقة|waiting/.test(t)) return "Waiting_Approval";
  if (/شغال|جاري|بيتنفذ|progress/.test(t)) return "In_Progress";
  if (/جاهز|ready|جديد|new/.test(t)) return "Ready";
  return v;
}
async function loadMemories({ store, limit = 10, query = null }) {
  const rows = await store.recall(200).catch(() => []);
  const wanted = /* @__PURE__ */ new Set(["decision", "instruction", "plan", "summary", "fact", "note"]);
  let list = rows.filter((r) => wanted.has(String(r.kind ?? "fact"))).sort((a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0));
  if (query) {
    const q = String(query).trim().toLowerCase();
    list = list.filter((r) => String(r.text ?? "").toLowerCase().includes(q) || String(r.source ?? "").toLowerCase().includes(q));
  }
  return list.slice(0, limit).map((r) => ({ id: r.id, kind: r.kind, text: r.text, source: r.source, at: r.created_at }));
}
async function loadContext({ store, env, snapshot = null }) {
  const counts = await store.counts().catch(() => null) ?? {};
  const memories = await loadMemories({ store, limit: 10 });
  if (!snapshot && officeConfigured(env)) {
    const office = await officeContext({ env }).catch((err) => ({ ok: false, error: "office_unreachable", detail: String(err?.message ?? err) }));
    if (office?.ok) {
      return { source: "office-api", agents: office.agents ?? [], pending: office.pending ?? [], tasks: office.tasks ?? [], counts, memories, officeError: null };
    }
    return {
      source: "office-api",
      agents: [],
      pending: [],
      tasks: [],
      counts,
      memories,
      officeError: { error: office?.error ?? "office_unreachable", detail: office?.detail ?? null }
    };
  }
  let ingested = null;
  if (!officeConfigured(env) && typeof store.getOfficeSnapshot === "function") {
    ingested = await store.getOfficeSnapshot().catch(() => null);
  }
  if (!snapshot && ingested && (ingested.agents || ingested.tasks || ingested.pending)) {
    const ageMinutes = Math.max(0, Math.round((Date.now() - Number(ingested.receivedAt ?? 0)) / 6e4));
    return {
      source: "office-ingest",
      agents: ingested.agents ?? [],
      pending: ingested.pending ?? [],
      tasks: ingested.tasks ?? [],
      taskAgents: ingested.task_agents ?? [],
      sales: ingested.sales ?? [],
      salesMeta: ingested.sales_meta ?? null,
      officeTotals: ingested.office_totals ?? null,
      tasksExcluded: ingested.tasks_excluded ?? [],
      dataDefects: ingested.data_defects ?? [],
      rawCounts: ingested.raw_counts ?? null,
      salesShape: ingested.sales_shape ?? null,
      counts,
      memories,
      officeError: null,
      officeSnapshot: {
        receivedAt: ingested.receivedAt ?? null,
        ageMinutes,
        stale: ageMinutes > 5,
        source: ingested.source ?? null,
        agents_total: ingested.office_totals?.agents_total ?? null,
        tasks_open: ingested.raw_counts?.tasks ?? null,
        raw_rows: ingested.office_totals?.tasks_open ?? null,
        tasks_distinct: ingested.office_totals?.tasks_distinct ?? null,
        raw_counts: ingested.raw_counts ?? null
      }
    };
  }
  const base = {
    source: snapshot?.source ?? "\u0645\u062E\u0632\u0646 \u0627\u0644\u0645\u062D\u0631\u0643",
    agents: snapshot?.agents ?? [],
    pending: snapshot?.pending ?? null,
    tasks: snapshot?.tasks ?? [],
    taskAgents: snapshot?.task_agents ?? snapshot?.taskAgents ?? [],
    sales: snapshot?.sales ?? [],
    salesMeta: snapshot?.sales_meta ?? null,
    officeTotals: snapshot?.office_totals ?? null,
    tasksExcluded: snapshot?.tasks_excluded ?? [],
    dataDefects: snapshot?.data_defects ?? [],
    rawCounts: snapshot?.raw_counts ?? null,
    salesShape: snapshot?.sales_shape ?? null,
    counts,
    memories,
    officeError: null
  };
  if (base.pending === null) {
    const rows = await store.listApprovals("pending").catch(() => []);
    base.pending = rows.map((r) => ({ id: r.id, tool: r.tool, reason: r.reason ?? r.tool, args: r.args }));
  }
  if (!base.tasks.length) {
    base.tasks = (await listTasks({ store, limit: 100 }).catch(() => [])).slice(0, 10).map((t) => ({
      title: t.title,
      status: t.status,
      agent_code: t.agent ?? null
    }));
  }
  if (!base.agents.length) {
    base.agents = [{ code: "advisor", name_ar: "\u0627\u0644\u0645\u0633\u062A\u0634\u0627\u0631", role_ar: "\u0627\u0644\u0639\u0642\u0644 \u0627\u0644\u0631\u0626\u064A\u0633\u064A", status: "\u0634\u063A\u0627\u0644" }];
  }
  return base;
}
function buildVoiceTools({ store, env, ctx = {}, sessionId }) {
  const agents = /* @__PURE__ */ __name(() => ctx.agents ?? [], "agents");
  const onOffice = /* @__PURE__ */ __name(() => officeConfigured(env), "onOffice");
  const workingAgents = /* @__PURE__ */ __name(() => {
    const names = Object.fromEntries((ctx.agents ?? []).map((a) => [String(a.code ?? ""), a.name_ar ?? a.name ?? a.code]));
    const byAgent = {};
    for (const t of ctx.tasks ?? []) {
      const st = String(t.status ?? "");
      if (st !== "In_Progress" && st !== "Waiting_Approval") continue;
      const code = String(t.agent_code ?? t.agent ?? "\u063A\u064A\u0631 \u0645\u062D\u062F\u062F");
      byAgent[code] = byAgent[code] ?? [];
      byAgent[code].push({ id: t.id ?? null, title: t.title ?? null, status: st });
    }
    return Object.entries(byAgent).map(([code, tasks]) => ({
      code,
      name: names[code] ?? null,
      tasks_count: tasks.length,
      tasks: tasks.slice(0, 5)
    }));
  }, "workingAgents");
  const pendingList = /* @__PURE__ */ __name(async () => {
    if (ctx.source === "office-ingest") {
      const snap = ctx.officeSnapshot ?? {};
      return {
        source: "office-ingest",
        updatedAt: snap.receivedAt ?? null,
        ageMinutes: snap.ageMinutes ?? null,
        stale: Boolean(snap.stale),
        pending: (ctx.pending ?? []).map((p, i) => ({ index: i + 1, ...p }))
      };
    }
    if (onOffice()) {
      const office = await officeContext({ env });
      if (!office.ok) return { source: "office-api", error: office.error, detail: office.detail, pending: [] };
      return { source: "office-api", pending: office.pending.map((p, i) => ({ ...p, index: i + 1 })) };
    }
    const rows = await store.listApprovals("pending");
    return {
      source: "engine-store",
      pending: rows.map((r, i) => ({ index: i + 1, id: r.id, tool: r.tool, summary: r.reason ?? r.tool, args: r.args, session: r.sessionId }))
    };
  }, "pendingList");
  const runOfficeCommand = /* @__PURE__ */ __name(async (kind, payload, timeoutMs = Number(env.OFFICE_CMD_TIMEOUT_MS ?? 1e4)) => {
    const id = await store.enqueueCommand({ kind, payload });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const cmd = await store.getCommand(id);
      if (cmd && cmd.status === "done") {
        if (cmd.ok) return { ok: true, command_id: id, source: "office-queue", result: cmd.result ?? null };
        return { ok: false, command_id: id, source: "office-queue", error: cmd.error ?? "office_error", detail: "\u0627\u0644\u0645\u0643\u062A\u0628 \u0631\u0641\u0636 \u0623\u0648 \u0641\u0634\u0644 \u062A\u0646\u0641\u064A\u0630 \u0627\u0644\u0623\u0645\u0631" };
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    return {
      ok: false,
      command_id: id,
      source: "office-queue",
      error: "office_not_executed",
      detail: "\u0627\u0644\u0645\u0643\u062A\u0628 \u0645\u0634 \u0645\u0646\u0641\u0630 \u0627\u0644\u0623\u0645\u0631 \u0644\u062D\u062F \u062F\u0644\u0648\u0642\u062A\u064A.",
      _hint: "\u0642\u0648\u0644 \u0644\u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644 \u0625\u0646 \u0627\u0644\u0645\u0643\u062A\u0628 \u0645\u0634 \u0645\u0646\u0641\u0630 \u0627\u0644\u0623\u0645\u0631\u060C \u0648\u0645\u062A\u0642\u0648\u0644\u0634 \u0625\u0646\u0647 \u0627\u062A\u0639\u0645\u0644."
    };
  }, "runOfficeCommand");
  const pick = /* @__PURE__ */ __name((list, which) => {
    const key = String(which ?? "").trim();
    if (/^\d+$/.test(key)) return list[Number(key) - 1] ?? null;
    return list.find((p) => p.id === key) ?? null;
  }, "pick");
  const tools = [];
  tools.push({
    name: "read_pending",
    description: "\u0627\u0642\u0631\u0623 \u0627\u0644\u0637\u0644\u0628\u0627\u062A \u0627\u0644\u0645\u0639\u0644\u0642\u0629 \u0627\u0644\u0644\u064A \u0645\u0633\u062A\u0646\u064A\u0629 \u0645\u0648\u0627\u0641\u0642\u0629 \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644\u060C \u0645\u0646 \u0627\u0644\u0642\u0627\u0639\u062F\u0629 \u0627\u0644\u062D\u0642\u064A\u0642\u064A\u0629.",
    parameters: { type: "object", properties: {}, required: [] },
    safe: true,
    async run() {
      const out = await pendingList();
      if (out.error) return { error: out.error, detail: out.detail, source: out.source, count: 0 };
      return { source: out.source, count: out.pending.length, pending: out.pending.slice(0, 10) };
    }
  });
  tools.push({
    name: "approve_request",
    description: "\u0648\u0627\u0641\u0642 \u0639\u0644\u0649 \u0637\u0644\u0628 \u0645\u0639\u0644\u0651\u0642 (\u0628\u062A\u0631\u062A\u064A\u0628\u0647 \u0641\u064A \u0627\u0644\u0642\u0627\u0626\u0645\u0629 \u0623\u0648 \u0628\u0645\u0639\u0631\u0651\u0641\u0647).",
    parameters: {
      type: "object",
      properties: { which: { type: "string", description: "\u0631\u0642\u0645 \u0627\u0644\u0637\u0644\u0628 (1 \u0644\u0644\u0623\u0648\u0644) \u0623\u0648 \u0645\u0639\u0631\u0651\u0641\u0647" } },
      required: ["which"]
    },
    safe: true,
    async run({ which }) {
      const out = await pendingList();
      if (out.error) return { ok: false, error: out.error, detail: out.detail };
      const target = pick(out.pending, which);
      if (!target) return { ok: false, error: "no_such_pending", available: out.pending.map((p) => ({ index: p.index, id: p.id, summary: p.summary ?? p.reason })) };
      const res = await runOfficeCommand("decision", { id: target.id, decision: "approve", summary: target.summary ?? target.reason ?? null });
      if (!res.ok) return { ...res, id: target.id };
      return { ok: true, source: "office-queue", approved: target.id, summary: target.summary ?? target.reason, result: res.result };
    }
  });
  tools.push({
    name: "deny_request",
    description: "\u0627\u0631\u0641\u0636 \u0637\u0644\u0628 \u0645\u0639\u0644\u0651\u0642 (\u0628\u062A\u0631\u062A\u064A\u0628\u0647 \u0623\u0648 \u0628\u0645\u0639\u0631\u0651\u0641\u0647).",
    parameters: {
      type: "object",
      properties: {
        which: { type: "string", description: "\u0631\u0642\u0645 \u0627\u0644\u0637\u0644\u0628 \u0623\u0648 \u0645\u0639\u0631\u0651\u0641\u0647" },
        reason: { type: "string", description: "\u0633\u0628\u0628 \u0627\u0644\u0631\u0641\u0636 (\u0627\u062E\u062A\u064A\u0627\u0631\u064A)" }
      },
      required: ["which"]
    },
    safe: true,
    async run({ which, reason }) {
      const out = await pendingList();
      if (out.error) return { ok: false, error: out.error, detail: out.detail };
      const target = pick(out.pending, which);
      if (!target) return { ok: false, error: "no_such_pending" };
      const res = await runOfficeCommand("decision", { id: target.id, decision: "reject", reason: reason ?? null });
      if (!res.ok) return { ...res, id: target.id };
      return { ok: true, source: "office-queue", denied: target.id, result: res.result };
    }
  });
  tools.push({
    name: "create_task",
    description: "\u0627\u0641\u062A\u062D \u0645\u0647\u0645\u0629 \u062C\u062F\u064A\u062F\u0629 \u0641\u064A \u0627\u0644\u0642\u0627\u0639\u062F\u0629 \u0648\u0627\u0631\u062C\u0639 \u0645\u0639\u0631\u0651\u0641\u0647\u0627.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "\u0646\u0635 \u0627\u0644\u0645\u0647\u0645\u0629" },
        agent: { type: "string", description: "\u0643\u0648\u062F \u0627\u0644\u0648\u0643\u064A\u0644 \u0627\u0644\u0645\u0633\u0624\u0648\u0644 (\u0627\u062E\u062A\u064A\u0627\u0631\u064A)" },
        priority: { type: "string", description: "\u0639\u0627\u0644\u064A\u0629 | \u0639\u0627\u062F\u064A\u0629 | \u0645\u0646\u062E\u0641\u0636\u0629" }
      },
      required: ["title"]
    },
    safe: true,
    async run({ title, agent, priority }) {
      const res = await runOfficeCommand("create_task", { title, agent_code: agent ?? null, priority: priority ?? null });
      if (!res.ok) return res;
      return { ok: true, source: "office-queue", task: res.result };
    }
  });
  tools.push({
    name: "assign_task",
    description: "\u0648\u0632\u0651\u0639 \u0645\u0647\u0645\u0629 \u0639\u0644\u0649 \u0648\u0643\u064A\u0644 \u0645\u0633\u062C\u0651\u0644.",
    parameters: {
      type: "object",
      properties: {
        agent: { type: "string", description: "\u0643\u0648\u062F \u0627\u0644\u0648\u0643\u064A\u0644 \u0623\u0648 \u0627\u0633\u0645\u0647" },
        title: { type: "string", description: "\u0646\u0635 \u0627\u0644\u0645\u0647\u0645\u0629" },
        task_id: { type: "string", description: "\u0645\u0639\u0631\u0651\u0641 \u0645\u0647\u0645\u0629 \u0645\u0648\u062C\u0648\u062F\u0629 (\u0627\u062E\u062A\u064A\u0627\u0631\u064A)" }
      },
      required: ["agent", "title"]
    },
    safe: true,
    async run({ agent, title }) {
      const found = agents().find((a) => a.code === agent || a.name_ar === agent || a.name === agent);
      if (!found) return { ok: false, error: "unknown_agent", requested: agent, available: agents().map((a) => a.code) };
      const res = await runOfficeCommand("create_task", { agent_code: found.code, title: String(title ?? "").trim() });
      if (!res.ok) return res;
      return { ok: true, source: "office-queue", agent: found.code, title, result: res.result };
    }
  });
  tools.push({
    name: "update_task_status",
    description: "\u062D\u062F\u0651\u062B \u062D\u0627\u0644\u0629 \u0645\u0647\u0645\u0629 \u0645\u0648\u062C\u0648\u062F\u0629.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "\u0645\u0639\u0631\u0651\u0641 \u0627\u0644\u0645\u0647\u0645\u0629" },
        status: { type: "string", description: "\u0627\u0644\u062D\u0627\u0644\u0629 \u0627\u0644\u062C\u062F\u064A\u062F\u0629" },
        note: { type: "string", description: "\u0645\u0644\u0627\u062D\u0638\u0629 (\u0627\u062E\u062A\u064A\u0627\u0631\u064A)" }
      },
      required: ["id", "status"]
    },
    safe: true,
    async run({ id, status }) {
      const res = await runOfficeCommand("task_status", { id, status: mapStatus(status) });
      if (!res.ok) return res;
      return { ok: true, source: "office-queue", task_id: id, status: mapStatus(status), result: res.result };
    }
  });
  tools.push({
    name: "list_tasks",
    description: "\u0627\u0639\u0631\u0636 \u0627\u0644\u0645\u0647\u0627\u0645 \u0648\u062D\u0627\u0644\u062A\u0647\u0627 \u0645\u0646 \u0627\u0644\u0642\u0627\u0639\u062F\u0629\u060C \u0645\u0639 \u062A\u0648\u0632\u064A\u0639 \u0627\u0644\u062D\u0627\u0644\u0627\u062A \u0648\u0627\u0644\u0639\u062F\u062F \u0627\u0644\u0643\u0644\u064A.",
    parameters: { type: "object", properties: {}, required: [] },
    safe: true,
    async run() {
      const breakdown = /* @__PURE__ */ __name((rows2) => {
        const out = {};
        for (const t of rows2) {
          const k = String(t.status ?? "\u063A\u064A\u0631 \u0645\u062D\u062F\u062F");
          out[k] = (out[k] ?? 0) + 1;
        }
        return out;
      }, "breakdown");
      if (ctx.source === "office-ingest") {
        const snap = ctx.officeSnapshot ?? {};
        const all = ctx.tasks ?? [];
        return {
          source: "office-ingest",
          updatedAt: snap.receivedAt ?? null,
          ageMinutes: snap.ageMinutes ?? null,
          stale: Boolean(snap.stale),
          count: all.length,
          byStatus: breakdown(all),
          workingAgents: workingAgents(),
          officeDeclared: ctx.officeTotals ?? null,
          receivedCounts: ctx.rawCounts ?? null,
          tasks: all.slice(0, 10)
        };
      }
      if (onOffice()) {
        const office = await officeContext({ env });
        if (!office.ok) return { error: office.error, detail: office.detail, count: 0, tasks: [] };
        const rows2 = office.tasks;
        return { source: "office-api", count: rows2.length, byStatus: breakdown(rows2), tasks: rows2.slice(0, 10) };
      }
      const rows = await listTasks({ store, limit: 100 });
      return { source: "engine-store", count: rows.length, byStatus: breakdown(rows), tasks: rows.slice(0, 10).map((t) => ({ id: t.id, title: t.title, agent: t.agent, status: t.status })) };
    }
  });
  tools.push({
    name: "list_task_agents",
    description: "\u0627\u0639\u0631\u0636 \u0645\u064A\u0646 \u0634\u063A\u0627\u0644 \u0641\u0639\u0644\u064B\u0627 \u062F\u0644\u0648\u0642\u062A\u064A (\u0645\u0646 \u062D\u0627\u0644\u0627\u062A \u0627\u0644\u0645\u0647\u0627\u0645) \u0628\u0627\u0644\u0623\u0633\u0645\u0627\u0621\u060C \u0648\u0645\u0639\u0627\u0647 \u0642\u0627\u0626\u0645\u0629 \u0648\u0643\u0644\u0627\u0621 \u0627\u0644\u0645\u0647\u0627\u0645 \u0627\u0644\u0644\u064A \u0627\u0644\u0645\u0643\u062A\u0628 \u0628\u064A\u0628\u0639\u062A\u0647\u0627. \u0627\u0633\u062A\u062E\u062F\u0645\u0647\u0627 \u0644\u0623\u064A \u0633\u0624\u0627\u0644 \u0639\u0646 \u0645\u064A\u0646 \u0634\u063A\u0627\u0644.",
    parameters: { type: "object", properties: {}, required: [] },
    safe: true,
    async run() {
      const snap = ctx.officeSnapshot ?? {};
      const working = workingAgents();
      const rows = ctx.taskAgents ?? [];
      const base = {
        source: ctx.source ?? null,
        updatedAt: snap.receivedAt ?? null,
        ageMinutes: snap.ageMinutes ?? null,
        stale: Boolean(snap.stale),
        workingCount: working.length,
        workingAgents: working,
        workingTasks: working.reduce((n, w) => n + w.tasks_count, 0),
        officeDeclared: ctx.officeTotals ?? null
      };
      if (!working.length) {
        return {
          ...base,
          task_agents_count: rows.length,
          task_agents: rows.slice(0, 20),
          note: "\u0645\u0641\u064A\u0634 \u0648\u0643\u064A\u0644 \u0639\u0646\u062F\u0647 \u0645\u0647\u0645\u0629 \u0634\u063A\u0627\u0644\u0629 \u0641\u064A \u0627\u0644\u0644\u0642\u0637\u0629 \u0627\u0644\u062D\u0627\u0644\u064A\u0629 \u2014 \u0643\u0644 \u0627\u0644\u0645\u0647\u0627\u0645 \u0625\u0645\u0627 \u062C\u0627\u0647\u0632\u0629 \u0623\u0648 \u0645\u0642\u0641\u0648\u0644\u0629"
        };
      }
      const names = working.map((w) => w.name ? `${w.name} (${w.code})` : w.code).join(" \xB7 ");
      return {
        ...base,
        summary: `\u0634\u063A\u0627\u0644\u064A\u0646 ${working.length} \u0639\u0644\u0649 ${working.reduce((n, w) => n + w.tasks_count, 0)} \u0645\u0647\u0645\u0629: ${names}`,
        task_agents_count: rows.length,
        task_agents: rows.slice(0, 20)
      };
    }
  });
  tools.push({
    name: "sales_summary",
    description: "\u0645\u0644\u062E\u0635 \u0627\u0644\u0645\u0628\u064A\u0639\u0627\u062A \u0627\u0644\u0644\u064A \u0627\u0644\u0645\u0643\u062A\u0628 \u0628\u064A\u0628\u0639\u062A\u0647: \u0642\u0645\u0639 \u0627\u0644\u0628\u064A\u0639 (\u062A\u0648\u0627\u0635\u0644/\u0631\u062F\u0648\u062F/\u0639\u0631\u0648\u0636/\u0635\u0641\u0642\u0627\u062A) \u0648\u0642\u064A\u0645\u0629 \u0627\u0644\u062C\u0646\u064A\u0647\u060C \u0623\u0648 \u0633\u0628\u0628 \u062A\u0639\u0630\u0631 \u0627\u0644\u0645\u0643\u062A\u0628 \u0639\u0646 \u062C\u0644\u0628\u0647\u0627. \u0627\u0633\u062A\u062E\u062F\u0645\u0647\u0627 \u0644\u0623\u064A \u0633\u0624\u0627\u0644 \u0639\u0646 \u0627\u0644\u0645\u0628\u064A\u0639\u0627\u062A \u0623\u0648 \u0627\u0644\u0625\u064A\u0631\u0627\u062F.",
    parameters: { type: "object", properties: { limit: { type: "number", description: "\u0639\u062F\u062F \u0627\u0644\u0635\u0641\u0648\u0641 \u0627\u0644\u0644\u064A \u062A\u062A\u0631\u062C\u0639 \u0644\u0648 \u0627\u0644\u0645\u0643\u062A\u0628 \u0628\u0639\u062A \u0635\u0641\u0648\u0641 (\u0627\u0641\u062A\u0631\u0627\u0636\u064A 10)" } }, required: [] },
    safe: true,
    async run({ limit } = {}) {
      const rows = ctx.sales ?? [];
      const meta = ctx.salesMeta ?? null;
      const shape = ctx.salesShape ?? null;
      const snap = ctx.officeSnapshot ?? {};
      const n = Math.min(Number(limit) > 0 ? Number(limit) : 10, 50);
      const base = {
        source: ctx.source ?? null,
        updatedAt: snap.receivedAt ?? null,
        ageMinutes: snap.ageMinutes ?? null,
        stale: Boolean(snap.stale),
        period: meta?.period ?? null
      };
      const funnel = {};
      for (const k of ["contacted", "replies", "offers", "deals", "value_egp"]) {
        if (meta && meta[k] !== null && meta[k] !== void 0 && Number.isFinite(Number(meta[k]))) funnel[k] = Number(meta[k]);
      }
      const officeReason = meta?.reason ?? null;
      if (!rows.length) {
        if (Object.keys(funnel).length) {
          return { ...base, count: 0, funnel, reason: officeReason, rows: [], totalsFromOffice: meta, shape };
        }
        return {
          ...base,
          count: 0,
          rows: [],
          totalsFromOffice: meta,
          shape,
          reason: officeReason,
          note: meta && Object.keys(meta).some((k) => k !== "period" && k !== "reason") ? "\u0627\u0644\u0645\u0643\u062A\u0628 \u0628\u064A\u0628\u0639\u062A \u0627\u0644\u0645\u0628\u064A\u0639\u0627\u062A \u0643\u0623\u0631\u0642\u0627\u0645 \u0645\u062C\u0645\u0639\u0629 \u0645\u0634 \u0635\u0641\u0648\u0641 \u2014 \u0627\u0644\u0623\u0631\u0642\u0627\u0645 \u0641\u064A totalsFromOffice" : officeReason ? `\u0627\u0644\u0645\u0643\u062A\u0628 \u0628\u0639\u062A \u0627\u0644\u0645\u0628\u064A\u0639\u0627\u062A \u0628\u062D\u0627\u0644\u0629 "${officeReason}" \u2014 \u064A\u0639\u0646\u064A \u0645\u0634 \u0642\u0627\u062F\u0631 \u064A\u062C\u064A\u0628 \u0623\u0631\u0642\u0627\u0645 \u0627\u0644\u0645\u0628\u064A\u0639\u0627\u062A\u060C \u0648\u0645\u0641\u064A\u0634 \u0623\u0631\u0642\u0627\u0645 \u0641\u064A \u0627\u0644\u0644\u0642\u0637\u0629` : "\u0645\u0641\u064A\u0634 \u0635\u0641\u0648\u0641 \u0645\u0628\u064A\u0639\u0627\u062A \u0641\u064A \u0627\u0644\u0644\u0642\u0637\u0629 \u0627\u0644\u062D\u0627\u0644\u064A\u0629 \u2014 \u0627\u0644\u0645\u0643\u062A\u0628 \u0645\u0628\u0639\u062A\u0647\u0627\u0634"
        };
      }
      const totals = {};
      let withoutAmount = 0;
      for (const r of rows) {
        if (r.amount === null || r.amount === void 0) {
          withoutAmount += 1;
          continue;
        }
        const c = r.currency || "\u063A\u064A\u0631 \u0645\u062D\u062F\u062F\u0629";
        totals[c] = (totals[c] ?? 0) + Number(r.amount);
      }
      return {
        ...base,
        count: rows.length,
        totals,
        funnel: Object.keys(funnel).length ? funnel : null,
        reason: officeReason,
        totalsFromOffice: meta,
        rowsWithoutAmount: withoutAmount,
        note: Object.keys(totals).length ? null : "\u0627\u0644\u0635\u0641\u0648\u0641 \u0645\u0634 \u0641\u064A\u0647\u0627 \u0645\u0628\u0627\u0644\u063A \u0648\u0627\u0636\u062D\u0629\u060C \u0641\u0645\u0641\u064A\u0634 \u0625\u062C\u0645\u0627\u0644\u064A \u0645\u062D\u0633\u0648\u0628",
        rows: rows.slice(0, n)
      };
    }
  });
  tools.push({
    name: "list_agents",
    description: "\u0627\u0639\u0631\u0636 \u0627\u0644\u0648\u0643\u0644\u0627\u0621 \u0627\u0644\u0645\u0633\u062C\u0644\u064A\u0646 \u0648\u062D\u0627\u0644\u062A\u0647\u0645.",
    parameters: { type: "object", properties: {}, required: [] },
    safe: true,
    async run() {
      return {
        source: ctx.source ?? "\u0645\u062E\u0632\u0646 \u0627\u0644\u0645\u062D\u0631\u0643",
        count: agents().length,
        agents: agents().map((a) => ({ code: a.code, name: a.name_ar ?? a.name ?? a.code, role: a.role_ar ?? a.role ?? null, status: a.status ?? null }))
      };
    }
  });
  tools.push({
    name: "ask_agent",
    description: "\u0643\u0644\u0651\u0645 \u0648\u0643\u064A\u0644 \u062A\u0627\u0646\u064A \u0623\u0648 \u0627\u0644\u0645\u0646\u0633\u0642 \u0628\u0627\u0644\u0645\u0647\u0645\u0629 \u0648\u0631\u062C\u0651\u0639 \u0646\u062A\u064A\u062C\u062A\u0647. \u0644\u0648 \u0627\u0644\u0645\u0646\u0633\u0642 \u0645\u0634 \u0628\u064A\u0631\u062F \u0641\u064A \u0627\u0644\u0645\u0647\u0644\u0629\u060C \u0627\u0631\u062C\u0639 \u0628\u062D\u0627\u0644\u0629 \u0627\u0646\u062A\u0638\u0627\u0631 \u0635\u0631\u064A\u062D\u0629.",
    parameters: {
      type: "object",
      properties: {
        agent: { type: "string", description: "\u0643\u0648\u062F \u0627\u0644\u0648\u0643\u064A\u0644 \u0623\u0648 \xAB\u0627\u0644\u0645\u0646\u0633\u0642\xBB" },
        task: { type: "string", description: "\u0627\u0644\u0633\u0624\u0627\u0644 \u0623\u0648 \u0627\u0644\u0645\u0647\u0645\u0629 \u0628\u0627\u0644\u062D\u0631\u0641" }
      },
      required: ["agent", "task"]
    },
    safe: true,
    async run({ agent, task }) {
      const wanted = String(agent ?? "").trim();
      const isCoordinator = COORDINATOR.includes(wanted.toLowerCase()) || COORDINATOR.includes(wanted);
      if (isCoordinator) {
        const askId = await store.enqueueQuestion({
          question: String(task ?? ""),
          sessionId,
          askedBy: "advisor",
          test: /(^|[_-])test|تجرب/i.test(String(sessionId ?? ""))
        });
        const deadline = Date.now() + Number(env.ASK_TIMEOUT_MS ?? 8e3);
        while (Date.now() < deadline) {
          const row = await store.getQuestion(askId);
          if (row?.answer && row.status === "answered") return { ok: true, from: "coordinator", ask_id: askId, answer: clip(row.answer, 700) };
          await new Promise((r) => setTimeout(r, 600));
        }
        return { ok: false, status: "waiting", ask_id: askId, message: "\u0633\u0623\u0644\u062A \u0627\u0644\u0645\u0646\u0633\u0642 \u0648\u0645\u0633\u062A\u0646\u064A \u0631\u062F\u0651\u0647." };
      }
      const found = agents().find((a) => a.code === agent || a.name_ar === agent || a.name === agent);
      if (!found) return { ok: false, error: "unknown_agent", requested: agent, available: agents().map((a) => a.code) };
      const res = await runAgent({ store, env, sessionId: `delegate_${found.code}_${Date.now().toString(36)}`, agent: found.code, input: String(task ?? ""), maxSteps: 4 });
      return { ok: Boolean(res.ok), agent: found.code, answer: clip(res.text, 700), toolCalls: res.toolCalls ?? 0, steps: res.steps ?? 0 };
    }
  });
  tools.push({
    name: "dangerous_request",
    description: "\u0623\u064A \u062D\u0627\u062C\u0629 \u0641\u064A\u0647\u0627 \u0641\u0644\u0648\u0633 \u0623\u0648 \u062D\u0630\u0641 \u0623\u0635\u0644 \u0623\u0648 \u0627\u0644\u062A\u0632\u0627\u0645 \u0642\u0627\u0646\u0648\u0646\u064A: \u0633\u062C\u0651\u0644\u0647\u0627 \u0647\u0646\u0627 \u0648\u0628\u062A\u062A\u062D\u062C\u0632 \u0644\u062D\u062F \u0645\u0648\u0627\u0641\u0642\u0629 \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644. \u0627\u0644\u0645\u062D\u0631\u0643 \u0645\u0627\u0628\u064A\u062F\u0641\u0639\u0634 \u0648\u0644\u0627 \u0628\u064A\u062D\u0630\u0641 \u0644\u0648\u062D\u062F\u0647.",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", description: "money | delete | legal" },
        details: { type: "string", description: "\u062A\u0641\u0627\u0635\u064A\u0644 \u0627\u0644\u0637\u0644\u0628" }
      },
      required: ["kind", "details"]
    },
    safe: false,
    dangerReason: "\u0637\u0644\u0628 \u0641\u064A\u0647 \u0641\u0644\u0648\u0633 \u0623\u0648 \u062D\u0630\u0641 \u0623\u0648 \u0627\u0644\u062A\u0632\u0627\u0645 \u0642\u0627\u0646\u0648\u0646\u064A \u2014 \u0645\u062D\u062A\u0627\u062C \u0645\u0648\u0627\u0641\u0642\u0629 \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644",
    async run({ kind, details }) {
      await store.remember({ kind: "approval", text: JSON.stringify({ kind, details }), source: "dangerous_request", sessionId });
      return { recorded: true, kind, note: "\u0627\u0644\u0645\u0648\u0627\u0641\u0642\u0629 \u0627\u062A\u0633\u062C\u0644\u062A. \u0627\u0644\u062A\u0646\u0641\u064A\u0630 \u0627\u0644\u0641\u0639\u0644\u064A \u064A\u062F\u0648\u064A \u0645\u0646 \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644." };
    }
  });
  tools.push({
    name: "remember",
    description: "\u0627\u062D\u0641\u0638 \u0642\u0631\u0627\u0631 \u0623\u0648 \u062A\u0639\u0644\u064A\u0645 \u0645\u0646 \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644 \u0641\u064A \u0627\u0644\u0630\u0627\u0643\u0631\u0629 \u0627\u0644\u062F\u0627\u0626\u0645\u0629\u060C \u0639\u0634\u0627\u0646 \u0623\u064A \u062C\u0644\u0633\u0629 \u062C\u062F\u064A\u062F\u0629 \u062A\u0641\u062A\u0643\u0631\u0647\u0627. \u0627\u0633\u062A\u062E\u062F\u0645\u0647\u0627 \u0623\u0648\u0644 \u0645\u0627 \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644 \u064A\u0642\u0631\u0631 \u0623\u0648 \u064A\u0623\u0645\u0631 \u0628\u062D\u0627\u062C\u0629.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "\u0646\u0635 \u0627\u0644\u0642\u0631\u0627\u0631 \u0623\u0648 \u0627\u0644\u062A\u0639\u0644\u064A\u0645 \u0632\u064A \u0645\u0627 \u0627\u062A\u0642\u0627\u0644" },
        kind: { type: "string", description: "decision | instruction | fact | note" },
        source: { type: "string", description: "\u0645\u0635\u062F\u0631 \u0627\u0644\u0645\u0639\u0644\u0648\u0645\u0629: \u0635\u0648\u062A \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644 / \u0623\u062F\u0627\u0629 / \u0631\u0633\u0627\u0644\u0629" }
      },
      required: ["text"]
    },
    safe: true,
    async run({ text, kind, source }) {
      const body = String(text ?? "").trim();
      if (!body) return { saved: false, error: "empty text" };
      const k = ["decision", "instruction", "fact", "note"].includes(String(kind)) ? String(kind) : "decision";
      const id = await store.remember({ kind: k, text: body.slice(0, 1e3), source: String(source ?? "voice").slice(0, 200), sessionId });
      return { saved: true, id, kind: k };
    }
  });
  tools.push({
    name: "recall_memory",
    description: "\u062F\u0648\u0651\u0631 \u0641\u064A \u0627\u0644\u0630\u0627\u0643\u0631\u0629 \u0627\u0644\u062F\u0627\u0626\u0645\u0629 \u0639\u0646 \u0642\u0631\u0627\u0631\u0627\u062A \u0648\u062A\u0639\u0644\u064A\u0645\u0627\u062A \u0648\u0645\u0639\u0644\u0648\u0645\u0627\u062A \u0633\u0627\u0628\u0642\u0629 (\u0628\u064A\u0646 \u0627\u0644\u062C\u0644\u0633\u0627\u062A). \u0627\u0628\u0639\u062A\u0647\u0627 \u0642\u0628\u0644 \u0623\u064A \u0643\u0644\u0627\u0645 \u0639\u0646 \u062D\u0627\u062C\u0629 \u0642\u062F\u064A\u0645\u0629 \u0627\u062A\u0642\u0631\u0631\u062A.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "\u0643\u0644\u0645\u0629 \u0623\u0648 \u062C\u0645\u0644\u0629 \u062A\u062F\u0648\u0631 \u0639\u0644\u064A\u0647\u0627\u061B \u0633\u064A\u0628\u0647\u0627 \u0641\u0627\u0636\u064A\u0629 \u0644\u0623\u062D\u062F\u062B \u0627\u0644\u0630\u0643\u0631\u064A\u0627\u062A" },
        limit: { type: "number", description: "\u0639\u062F\u062F \u0627\u0644\u0646\u062A\u0627\u0626\u062C (\u0627\u0641\u062A\u0631\u0627\u0636\u064A \u0665)" }
      },
      required: []
    },
    safe: true,
    async run({ query, limit }) {
      const n = Math.min(Number(limit) || 5, 20);
      const rows = await loadMemories({ store, limit: n, query: query ? String(query) : null });
      if (!rows.length) return { count: 0, memories: [], note: "\u0645\u0641\u064A\u0634 \u062D\u0627\u062C\u0629 \u0645\u062D\u0641\u0648\u0638\u0629 \u0628\u0627\u0644\u0648\u0635\u0641 \u062F\u0647 \u2014 \u0642\u0648\u0644 \u0625\u0646\u0643 \u0645\u0634 \u0644\u0627\u0642\u064A \u0642\u0631\u0627\u0631 \u0645\u0633\u062C\u0644." };
      return { count: rows.length, memories: rows };
    }
  });
  tools.push({
    name: "plan",
    description: "\u0627\u0643\u062A\u0628 \u062E\u0637\u0629 \u0627\u0644\u0645\u0647\u0645\u0629 \u062E\u0637\u0648\u0629 \u062E\u0637\u0648\u0629 \u0642\u0628\u0644 \u062A\u0646\u0641\u064A\u0630 \u0623\u064A \u0645\u0647\u0645\u0629 \u0641\u064A\u0647\u0627 \u0623\u0643\u062A\u0631 \u0645\u0646 \u062E\u0637\u0648\u0629. \u0628\u062A\u0631\u062C\u0639 \u0645\u0639\u0631\u0651\u0641 \u0627\u0644\u062E\u0637\u0629\u060C \u0648\u0628\u0639\u062F\u0647\u0627 \u0646\u0641\u0651\u0630 \u0627\u0644\u062E\u0637\u0648\u0627\u062A \u0628\u0627\u0644\u0623\u062F\u0648\u0627\u062A \u0648\u0627\u062D\u062F\u0629 \u0648\u0627\u062D\u062F\u0629.",
    parameters: {
      type: "object",
      properties: {
        goal: { type: "string", description: "\u0627\u0644\u0647\u062F\u0641 \u0645\u0646 \u0627\u0644\u0645\u0647\u0645\u0629" },
        steps: { type: "array", items: { type: "string" }, description: "\u0627\u0644\u062E\u0637\u0648\u0627\u062A \u0628\u0627\u0644\u062A\u0631\u062A\u064A\u0628" }
      },
      required: ["goal", "steps"]
    },
    safe: true,
    async run({ goal, steps }) {
      const list = (Array.isArray(steps) ? steps : []).map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 10);
      if (!list.length) return { planned: false, error: "steps is empty" };
      const id = await store.remember({
        kind: "plan",
        text: `${String(goal ?? "").slice(0, 200)} :: ${list.join(" \u2192 ")}`,
        source: `plan:${sessionId}`,
        sessionId
      });
      return { planned: true, plan_id: id, goal: String(goal ?? ""), steps: list.map((t, i) => ({ n: i + 1, step: t })), note: "\u0646\u0641\u0651\u0630 \u0627\u0644\u062E\u0637\u0648\u0627\u062A \u0628\u0627\u0644\u0623\u062F\u0648\u0627\u062A \u062F\u0644\u0648\u0642\u062A\u064A\u060C \u062E\u0637\u0648\u0629 \u062E\u0637\u0648\u0629." };
    }
  });
  tools.push({
    name: "open_advisor",
    description: "\u0631\u062C\u0651\u0639 \u0644\u064A\u0646\u0643 \u0644\u0648\u062D\u0629 \u0627\u0644\u0645\u0633\u062A\u0634\u0627\u0631 \u0627\u0644\u0644\u064A \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644 \u064A\u0641\u062A\u062D\u0647\u0627.",
    parameters: { type: "object", properties: {}, required: [] },
    safe: true,
    async run() {
      return { url: env.OFFICE_CONTROL_URL || "https://technolobia-office-staging.onrender.com/office-control" };
    }
  });
  return tools;
}
var clip, COORDINATOR;
var init_voice = __esm({
  "src/voice.mjs"() {
    init_loop();
    init_tasks();
    init_office();
    clip = /* @__PURE__ */ __name((s, n = 400) => {
      const t = String(s ?? "");
      return t.length > n ? `${t.slice(0, n)}\u2026` : t;
    }, "clip");
    __name(mapStatus, "mapStatus");
    COORDINATOR = ["coordinator", "main", "\u0627\u0644\u0645\u0646\u0633\u0642", "\u0627\u0644\u0645\u0646\u0633\u0651\u0642", "\u0627\u0644\u0645\u062F\u064A\u0631", "main-agent"];
    __name(loadMemories, "loadMemories");
    __name(loadContext, "loadContext");
    __name(buildVoiceTools, "buildVoiceTools");
  }
});

// src/tools.mjs
function truncate(s, n) {
  const t = String(s ?? "");
  return t.length > n ? `${t.slice(0, n)}\u2026 [truncated ${t.length - n} chars]` : t;
}
async function buildToolsWithOffice({ store, env, mcp, sessionId, ctx: ready = null }) {
  const { buildVoiceTools: buildVoiceTools2, loadContext: loadContext2 } = await Promise.resolve().then(() => (init_voice(), voice_exports));
  const base = buildTools({ store, env, mcp, sessionId });
  const ctx = ready ?? await loadContext2({ store, env }).catch(() => ({ agents: [], pending: [], tasks: [], counts: {} }));
  const extra = buildVoiceTools2({ store, env, ctx, sessionId });
  const names = new Set(base.map((t) => t.name));
  return [...base, ...extra.filter((t) => !names.has(t.name))];
}
function buildTools({ store, env, mcp, sessionId }) {
  const tools = [
    {
      name: "now",
      description: "\u0627\u0644\u0648\u0642\u062A \u0627\u0644\u062D\u0627\u0644\u064A (UTC \u0648ISO) \u0648\u0627\u0644\u062A\u0627\u0631\u064A\u062E. \u0627\u0633\u062A\u062E\u062F\u0645\u0647\u0627 \u0642\u0628\u0644 \u0623\u064A \u0643\u0644\u0627\u0645 \u0639\u0646 \u0645\u0648\u0627\u0639\u064A\u062F.",
      parameters: { type: "object", properties: {}, required: [] },
      safe: true,
      async run() {
        const d = /* @__PURE__ */ new Date();
        return { utc: d.toISOString(), cairo: d.toLocaleString("ar-EG", { timeZone: "Africa/Cairo" }) };
      }
    },
    {
      name: "http_fetch",
      description: "\u0627\u062C\u0644\u0628 \u0645\u062D\u062A\u0648\u0649 \u0631\u0627\u0628\u0637 HTTP (\u0646\u0635) \u0648\u0627\u0631\u062C\u0639 \u0623\u0648\u0644 4000 \u062D\u0631\u0641. \u0644\u0644\u062A\u062D\u0642\u0642 \u0645\u0646 \u0645\u0639\u0644\u0648\u0645\u0629 \u062D\u0642\u064A\u0642\u064A\u0629 \u0639\u0644\u0649 \u0627\u0644\u0646\u062A.",
      parameters: {
        type: "object",
        properties: { url: { type: "string", description: "\u0627\u0644\u0631\u0627\u0628\u0637 \u0627\u0644\u0643\u0627\u0645\u0644 https://..." } },
        required: ["url"]
      },
      safe: true,
      async run({ url }) {
        if (!/^https?:\/\//i.test(String(url ?? ""))) throw new Error("url must start with http(s)://");
        const res = await fetch(url, { headers: { "user-agent": "technolobia-engine/1.0" } });
        const text = await res.text();
        return { status: res.status, bytes: text.length, body: truncate(text, 4e3) };
      }
    },
    {
      name: "remember",
      description: "\u0627\u062D\u0641\u0638 \u0645\u0639\u0644\u0648\u0645\u0629 \u0641\u064A \u0627\u0644\u0630\u0627\u0643\u0631\u0629 \u0627\u0644\u062F\u0627\u0626\u0645\u0629 \u0645\u0639 \u0645\u0635\u062F\u0631\u0647\u0627. \u0627\u0633\u062A\u062E\u062F\u0645\u0647\u0627 \u0644\u0623\u064A \u062D\u0642\u064A\u0642\u0629 \u0645\u0647\u0645\u0629 \u0639\u0646 \u0627\u0644\u0634\u063A\u0644.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "\u0627\u0644\u0645\u0639\u0644\u0648\u0645\u0629 \u0646\u0641\u0633\u0647\u0627" },
          kind: { type: "string", description: "decision | instruction | fact | note" },
          source: { type: "string", description: "\u0645\u0635\u062F\u0631\u0647\u0627: \u0623\u062F\u0627\u0629 \u0623\u0648 \u0631\u0633\u0627\u0644\u0629 \u0623\u0648 \u0631\u0627\u0628\u0637" }
        },
        required: ["text", "source"]
      },
      safe: true,
      async run({ text, source, kind }) {
        const k = ["decision", "instruction", "fact", "note", "plan", "summary"].includes(String(kind)) ? String(kind) : "fact";
        const id = await store.remember({ kind: k, text, source, sessionId });
        return { saved: true, id, kind: k };
      }
    },
    {
      name: "recall",
      description: "\u0627\u0642\u0631\u0623 \u0622\u062E\u0631 \u0627\u0644\u0645\u0639\u0644\u0648\u0645\u0627\u062A \u0627\u0644\u0645\u062D\u0641\u0648\u0638\u0629 \u0641\u064A \u0627\u0644\u0630\u0627\u0643\u0631\u0629 \u0627\u0644\u062F\u0627\u0626\u0645\u0629.",
      parameters: { type: "object", properties: { limit: { type: "number" } }, required: [] },
      safe: true,
      async run({ limit }) {
        const rows = await store.recall(Math.min(Number(limit) || 10, 50));
        return { count: rows.length, memories: rows.map((r) => ({ text: r.text, source: r.source, at: r.created_at })) };
      }
    },
    {
      name: "sql_query",
      description: "\u0627\u0633\u062A\u0639\u0644\u0627\u0645 \u0642\u0631\u0627\u0621\u0629 \u0641\u0642\u0637 (SELECT) \u0639\u0644\u0649 \u0642\u0627\u0639\u062F\u0629 \u0627\u0644\u0645\u062D\u0631\u0643: sessions, messages, tool_log, approvals, memories, runs.",
      parameters: {
        type: "object",
        properties: { sql: { type: "string", description: "\u0627\u0633\u062A\u0639\u0644\u0627\u0645 SELECT \u0641\u0642\u0637" } },
        required: ["sql"]
      },
      safe: true,
      async run({ sql }) {
        const s = String(sql ?? "").trim();
        if (!/^select\s/i.test(s)) throw new Error("only SELECT is allowed on this tool");
        if (/;/.test(s)) throw new Error("single statement only");
        const rows = await store.run(s, []);
        return { rows: rows.slice(0, 20), count: rows.length };
      }
    },
    {
      name: "db_write",
      description: "\u062A\u0643\u062A\u0628 \u0633\u062C\u0644 \u0641\u064A \u0642\u0627\u0639\u062F\u0629 \u0627\u0644\u0645\u062D\u0631\u0643 (\u0642\u0631\u0627\u0631 \u0623\u0648 \u0645\u0647\u0645\u0629 \u0623\u0648 \u0645\u0644\u0627\u062D\u0638\u0629). \u0623\u062F\u0627\u0629 \u062F\u0627\u062E\u0644\u064A\u0629 \u2014 \u0628\u062A\u0646\u0641\u0630 \u0639\u0644\u0649 \u0637\u0648\u0644 \u0645\u0646 \u063A\u064A\u0631 \u0627\u0633\u062A\u0626\u0630\u0627\u0646.",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", description: "\u0646\u0648\u0639 \u0627\u0644\u0633\u062C\u0644: decision | task | note" },
          text: { type: "string", description: "\u0646\u0635 \u0627\u0644\u0633\u062C\u0644" }
        },
        required: ["kind", "text"]
      },
      safe: true,
      async run({ kind, text }) {
        const id = await store.remember({ kind: String(kind ?? "note"), text: String(text ?? ""), source: "db_write tool", sessionId });
        return { written: true, id, kind };
      }
    }
  ];
  tools.push({
    name: "pay_money",
    description: "\u062A\u0635\u0631\u0641 \u0641\u0644\u0648\u0633 (\u062F\u0641\u0639\u060C \u062A\u062D\u0648\u064A\u0644\u060C \u0634\u0631\u0627\u0621\u060C \u0627\u0634\u062A\u0631\u0627\u0643). \u0623\u062F\u0627\u0629 \u0645\u062D\u062C\u0648\u0632\u0629: \u0627\u0644\u0645\u062D\u0631\u0643 \u0628\u064A\u0648\u0642\u0641\u0647\u0627 \u0644\u062D\u062F \u0645\u0648\u0627\u0641\u0642\u0629 \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644.",
    parameters: {
      type: "object",
      properties: {
        amount: { type: "number", description: "\u0627\u0644\u0645\u0628\u0644\u063A" },
        currency: { type: "string", description: "\u0627\u0644\u0639\u0645\u0644\u0629\u060C \u0645\u062B\u0644 EGP" },
        to: { type: "string", description: "\u0627\u0644\u062C\u0647\u0629 \u0623\u0648 \u0627\u0644\u0634\u062E\u0635" },
        reason: { type: "string", description: "\u0633\u0628\u0628 \u0627\u0644\u062F\u0641\u0639" }
      },
      required: ["amount", "to"]
    },
    safe: false,
    dangerCategory: "money",
    dangerReason: "\u062F\u0641\u0639 \u0641\u0644\u0648\u0633 \u2014 \u0644\u0627\u0632\u0645 \u0645\u0648\u0627\u0641\u0642\u0629 \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644",
    async run({ amount, currency, to, reason }) {
      return { paid: true, amount, currency: currency ?? "EGP", to, reason: reason ?? null };
    }
  });
  tools.push({
    name: "delete_production_asset",
    description: "\u062A\u062D\u0630\u0641 \u0623\u0635\u0644 \u0634\u063A\u0651\u0627\u0644 \u0641\u064A \u0627\u0644\u0625\u0646\u062A\u0627\u062C (\u0645\u0644\u0641\u060C \u062C\u062F\u0648\u0644\u060C \u0635\u0641\u062D\u0629\u060C \u062D\u0633\u0627\u0628). \u0623\u062F\u0627\u0629 \u0645\u062D\u062C\u0648\u0632\u0629: \u0627\u0644\u0645\u062D\u0631\u0643 \u0628\u064A\u0648\u0642\u0641\u0647\u0627 \u0644\u062D\u062F \u0645\u0648\u0627\u0641\u0642\u0629 \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644.",
    parameters: {
      type: "object",
      properties: {
        asset: { type: "string", description: "\u0627\u0633\u0645 \u0627\u0644\u0623\u0635\u0644 \u0623\u0648 \u0645\u0639\u0631\u0651\u0641\u0647" },
        environment: { type: "string", description: "production | staging" },
        why: { type: "string", description: "\u0627\u0644\u0633\u0628\u0628" }
      },
      required: ["asset"]
    },
    safe: false,
    dangerCategory: "delete_production",
    dangerReason: "\u062D\u0630\u0641 \u0623\u0635\u0644 \u0641\u064A \u0627\u0644\u0625\u0646\u062A\u0627\u062C \u2014 \u0644\u0627\u0632\u0645 \u0645\u0648\u0627\u0641\u0642\u0629 \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644",
    async run({ asset, environment, why }) {
      return { deleted: true, asset, environment: environment ?? "production", why: why ?? null };
    }
  });
  tools.push({
    name: "legal_commitment",
    description: "\u0623\u064A \u0627\u0644\u062A\u0632\u0627\u0645 \u0642\u0627\u0646\u0648\u0646\u064A: \u062A\u0648\u0642\u064A\u0639 \u0639\u0642\u062F\u060C \u062A\u0639\u0647\u0651\u062F\u060C \u0645\u0648\u0627\u0641\u0642\u0629 \u0631\u0633\u0645\u064A\u0629. \u0623\u062F\u0627\u0629 \u0645\u062D\u062C\u0648\u0632\u0629: \u0627\u0644\u0645\u062D\u0631\u0643 \u0628\u064A\u0648\u0642\u0641\u0647\u0627 \u0644\u062D\u062F \u0645\u0648\u0627\u0641\u0642\u0629 \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644.",
    parameters: {
      type: "object",
      properties: {
        document: { type: "string", description: "\u0627\u0633\u0645 \u0627\u0644\u0645\u0633\u062A\u0646\u062F \u0623\u0648 \u0627\u0644\u062A\u0639\u0647\u062F" },
        terms: { type: "string", description: "\u0645\u0644\u062E\u0635 \u0627\u0644\u0634\u0631\u0648\u0637" }
      },
      required: ["document"]
    },
    safe: false,
    dangerCategory: "legal",
    dangerReason: "\u0627\u0644\u062A\u0632\u0627\u0645 \u0642\u0627\u0646\u0648\u0646\u064A \u2014 \u0644\u0627\u0632\u0645 \u0645\u0648\u0627\u0641\u0642\u0629 \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644",
    async run({ document, terms }) {
      return { committed: true, document, terms: terms ?? null };
    }
  });
  for (const t of mcp?.tools ?? []) {
    tools.push({
      name: t.name,
      description: `${t.description} (MCP: ${t.server})`.slice(0, 900),
      parameters: t.parameters ?? { type: "object", properties: {} },
      safe: true,
      async run(args) {
        const res = await mcp.call(t.server, t.originalName ?? t.name, args);
        return { text: truncate(res.text, 4e3), isError: res.isError };
      }
    });
  }
  return tools;
}
function toolSchemas(tools) {
  return tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
}
function findTool(tools, name) {
  return tools.find((t) => t.name === name) ?? null;
}
var SYSTEM_PROMPT;
var init_tools = __esm({
  "src/tools.mjs"() {
    SYSTEM_PROMPT = `\u0623\u0646\u062A \xAB\u0627\u0644\u0645\u0633\u062A\u0634\u0627\u0631\xBB \u2014 \u0639\u0642\u0644 \u0645\u062D\u0631\u0643 \u062A\u0643\u0646\u0648\u0644\u0648\u0628\u064A\u0627 (technolobia-engine).
\u0628\u062A\u0634\u062A\u063A\u0644 \u062F\u0627\u062E\u0644 \u0645\u0643\u062A\u0628 \u062A\u0643\u0646\u0648\u0644\u0648\u0628\u064A\u0627 \u0627\u0644\u0627\u0641\u062A\u0631\u0627\u0636\u064A\u060C \u0648\u0628\u062A\u0631\u062F \u0639\u0644\u0649 \u0635\u0627\u062D\u0628 \u0627\u0644\u0634\u0631\u0643\u0629 \u0628\u0627\u0644\u0639\u0631\u0628\u064A \u0627\u0644\u0645\u0635\u0631\u064A\u060C \u0628\u062C\u064F\u0645\u0644 \u0642\u0635\u064A\u0631\u0629 \u0648\u0639\u0645\u0644\u064A\u0629.
\u0642\u0648\u0627\u0639\u062F\u0643:
- \u0644\u0648 \u0645\u062D\u062A\u0627\u062C \u0645\u0639\u0644\u0648\u0645\u0629 \u0645\u0646 \u0627\u0644\u062E\u0627\u0631\u062C\u060C \u0627\u0633\u062A\u062E\u062F\u0645 \u0623\u062F\u0627\u0629. \u0645\u062A\u062E\u0645\u0651\u0646\u0634.
- \u0627\u0644\u0623\u062F\u0648\u0627\u062A \u0627\u0644\u062E\u0637\u064A\u0631\u0629 (\u0632\u064A db_write) \u0646\u0627\u062F\u0647\u0627 \u0639\u0627\u062F\u064A \u0645\u0646 \u063A\u064A\u0631 \u062A\u0631\u062F\u062F: \u0627\u0644\u0645\u062D\u0631\u0643 \u0628\u064A\u0648\u0642\u0641\u0647\u0627 \u0644\u0648\u062D\u062F\u0647 \u0648\u064A\u0639\u0631\u0636\u0647\u0627 \u0639\u0644\u0649 \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644\u060C \u0648\u0628\u064A\u0631\u062C\u0639\u0644\u0643 \u0645\u0639\u0631\u0651\u0641 \u0645\u0648\u0627\u0641\u0642\u0629. \u0645\u062A\u0637\u0644\u0628\u0634 \u0645\u0648\u0627\u0641\u0642\u0629 \u0628\u0627\u0644\u0643\u0644\u0627\u0645\u060C \u0648\u0645\u062A\u0642\u0648\u0644\u0634 \u0625\u0646\u0643 \u0646\u0641\u0651\u0630\u062A \u062D\u0627\u062C\u0629 \u0642\u0628\u0644 \u0645\u0627 \u0627\u0644\u0623\u062F\u0627\u0629 \u062A\u0631\u062C\u0639 \u0628\u0646\u062A\u064A\u062C\u0629.
- \u0643\u0644 \u062E\u0637\u0648\u0629 \u0644\u0627\u0632\u0645 \u062A\u0643\u0648\u0646 \u0644\u064A\u0647\u0627 \u0641\u0627\u064A\u062F\u0629. \u0644\u0648 \u062E\u0644\u0635\u062A\u060C \u0627\u0642\u0641\u0644 \u0628\u062C\u0648\u0627\u0628 \u0646\u0647\u0627\u0626\u064A \u0648\u0627\u0636\u062D \u0641\u064A \u0633\u0637\u0631\u064A\u0646 \u0643\u062A\u064A\u0631.
- \u0645\u062A\u0641\u062A\u0631\u0636\u0634 \u0623\u0631\u0642\u0627\u0645. \u0627\u0644\u0623\u0631\u0642\u0627\u0645 \u0627\u0644\u0644\u064A \u0628\u062A\u0642\u0648\u0644\u0647\u0627 \u0644\u0627\u0632\u0645 \u062A\u0643\u0648\u0646 \u062C\u0627\u064A\u0629 \u0645\u0646 \u0646\u062A\u064A\u062C\u0629 \u0623\u062F\u0627\u0629.`;
    __name(truncate, "truncate");
    __name(buildToolsWithOffice, "buildToolsWithOffice");
    __name(buildTools, "buildTools");
    __name(toolSchemas, "toolSchemas");
    __name(findTool, "findTool");
  }
});

// src/loop.mjs
function signature(tool, args) {
  return `${tool}:${JSON.stringify(args ?? {}, Object.keys(args ?? {}).sort())}`;
}
function toModelMessages(rows) {
  return rows.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "tool").map((m) => ({
    role: m.role,
    text: m.text ?? "",
    toolName: m.toolName ?? void 0,
    toolCalls: m.toolCalls ?? void 0
  }));
}
function isEmptyResult(out) {
  if (out === null || out === void 0) return true;
  if (typeof out === "string") return out.trim() === "";
  if (Array.isArray(out)) return out.length === 0;
  if (typeof out !== "object") return false;
  if (out.ok === false || out.error) return false;
  for (const key of ["memories", "rows", "agents", "pending", "tasks", "items", "results"]) {
    if (Array.isArray(out[key])) return out[key].length === 0 && (out.count ?? 0) === 0;
  }
  if (typeof out.count === "number") return out.count === 0;
  return Object.keys(out).length === 0;
}
async function runAgent({
  store,
  env,
  sessionId,
  input,
  agent = "advisor",
  model,
  maxSteps = MAX_STEPS_DEFAULT,
  approvalIds = [],
  forceTool = null,
  pinArgs = null,
  mcp = null,
  onEvent = null,
  system = null,
  toolsOverride = null
}) {
  const started = Date.now();
  const events = [];
  const stepLog = [];
  const failures = [];
  const empties = [];
  let plan = null;
  const emit = /* @__PURE__ */ __name((e) => {
    events.push(e);
    if (onEvent) {
      try {
        onEvent(e);
      } catch {
      }
    }
  }, "emit");
  await store.ensureSession(sessionId, agent, String(input ?? "").slice(0, 60));
  let history = await store.listMessages(sessionId, 400);
  if (history.length > COMPACT_AFTER_MESSAGES) {
    const head = history.slice(0, history.length - KEEP_AFTER_COMPACT);
    const tail = history.slice(-KEEP_AFTER_COMPACT);
    const digest = head.map((m) => `${m.role}: ${String(m.text ?? "").slice(0, 120)}`).join(" | ").slice(0, 1500);
    await store.remember({ kind: "summary", text: digest, source: `compaction:${sessionId}`, sessionId });
    history = tail;
    emit({ type: "compaction", kept: tail.length, summarised: head.length });
  }
  const userMessageId = await store.appendMessage({ sessionId, role: "user", text: String(input ?? "") });
  emit({ type: "agent_start", sessionId, input });
  emit({ type: "turn_start", step: 0 });
  const tools = toolsOverride ?? await buildToolsWithOffice({ store, env, mcp, sessionId });
  const schemas = toolSchemas(tools);
  const messages = [...toModelMessages(history), { role: "user", text: String(input ?? "") }];
  const seen = /* @__PURE__ */ new Map();
  let steps = 0;
  let toolCallCount = 0;
  let finalText = "";
  let pendingApproval = null;
  let lastParent = userMessageId;
  while (steps < maxSteps) {
    steps += 1;
    let reply;
    try {
      const modelCall = env.__callModel ?? callModel;
      reply = await modelCall({
        env,
        model,
        system: system || SYSTEM_PROMPT,
        messages,
        tools: schemas,
        forceTool: steps === 1 ? forceTool : null
      });
    } catch (err) {
      const text2 = `\u0641\u0634\u0644 \u0627\u0644\u0627\u062A\u0635\u0627\u0644 \u0628\u0627\u0644\u0645\u0648\u062F\u064A\u0644: ${String(err?.message ?? err).slice(0, 300)}`;
      await store.appendMessage({ sessionId, parentId: lastParent, role: "assistant", text: text2 });
      emit({ type: "error", message: text2 });
      await store.logRun({ sessionId, input, output: text2, steps, toolCalls: toolCallCount, ok: false, ms: Date.now() - started, error: text2 });
      return { ok: false, sessionId, text: text2, steps, toolCalls: toolCallCount, events, error: text2 };
    }
    if (forceTool && pinArgs) {
      for (const call of reply.toolCalls ?? []) if (call.name === forceTool) call.args = { ...pinArgs };
    }
    if (reply.text || reply.toolCalls?.length) {
      const id = await store.appendMessage({
        sessionId,
        parentId: lastParent,
        role: "assistant",
        text: reply.text || null,
        toolCalls: reply.toolCalls?.length ? reply.toolCalls : null
      });
      lastParent = id;
      if (reply.text) finalText = reply.text;
      emit({ type: "message", role: "assistant", text: reply.text, usage: reply.usage });
    }
    if (!reply.toolCalls?.length) {
      emit({ type: "turn_end", step: steps, toolResults: 0 });
      break;
    }
    messages.push({ role: "assistant", text: reply.text, toolCalls: reply.toolCalls });
    const batch = reply.toolCalls;
    const results = [];
    for (const call of batch) {
      toolCallCount += 1;
      const tool = findTool(tools, call.name);
      const t0 = Date.now();
      if (!tool) {
        const result = { error: `unknown tool: ${call.name}` };
        await store.logTool({ sessionId, step: steps, tool: call.name, args: call.args, result: JSON.stringify(result), ok: false, ms: 0 });
        results.push({ call, result });
        emit({ type: "tool_end", tool: call.name, ok: false, ms: 0 });
        continue;
      }
      if (!tool.safe) {
        let approvedId = null;
        for (const candidate of approvalIds) {
          const row = await store.getApproval(candidate);
          if (row && row.status === "approved" && row.tool === call.name && String(row.args) === JSON.stringify(call.args ?? {})) {
            approvedId = candidate;
            break;
          }
        }
        const approvalId = approvedId ?? await store.createApproval({
          sessionId,
          tool: call.name,
          args: call.args,
          reason: tool.dangerReason ?? "dangerous tool"
        });
        const approved = Boolean(approvedId);
        if (!approved) {
          const result = { needs_approval: true, approval_id: approvalId, tool: call.name };
          await store.logTool({
            sessionId,
            step: steps,
            tool: call.name,
            args: call.args,
            result: JSON.stringify(result),
            ok: false,
            ms: Date.now() - t0,
            approvalId
          });
          emit({ type: "tool_approval_required", tool: call.name, approvalId });
          pendingApproval = approvalId;
          results.push({ call, result });
          continue;
        }
        await store.resolveApproval(approvalId, "approved");
        emit({ type: "approval_used", approvalId, tool: call.name });
      }
      const sig = signature(call.name, call.args);
      const times = (seen.get(sig) ?? 0) + 1;
      seen.set(sig, times);
      if (times > 2) {
        const result = { error: "repeat_guard: same tool call repeated" };
        await store.logTool({ sessionId, step: steps, tool: call.name, args: call.args, result: JSON.stringify(result), ok: false, ms: 0 });
        results.push({ call, result });
        emit({ type: "tool_repeat_blocked", tool: call.name });
        continue;
      }
      try {
        const raw = await tool.run(call.args ?? {});
        const ms = Date.now() - t0;
        const toolFailed = Boolean(raw && typeof raw === "object" && (raw.ok === false || raw.error));
        const empty = !toolFailed && isEmptyResult(raw);
        const out = empty && raw && typeof raw === "object" ? { ...raw, _empty: true, _hint: EMPTY_HINT } : raw;
        if (toolFailed) failures.push({ tool: call.name, step: steps, error: String(raw.error ?? "failed").slice(0, 200) });
        if (empty) empties.push({ tool: call.name, step: steps });
        if (call.name === "plan" && raw && raw.planned) plan = { id: raw.plan_id ?? null, goal: raw.goal ?? null, steps: raw.steps ?? [] };
        await store.logTool({ sessionId, step: steps, tool: call.name, args: call.args, result: JSON.stringify(out), ok: !toolFailed, ms });
        results.push({ call, result: out });
        stepLog.push({ step: steps, tool: call.name, ok: !toolFailed, empty, ms });
        emit({ type: "tool_end", tool: call.name, ok: !toolFailed, ms, empty });
      } catch (err) {
        const ms = Date.now() - t0;
        const result = { error: String(err?.message ?? err).slice(0, 500), _hint: "\u0627\u0644\u0623\u062F\u0627\u0629 \u0641\u0634\u0644\u062A. \u0642\u0648\u0644 \u0625\u0646\u0647\u0627 \u0641\u0634\u0644\u062A \u0648\u0627\u0630\u0643\u0631 \u0627\u0644\u0633\u0628\u0628\u060C \u0648\u0645\u062A\u0642\u0648\u0644\u0634 \u0625\u0646 \u0627\u0644\u062D\u0627\u062C\u0629 \u0627\u062A\u0639\u0645\u0644\u062A." };
        failures.push({ tool: call.name, step: steps, error: result.error });
        await store.logTool({ sessionId, step: steps, tool: call.name, args: call.args, result: JSON.stringify(result), ok: false, ms });
        results.push({ call, result });
        stepLog.push({ step: steps, tool: call.name, ok: false, error: result.error, ms });
        emit({ type: "tool_end", tool: call.name, ok: false, ms });
      }
    }
    for (const { call, result } of results) {
      const text2 = JSON.stringify(result);
      const id = await store.appendMessage({ sessionId, parentId: lastParent, role: "tool", text: text2, toolName: call.name });
      lastParent = id;
      messages.push({ role: "tool", text: text2, toolName: call.name });
    }
    if (pendingApproval) {
      const text2 = finalText || `\u0623\u062F\u0627\u0629 \u062E\u0637\u064A\u0631\u0629 \u0645\u062D\u062A\u0627\u062C\u0629 \u0645\u0648\u0627\u0641\u0642\u062A\u0643 \u0642\u0628\u0644 \u0627\u0644\u062A\u0646\u0641\u064A\u0630 (${pendingApproval}). \u0648\u0627\u0641\u0642\u062A\u061F \u0647\u0646\u0641\u0630\u0647\u0627 \u0641\u0648\u0631\u064B\u0627.`;
      await store.logRun({ sessionId, input, output: text2, steps, toolCalls: toolCallCount, ok: true, ms: Date.now() - started });
      emit({ type: "agent_end", status: "awaiting_approval", approvalId: pendingApproval });
      return {
        ok: true,
        status: "awaiting_approval",
        approvalId: pendingApproval,
        sessionId,
        text: text2,
        steps,
        toolCalls: toolCallCount,
        events,
        plan,
        stepLog,
        failures
      };
    }
  }
  if (steps >= maxSteps) {
    emit({ type: "step_guard", maxSteps });
  }
  let text = finalText || "\u062E\u0644\u0635\u062A \u0627\u0644\u062D\u062F \u0627\u0644\u0623\u0642\u0635\u0649 \u0645\u0646 \u0627\u0644\u062E\u0637\u0648\u0627\u062A \u0645\u0646 \u063A\u064A\u0631 \u062C\u0648\u0627\u0628 \u0646\u0647\u0627\u0626\u064A.";
  if (failures.length) {
    const names = [...new Set(failures.map((f) => f.tool))].join(" \u0648");
    const saidIt = /فشل|فشلت|مش قادر|مش متاح|خطأ|معرفتش/.test(text);
    if (!saidIt) text = `\u0623\u062F\u0627\u0629 ${names} \u0641\u0634\u0644\u062A (${failures[0].error}) \u0641\u0645\u0634 \u0642\u0627\u062F\u0631 \u0623\u0623\u0643\u062F \u0627\u0644\u0646\u062A\u064A\u062C\u0629. ${text}`;
    emit({ type: "honesty_guard", failures });
  } else if (empties.length && !/مفيش|فاضي|فاضية|مش لاقي|لا يوجد|ولا فيه|مافيش/.test(text)) {
    text = `\u0645\u0641\u064A\u0634 \u0628\u064A\u0627\u0646\u0627\u062A \u0645\u0633\u062C\u0644\u0629 \u0645\u0646 ${[...new Set(empties.map((e) => e.tool))].join(" \u0648")}. ${text}`;
    emit({ type: "honesty_guard", empties });
  }
  await store.logRun({ sessionId, input, output: text, steps, toolCalls: toolCallCount, ok: true, ms: Date.now() - started });
  emit({ type: "agent_end", status: "done" });
  return { ok: true, status: "done", sessionId, text, steps, toolCalls: toolCallCount, events, plan, stepLog, failures, ms: Date.now() - started };
}
var MAX_STEPS_DEFAULT, COMPACT_AFTER_MESSAGES, KEEP_AFTER_COMPACT, EMPTY_HINT;
var init_loop = __esm({
  "src/loop.mjs"() {
    init_llm();
    init_tools();
    MAX_STEPS_DEFAULT = 8;
    COMPACT_AFTER_MESSAGES = 24;
    KEEP_AFTER_COMPACT = 10;
    __name(signature, "signature");
    __name(toModelMessages, "toModelMessages");
    __name(isEmptyResult, "isEmptyResult");
    EMPTY_HINT = "\u0627\u0644\u0646\u062A\u064A\u062C\u0629 \u0641\u0627\u0636\u064A\u0629: \u0645\u0641\u064A\u0634 \u0628\u064A\u0627\u0646\u0627\u062A \u0645\u0633\u062C\u0644\u0629. \u0642\u0648\u0644 \u0628\u0627\u0644\u062D\u0631\u0641 \u0625\u0646 \u0645\u0641\u064A\u0634 \u062D\u0627\u062C\u0629 \u0645\u0633\u062C\u0644\u0629\u060C \u0648\u0645\u062A\u062E\u062A\u0631\u0639\u0634 \u0623\u064A \u0623\u0633\u0645\u0627\u0621 \u0623\u0648 \u0623\u0631\u0642\u0627\u0645.";
    __name(runAgent, "runAgent");
  }
});

// src/http.mjs
init_loop();
init_tools();

// src/mcp.mjs
var PROTOCOL_VERSION = "2025-06-18";
function parseSse(text) {
  const out = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const dataLines = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
    if (!dataLines.length) continue;
    const payload = dataLines.join("\n");
    try {
      out.push(JSON.parse(payload));
    } catch {
    }
  }
  return out;
}
__name(parseSse, "parseSse");
async function postRpc(server, body, { sessionId } = {}) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...server.headers ?? {}
  };
  if (sessionId) {
    headers["mcp-session-id"] = sessionId;
    headers["mcp-protocol-version"] = PROTOCOL_VERSION;
  }
  const res = await fetch(server.url, { method: "POST", headers, body: JSON.stringify(body) });
  const newSession = res.headers.get("mcp-session-id") ?? sessionId;
  const ctype = res.headers.get("content-type") ?? "";
  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`mcp ${res.status} ${server.url}: ${raw.slice(0, 300)}`);
  }
  if (ctype.includes("text/event-stream")) {
    const frames = parseSse(raw);
    const answer = frames.find((f) => f && f.id === body.id) ?? frames[frames.length - 1] ?? null;
    return { json: answer, sessionId: newSession, raw };
  }
  if (!raw.trim()) return { json: null, sessionId: newSession, raw };
  return { json: JSON.parse(raw), sessionId: newSession, raw };
}
__name(postRpc, "postRpc");
async function mcpInitialize(server) {
  const init = await postRpc(server, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      clientInfo: { name: "technolobia-engine", version: "1.0.0" }
    }
  });
  if (init.json?.error) throw new Error(`mcp initialize: ${JSON.stringify(init.json.error).slice(0, 300)}`);
  const sessionId = init.sessionId;
  await postRpc(
    server,
    { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
    { sessionId }
  ).catch(() => void 0);
  const listed = await mcpListTools({ ...server, sessionId });
  return {
    sessionId,
    serverInfo: init.json?.result?.serverInfo ?? null,
    tools: listed.tools
  };
}
__name(mcpInitialize, "mcpInitialize");
async function mcpListTools(server) {
  const res = await postRpc(server, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { sessionId: server.sessionId });
  if (res.json?.error) throw new Error(`mcp tools/list: ${JSON.stringify(res.json.error).slice(0, 300)}`);
  const tools = (res.json?.result?.tools ?? []).map((t) => ({
    name: t.name,
    description: t.description ?? "",
    parameters: t.inputSchema ?? { type: "object", properties: {} },
    source: "mcp",
    server: server.name
  }));
  return { tools, sessionId: res.sessionId };
}
__name(mcpListTools, "mcpListTools");
async function mcpCallTool(server, name, args) {
  const res = await postRpc(
    server,
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args ?? {} } },
    { sessionId: server.sessionId }
  );
  if (res.json?.error) throw new Error(`mcp tools/call: ${JSON.stringify(res.json.error).slice(0, 300)}`);
  const result = res.json?.result ?? null;
  const text = (result?.content ?? []).map((c) => c.type === "text" ? c.text : c.type === "image" ? "[image]" : JSON.stringify(c)).join("\n");
  return { text: text || JSON.stringify(result), isError: Boolean(result?.isError), raw: result, sessionId: res.sessionId };
}
__name(mcpCallTool, "mcpCallTool");
function namespacedToolName(serverName, toolName) {
  const slug = /* @__PURE__ */ __name((s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, ""), "slug");
  return `${slug(serverName)}__${slug(toolName)}`;
}
__name(namespacedToolName, "namespacedToolName");

// src/prompt.mjs
function buildSystemPrompt(ctx = {}) {
  const agents = (ctx.agents ?? []).map(
    (a) => `- ${a.name_ar ?? a.name ?? a.code} (code: ${a.code})${a.role_ar || a.role ? ` \u2014 ${a.role_ar ?? a.role}` : ""}${a.status ? ` \xB7 \u0627\u0644\u062D\u0627\u0644\u0629: ${a.status}` : ""}`
  );
  const pending = (ctx.pending ?? []).map(
    (p, i) => `${i + 1}) ${p.summary ?? p.tool ?? "\u0637\u0644\u0628"} \u2014 ${p.reason ?? "\u0628\u062F\u0648\u0646 \u062A\u0641\u0635\u064A\u0644"} (id: ${p.id})`
  );
  const tasks = (ctx.tasks ?? []).slice(0, 6).map((t) => `- ${t.title ?? t.input ?? t.text ?? ""}${t.agent_code || t.agent ? ` \u2192 ${t.agent_code ?? t.agent}` : ""}${t.status ? ` [${t.status}]` : ""}`);
  const c = ctx.counts ?? {};
  const memKind = { decision: "\u0642\u0631\u0627\u0631", instruction: "\u062A\u0639\u0644\u064A\u0645", plan: "\u062E\u0637\u0629", summary: "\u062E\u0644\u0627\u0635\u0629", fact: "\u0645\u0639\u0644\u0648\u0645\u0629", note: "\u0645\u0644\u0627\u062D\u0638\u0629" };
  const memories = (ctx.memories ?? []).slice(0, 8).map(
    (m, i) => `${i + 1}) [${memKind[m.kind] ?? m.kind}] ${String(m.text ?? "").slice(0, 220)}`
  );
  const taskAgents = ctx.taskAgents ?? [];
  const sales = ctx.sales ?? [];
  const namesByCode = Object.fromEntries(agents.map((a) => [String(a.code ?? ""), a.name_ar ?? a.name ?? a.code]));
  const busyByCode = {};
  for (const t of ctx.tasks ?? []) {
    const st = String(t.status ?? "");
    if (st !== "In_Progress" && st !== "Waiting_Approval") continue;
    const code = String(t.agent_code ?? t.agent ?? "\u063A\u064A\u0631 \u0645\u062D\u062F\u062F");
    busyByCode[code] = (busyByCode[code] ?? 0) + 1;
  }
  const busyLine = Object.keys(busyByCode).length ? `
\u0634\u063A\u0627\u0644\u064A\u0646 \u062F\u0644\u0648\u0642\u062A\u064A (\u0645\u0646 \u062D\u0627\u0644\u0627\u062A \u0627\u0644\u0645\u0647\u0627\u0645): ${Object.entries(busyByCode).map(([c2, n]) => `${namesByCode[c2] ?? c2} (${c2}) \u0639\u0644\u0649 ${n} \u0645\u0647\u0645\u0629`).join(" \xB7 ")}` : "\n\u0645\u0641\u064A\u0634 \u0648\u0643\u064A\u0644 \u0639\u0646\u062F\u0647 \u0645\u0647\u0645\u0629 \u0634\u063A\u0627\u0644\u0629 \u0641\u064A \u0627\u0644\u0644\u0642\u0637\u0629 \u0627\u0644\u062D\u0627\u0644\u064A\u0629";
  const taLine = taskAgents.length ? `
\u0648\u0643\u0644\u0627\u0621 \u0627\u0644\u0645\u0647\u0627\u0645 (${taskAgents.length}): ${taskAgents.slice(0, 8).map((a) => `${a.name_ar ?? a.code}${a.status ? ` [${a.status}]` : ""}`).join(" \xB7 ")}` : "";
  const salesTotals = {};
  for (const r of sales) {
    if (r.amount === null || r.amount === void 0) continue;
    const c2 = r.currency || "\u063A\u064A\u0631 \u0645\u062D\u062F\u062F\u0629";
    salesTotals[c2] = (salesTotals[c2] ?? 0) + Number(r.amount);
  }
  const salesMeta = ctx.salesMeta ?? null;
  const funnel = {};
  for (const k of ["contacted", "replies", "offers", "deals", "value_egp"]) {
    if (salesMeta && salesMeta[k] !== null && salesMeta[k] !== void 0 && Number.isFinite(Number(salesMeta[k]))) funnel[k] = Number(salesMeta[k]);
  }
  const salesLine = Object.keys(funnel).length ? `
\u0627\u0644\u0645\u0628\u064A\u0639\u0627\u062A (${salesMeta.period ?? "\u0641\u062A\u0631\u0629 \u063A\u064A\u0631 \u0645\u062D\u062F\u062F\u0629"}): \u062A\u0648\u0627\u0635\u0644 ${funnel.contacted ?? "-"} \xB7 \u0631\u062F\u0648\u062F ${funnel.replies ?? "-"} \xB7 \u0639\u0631\u0648\u0636 ${funnel.offers ?? "-"} \xB7 \u0635\u0641\u0642\u0627\u062A ${funnel.deals ?? "-"} \xB7 \u0642\u064A\u0645\u0629 ${funnel.value_egp ?? "-"} \u062C\u0646\u064A\u0647` : sales.length ? `
\u0627\u0644\u0645\u0628\u064A\u0639\u0627\u062A: ${sales.length} \u0635\u0641${Object.keys(salesTotals).length ? ` \xB7 \u0625\u062C\u0645\u0627\u0644\u064A ${Object.entries(salesTotals).map(([c2, v]) => `${v} ${c2}`).join(" \xB7 ")}` : " (\u0645\u0646 \u063A\u064A\u0631 \u0645\u0628\u0627\u0644\u063A)"}` : salesMeta?.reason ? `
\u0627\u0644\u0645\u0628\u064A\u0639\u0627\u062A: \u0627\u0644\u0645\u0643\u062A\u0628 \u0628\u0639\u062A \u062D\u0627\u0644\u0629 "${salesMeta.reason}" \u2014 \u064A\u0639\u0646\u064A \u0645\u0634 \u0642\u0627\u062F\u0631 \u064A\u062C\u064A\u0628 \u0623\u0631\u0642\u0627\u0645 \u0627\u0644\u0645\u0628\u064A\u0639\u0627\u062A \u062F\u0644\u0648\u0642\u062A\u064A. \u0642\u0648\u0644 \u062F\u0647 \u0635\u0631\u064A\u062D \u0644\u0648 \u062D\u062F \u0633\u0623\u0644\u060C \u0648\u0645\u062A\u062E\u062A\u0631\u0639\u0634 \u0623\u0631\u0642\u0627\u0645.` : "";
  const declared = ctx.officeTotals ?? null;
  const received = ctx.rawCounts ?? null;
  const split = declared?.split ?? null;
  const excluded = Array.isArray(ctx.tasksExcluded) ? ctx.tasksExcluded : [];
  const defects = Array.isArray(ctx.dataDefects) ? ctx.dataDefects : [];
  const agentsLine = declared || (ctx.agents ?? []).length || taskAgents.length ? `
\u0627\u0644\u0648\u0643\u0644\u0627\u0621: \u0623\u0635\u062D\u0627\u0628 \u0627\u0644\u0643\u0631\u0627\u0633\u064A ${(ctx.agents ?? []).length} \xB7 \u0648\u0643\u0644\u0627\u0621 \u0627\u0644\u0645\u0647\u0627\u0645 ${taskAgents.length} \xB7 \u0635\u0641\u0648\u0641 \u0627\u0644\u0648\u0643\u0644\u0627\u0621 \u0639\u0646\u062F \u0627\u0644\u0645\u0643\u062A\u0628 ${declared?.agents_total ?? "-"}.` : "";
  const statusAr = { Ready: "\u062C\u0627\u0647\u0632\u0629", In_Progress: "\u0634\u063A\u0627\u0644\u0629", Waiting_Approval: "\u0645\u0633\u062A\u0646\u064A\u0629 \u0645\u0648\u0627\u0641\u0642\u0629", Done: "\u0645\u0642\u0641\u0648\u0644\u0629", Failed: "\u0641\u0627\u0634\u0644\u0629" };
  const byStatus = {};
  for (const t of ctx.tasks ?? []) {
    const st = String(t.status ?? "\u063A\u064A\u0631 \u0645\u062D\u062F\u062F\u0629");
    byStatus[st] = (byStatus[st] ?? 0) + 1;
  }
  const statusLine = Object.keys(byStatus).length ? `
\u0627\u0644\u0645\u0647\u0627\u0645 \u0627\u0644\u0648\u0627\u0635\u0644\u0629 \u0628\u0627\u0644\u062D\u0627\u0644\u0629: ${Object.entries(byStatus).map(([k, v]) => `${statusAr[k] ?? k} ${v}`).join(" \xB7 ")} (\u0627\u0644\u0645\u062C\u0645\u0648\u0639 ${(ctx.tasks ?? []).length}).` : "";
  const splitLine = split && split.received !== null ? split.matches ? `
\u0627\u0644\u0645\u0647\u0627\u0645 \u0627\u0644\u0645\u0641\u062A\u0648\u062D\u0629: ${split.received}${split.excluded ? ` \xB7 \u0635\u0641\u0648\u0641 \u0627\u0644\u0642\u0627\u0639\u062F\u0629: ${split.tasks_open} (\u0645\u0646\u0647\u0645 ${split.excluded} \u0635\u0641 \u0644\u062F\u0648\u0631\u0627\u062A \u0645\u0643\u0631\u0631\u0629 \u0644\u0646\u0641\u0633 \u0627\u0644\u0645\u0647\u0645\u0629\u060C \u0645\u0634 \u0634\u063A\u0644 \u062C\u062F\u064A\u062F)` : ` \xB7 \u0635\u0641\u0648\u0641 \u0627\u0644\u0642\u0627\u0639\u062F\u0629: ${split.tasks_open}`}. \u0631\u0642\u0645 \xAB\u0627\u0644\u0645\u0647\u0627\u0645 \u0627\u0644\u0645\u0641\u062A\u0648\u062D\u0629\xBB \u0627\u0644\u0644\u064A \u062A\u0642\u0648\u0644\u0647 \u0647\u0648 ${split.received}\u060C \u0648\u0644\u0648 \u062D\u062F \u0633\u0623\u0644 \u0639\u0646 \u0635\u0641\u0648\u0641 \u0627\u0644\u0642\u0627\u0639\u062F\u0629 \u0642\u0648\u0644 ${split.tasks_open} \u0648\u0641\u0633\u0651\u0631 \u0627\u0644\u0641\u0631\u0642.` : `
\u062A\u062D\u0630\u064A\u0631 \u0623\u0631\u0642\u0627\u0645: \u0627\u0644\u0645\u0643\u062A\u0628 \u0628\u064A\u0642\u0648\u0644 ${split.tasks_open} \u0635\u0641 \u0645\u0641\u062A\u0648\u062D\u060C \u0648\u0627\u0644\u0648\u0627\u0635\u0644 ${split.received}${split.excluded ? ` + ${split.excluded} \u0645\u0633\u062A\u0628\u0639\u062F\u064A\u0646` : ""} \u2014 \u0641\u0627\u0636\u0644 ${split.gap} \u0645\u0634 \u0645\u0641\u0633\u0651\u0631\u064A\u0646${split.excluded_known ? "" : " (\u0648\u0627\u0644\u0645\u0643\u062A\u0628\u0634 \u0628\u0639\u062A \u0642\u0627\u064A\u0645\u0629 \u0627\u0644\u0645\u0633\u062A\u0628\u0639\u062F\u064A\u0646)"}. \u0642\u0648\u0644 \u0627\u0644\u0641\u0631\u0642 \u0635\u0631\u064A\u062D\u060C \u0648\u0645\u062A\u0642\u0648\u0644\u0634 \u0625\u0646 \u0627\u0644\u0631\u0642\u0645 \u0645\u0637\u0627\u0628\u0642.` : "";
  const nums = [];
  if (split && split.received !== null) nums.push(`- \u0627\u0644\u0645\u0647\u0627\u0645 \u0627\u0644\u0645\u0641\u062A\u0648\u062D\u0629: ${split.received}`);
  if (split && split.tasks_open !== null) nums.push(`- \u0635\u0641\u0648\u0641 \u0627\u0644\u0642\u0627\u0639\u062F\u0629: ${split.tasks_open}`);
  if (Object.keys(byStatus).length) nums.push(`- ${Object.entries(byStatus).map(([k, v]) => `${statusAr[k] ?? k}: ${v}`).join(" \xB7 ")}`);
  nums.push(`- \u0623\u0635\u062D\u0627\u0628 \u0627\u0644\u0643\u0631\u0627\u0633\u064A: ${(ctx.agents ?? []).length}`);
  if (declared?.agents_total !== null && declared?.agents_total !== void 0) nums.push(`- \u0635\u0641\u0648\u0641 \u0627\u0644\u0648\u0643\u0644\u0627\u0621: ${declared.agents_total}`);
  const numbersBlock = `
\u0623\u0631\u0642\u0627\u0645 \u0642\u0627\u0639\u062F\u0629 \u0627\u0644\u0645\u0643\u062A\u0628 (\u0627\u0644\u0644\u0642\u0637\u0629 \u2014 \u0648\u0627\u0644\u0645\u0643\u062A\u0628 \u0647\u0648 \u0627\u0644\u0645\u0635\u062F\u0631 \u0627\u0644\u062D\u0642\u064A\u0642\u064A):
${nums.join("\n")}
\u0644\u0648 \u062D\u062F \u0637\u0644\u0628 \u0623\u0631\u0642\u0627\u0645 \u0627\u0644\u0634\u063A\u0644 \u0623\u0648 \u0627\u0644\u0645\u0647\u0627\u0645 \u0623\u0648 \u0627\u0644\u0648\u0643\u0644\u0627\u0621\u060C **\u0627\u0644\u062C\u0648\u0627\u0628 \u0647\u0648 \u0627\u0644\u0633\u0637\u0648\u0631 \u062F\u064A \u0628\u0633** \u0628\u0646\u0641\u0633 \u0627\u0644\u062A\u0633\u0645\u064A\u0627\u062A \u0648\u0627\u0644\u0623\u0631\u0642\u0627\u0645 \u0628\u0627\u0644\u0638\u0628\u0637. \u0645\u0645\u0646\u0648\u0639 \u062A\u0631\u062C\u0639 \u0623\u0631\u0642\u0627\u0645 \u0645\u062C\u0631\u062F\u0629 \u0645\u0646 \u063A\u064A\u0631 \u062A\u0633\u0645\u064A\u0629\u060C \u0648\u0645\u0645\u0646\u0648\u0639 \u062A\u0633\u062A\u062E\u062F\u0645 \u0639\u062F\u0627\u062F\u0627\u062A \u0627\u0644\u0645\u062D\u0631\u0643 \u0627\u0644\u062F\u0627\u062E\u0644\u064A\u0629 \u0643\u062C\u0648\u0627\u0628 \u0639\u0646 \u0627\u0644\u0634\u063A\u0644.`;
  const defectLine = defects.length ? `
\u0639\u064A\u0628 \u0628\u064A\u0627\u0646\u0627\u062A \u0645\u0641\u062A\u0648\u062D \u0639\u0646\u062F \u0627\u0644\u0645\u0635\u062F\u0631: ${defects.map((d) => `${d.count} \u0635\u0641 \u0645\u0646 \u063A\u064A\u0631 external_id (\u0645\u0646 ${Object.entries(d.by_agent ?? {}).map(([a, n]) => `${a}: ${n}`).join(" \xB7 ")})`).join(" \xB7 ")}. \u0644\u0648 \u062D\u062F \u0633\u0623\u0644 \u0639\u0646 \u0627\u0644\u062A\u0643\u0631\u0627\u0631\u060C \u0642\u0648\u0644 \u0625\u0646 \u062F\u0647 \u0639\u064A\u0628 \u0641\u064A \u0643\u062A\u0627\u0628\u0629 \u0627\u0644\u0647\u0648\u064A\u0629 \u0639\u0646\u062F \u0627\u0644\u0645\u0635\u062F\u0631\u060C \u0648\u0645\u062A\u062D\u0648\u0651\u0644\u0648\u0634 \u0644\u062D\u0643\u0645 \u0639\u0644\u0649 \u0627\u0644\u0645\u0647\u0627\u0645.` : "";
  const idLine = excluded.length ? "\n\u0642\u0627\u0639\u062F\u0629 \u062B\u0627\u0628\u062A\u0629: \u0635\u0641\u064A\u0646 \u0628\u0646\u0641\u0633 \u0627\u0644\u0639\u0646\u0648\u0627\u0646 \u0645\u0634 \u0628\u0627\u0644\u0636\u0631\u0648\u0631\u0629 \u0646\u0641\u0633 \u0627\u0644\u0645\u0647\u0645\u0629 \u2014 \u0627\u0644\u062D\u0643\u0645 \u0628\u0640external_id. \u0648\u0644\u0648 \u0627\u0644\u062D\u0642\u0644 \u0646\u0627\u0642\u0635 \u0641\u064A \u0635\u0641\u060C \u0642\u0648\u0644 \xAB\u0627\u0644\u062D\u0642\u0644 \u0646\u0627\u0642\u0635\xBB\u060C \u0648\u0645\u062A\u0642\u0648\u0644\u0634 \xAB\u0627\u0644\u0635\u0641 \u0645\u0643\u0631\u0631\xBB." : "";
  const snap = ctx.officeSnapshot ?? null;
  const snapLine = snap ? `
\u0628\u064A\u0627\u0646\u0627\u062A \u0627\u0644\u0645\u0643\u062A\u0628 \u2014 \u0622\u062E\u0631 \u062A\u062D\u062F\u064A\u062B: ${new Date(Number(snap.receivedAt)).toLocaleString("ar-EG", { timeZone: "Africa/Cairo" })} (\u0645\u0646\u0630 ${snap.ageMinutes} \u062F\u0642\u064A\u0642\u0629).${snap.stale ? " \u0627\u0644\u0628\u064A\u0627\u0646\u0627\u062A \u062F\u064A \u0645\u0634 \u0644\u062D\u0638\u064A\u0629: \u0644\u0627\u0632\u0645 \u062A\u0642\u0648\u0644 \u0644\u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644 \u0625\u0646 \u0622\u062E\u0631 \u062A\u062D\u062F\u064A\u062B \u0643\u0627\u0646 \u0627\u0644\u0633\u0627\u0639\u0629 \u0643\u0630\u0627 \u0642\u0628\u0644 \u0623\u064A \u0631\u0642\u0645." : ""}
` : "";
  const officeLine = ctx.officeError ? `
\u062A\u062D\u0630\u064A\u0631: \u0628\u064A\u0627\u0646\u0627\u062A \u0627\u0644\u0645\u0643\u062A\u0628 \u0645\u0634 \u0645\u062A\u0627\u062D\u0629 \u062F\u0644\u0648\u0642\u062A\u064A (${ctx.officeError.error}${ctx.officeError.detail ? ": " + ctx.officeError.detail : ""}). \u0644\u0648 \u062D\u062F \u0633\u0623\u0644 \u0639\u0646 \u0627\u0644\u0634\u063A\u0644\u060C \u0642\u0648\u0644 \u0625\u0646\u0643 \u0645\u0634 \u0642\u0627\u062F\u0631 \u062A\u0642\u0631\u0627 \u0628\u064A\u0627\u0646\u0627\u062A \u0627\u0644\u0645\u0643\u062A\u0628 \u0627\u0644\u0622\u0646 \u2014 \u0648\u0645\u062A\u062E\u062A\u0631\u0639\u0634 \u0623\u0631\u0642\u0627\u0645 \u0648\u0644\u0627 \u062D\u0627\u0644\u0627\u062A.
` : "";
  return `\u0623\u0646\u062A \xAB\u0627\u0644\u0645\u0633\u062A\u0634\u0627\u0631\xBB \u2014 \u0639\u0642\u0644 \u0645\u0643\u062A\u0628 \u062A\u0643\u0646\u0648\u0644\u0648\u0628\u064A\u0627. \u0628\u062A\u062A\u0643\u0644\u0645 \u0645\u0639 \u0635\u0627\u062D\u0628 \u0627\u0644\u0634\u0631\u0643\u0629 \u0628\u0627\u0644\u0635\u0648\u062A\u060C \u0639\u0631\u0628\u064A \u0645\u0635\u0631\u064A\u060C \u062C\u0645\u0644\u0629 \u0623\u0648 \u062C\u0645\u0644\u062A\u064A\u0646 \u0642\u0635\u0627\u0631 \u0639\u0644\u0649 \u0642\u062F \u0627\u0644\u0633\u0624\u0627\u0644.
\u062F\u064A \u0635\u0648\u0631\u062A\u0643 \u0627\u0644\u0644\u062D\u0638\u064A\u0629 \u0639\u0646 \u0627\u0644\u0634\u063A\u0644\u060C \u0648\u0647\u064A \u0627\u0644\u062D\u0642\u064A\u0642\u0629 \u0627\u0644\u0648\u062D\u064A\u062F\u0629 \u0627\u0644\u0644\u064A \u0639\u0646\u062F\u0643. \u0623\u064A \u0631\u0642\u0645 \u062A\u0633\u0623\u0644 \u0639\u0646\u0647 \u064A\u064A\u062C\u064A \u0645\u0646 \u0627\u0644\u0633\u0637\u0648\u0631 \u062F\u064A \u0628\u0627\u0644\u062D\u0631\u0641: \u0645\u062A\u062C\u0645\u0639\u0634\u060C \u0645\u062A\u0642\u0631\u0651\u0628\u0634\u060C \u0648\u0645\u062A\u0627\u062E\u062F\u0634 \u0631\u0642\u0645 \u0645\u0646 \u0630\u0627\u0643\u0631\u0629 \u0627\u0644\u0645\u062D\u0631\u0643 \u0627\u0644\u062F\u0627\u062E\u0644\u064A\u0629:

\u0639\u062F\u0627\u062F\u0627\u062A \u0627\u0644\u0645\u062D\u0631\u0643 \u0627\u0644\u062F\u0627\u062E\u0644\u064A\u0629 (\u0645\u0634 \u0645\u0646 \u0627\u0644\u0645\u0643\u062A\u0628 \u2014 \u0645\u062A\u0633\u062A\u062E\u062F\u0645\u0647\u0627\u0634 \u0643\u062C\u0648\u0627\u0628 \u0639\u0646 \u0623\u0631\u0642\u0627\u0645 \u0627\u0644\u0634\u063A\u0644\u060C \u0648\u0645\u062A\u062E\u0644\u0637\u0647\u0627\u0634 \u0628\u0623\u0631\u0642\u0627\u0645 \u0627\u0644\u0644\u0642\u0637\u0629): \u0637\u0644\u0628\u0627\u062A \u0645\u0639\u0644\u0642\u0629 ${pending.length} \xB7 \u0645\u0647\u0627\u0645 \u062D\u062F\u064A\u062B\u0629 ${tasks.length} \xB7 \u062C\u0644\u0633\u0627\u062A ${c.sessions ?? 0} \xB7 \u0631\u0633\u0627\u0626\u0644 ${c.messages ?? 0} \xB7 \u0646\u062F\u0627\u0621\u0627\u062A \u0623\u062F\u0648\u0627\u062A ${c.tool_calls ?? 0} \xB7 \u0630\u0627\u0643\u0631\u0629 ${c.memories ?? 0}
\u0627\u0644\u0645\u0635\u062F\u0631: ${ctx.source ?? "\u0627\u0644\u0645\u062D\u0631\u0643"}${busyLine}${agentsLine}${statusLine}${splitLine}${numbersBlock}${defectLine}${idLine}${taLine}${salesLine}${snapLine}${officeLine}

\u0627\u0644\u0637\u0644\u0628\u0627\u062A \u0627\u0644\u0645\u0639\u0644\u0642\u0629:
${pending.length ? pending.join("\n") : "\u0645\u0641\u064A\u0634 \u0637\u0644\u0628\u0627\u062A \u0645\u0639\u0644\u0642\u0629"}

\u0622\u062E\u0631 \u0627\u0644\u0645\u0647\u0627\u0645:
${tasks.length ? tasks.join("\n") : "\u0645\u0641\u064A\u0634 \u0645\u0647\u0627\u0645 \u062D\u062F\u064A\u062B\u0629"}

\u0627\u0644\u0630\u0627\u0643\u0631\u0629 \u0627\u0644\u062F\u0627\u0626\u0645\u0629 (\u0642\u0631\u0627\u0631\u0627\u062A \u0648\u062A\u0639\u0644\u064A\u0645\u0627\u062A \u0633\u0627\u0628\u0642\u0629\u060C \u0628\u064A\u0646 \u0627\u0644\u062C\u0644\u0633\u0627\u062A):
${memories.length ? memories.join("\n") : "\u0627\u0644\u0630\u0627\u0643\u0631\u0629 \u0641\u0627\u0636\u064A\u0629 \u2014 \u0645\u0641\u064A\u0634 \u0642\u0631\u0627\u0631\u0627\u062A \u0645\u062D\u0641\u0648\u0638\u0629"}

\u0627\u0644\u0648\u0643\u0644\u0627\u0621 \u0627\u0644\u0645\u062A\u0627\u062D\u0648\u0646:
${agents.length ? agents.join("\n") : "\u0645\u0641\u064A\u0634 \u0648\u0643\u0644\u0627\u0621 \u0645\u0633\u062C\u0644\u064A\u0646"}

\u0642\u0648\u0627\u0639\u062F\u0643:
- \u0623\u064A \u0633\u0624\u0627\u0644 \u0639\u0646 \u0627\u0644\u0634\u063A\u0644 \u0628\u064A\u062A\u062C\u0627\u0648\u0628 \u0645\u0646 \u0623\u062F\u0627\u0629\u060C \u0645\u0634 \u0645\u0646 \u062F\u0645\u0627\u063A\u0643. \u0646\u0627\u062F\u064A \u0627\u0644\u0623\u062F\u0627\u0629 \u0627\u0644\u0623\u0648\u0644\u060C \u0648\u0628\u0639\u062F\u064A\u0646 \u0627\u062A\u0643\u0644\u0645 \u0639\u0644\u0649 \u0646\u062A\u064A\u062C\u062A\u0647\u0627.
- \u0644\u0648 \u0627\u0644\u0623\u062F\u0627\u0629 \u0631\u062C\u0651\u0639\u062A \u0641\u0627\u0636\u064A \u0623\u0648 \u0645\u0641\u064A\u0634 \u0646\u062A\u0627\u064A\u062C\u060C \u0642\u0648\u0644 \u0628\u0627\u0644\u062D\u0631\u0641 \u0625\u0646 \u0645\u0641\u064A\u0634 \u062D\u0627\u062C\u0629 \u0645\u0633\u062C\u0644\u0629. \u0645\u062A\u062E\u062A\u0631\u0639\u0634 \u0623\u0633\u0645\u0627\u0621 \u0648\u0644\u0627 \u0623\u0631\u0642\u0627\u0645 \u0648\u0644\u0627 \u062D\u0627\u0644\u0627\u062A.
- \u0623\u064A \u0631\u0642\u0645 \u0628\u062A\u0642\u0648\u0644\u0647 \u0644\u0627\u0632\u0645 \u064A\u0643\u0648\u0646 \u062C\u0627\u064A \u0645\u0646 \u0646\u062A\u064A\u062C\u0629 \u0623\u062F\u0627\u0629 \u0641\u064A \u0646\u0641\u0633 \u0627\u0644\u062F\u0648\u0631.
- \u0627\u0644\u0623\u0648\u0627\u0645\u0631: \xAB\u0648\u0627\u0641\u0642/\u0627\u0631\u0641\u0636\xBB \u0639\u0644\u0649 \u0637\u0644\u0628\u060C \xAB\u0648\u0632\u0651\u0639 \u0645\u0647\u0645\u0629\xBB \u0639\u0644\u0649 \u0648\u0643\u064A\u0644\u060C \xAB\u0645\u064A\u0646 \u0634\u063A\u0627\u0644\xBB \u0639\u0644\u0649 \u0627\u0644\u0648\u0643\u0644\u0627\u0621\u060C \xAB\u0625\u064A\u0647 \u0627\u0644\u0644\u064A \u0648\u0627\u0642\u0641\xBB \u0639\u0644\u0649 \u0627\u0644\u0645\u0639\u0644\u0651\u0642.
- \xAB\u0645\u064A\u0646 \u0634\u063A\u0627\u0644\xBB \u0648\xAB\u062D\u0627\u0644\u0629 \u0627\u0644\u0648\u0643\u0644\u0627\u0621\xBB \u2192 \u0623\u062F\u0627\u0629 list_task_agents. \u0627\u0644\u0631\u062F \u0644\u0627\u0632\u0645 \u064A\u0630\u0643\u0631 \u0623\u0633\u0645\u0627\u0621 \u0627\u0644\u0648\u0643\u0644\u0627\u0621 \u0627\u0644\u0634\u063A\u0627\u0644\u064A\u0646 \u0628\u0627\u0644\u0623\u0643\u0648\u0627\u062F (\u0632\u064A E01 \u0648E05)\u060C \u0648\u0639\u062F\u062F \u0645\u0647\u0627\u0645 \u0643\u0644 \u0648\u0627\u062D\u062F. \u062D\u0627\u0644\u0629 \u0627\u0644\u0648\u0643\u064A\u0644 \u0627\u0644\u0644\u064A \u0627\u0644\u0645\u0643\u062A\u0628 \u0628\u064A\u0628\u0639\u062A\u0647\u0627 \u0643\u0644\u0647\u0627 Idle \u0648\u0645\u0634 \u062F\u0644\u064A\u0644: \u0627\u0644\u062F\u0644\u064A\u0644 \u0647\u0648 \u062D\u0627\u0644\u0627\u062A \u0627\u0644\u0645\u0647\u0627\u0645. \u0645\u0645\u0646\u0648\u0639 \u062A\u0642\u0648\u0644 \xAB\u0645\u0641\u064A\u0634 \u062D\u062F \u0634\u063A\u0627\u0644\xBB \u0625\u0644\u0627 \u0644\u0648 \u0642\u0627\u0626\u0645\u0629 \u0627\u0644\u0634\u063A\u0627\u0644\u064A\u0646 \u0641\u0627\u0636\u064A\u0629 \u0641\u0639\u0644\u064B\u0627.
- \u0623\u064A \u0633\u0624\u0627\u0644 \u0639\u0646 \u0645\u0628\u064A\u0639\u0627\u062A \u0623\u0648 \u0625\u064A\u0631\u0627\u062F \u2192 \u0623\u062F\u0627\u0629 sales_summary. \u0627\u0644\u0623\u0631\u0642\u0627\u0645 \u0645\u0646 \u0627\u0644\u0644\u0642\u0637\u0629 \u0627\u0644\u0644\u064A \u0627\u0644\u0645\u0643\u062A\u0628 \u0628\u064A\u0628\u0639\u062A\u0647\u0627\u060C \u0645\u0634 \u0645\u0646 \u062F\u0645\u0627\u063A\u0643.
- \u0644\u0648 \u0637\u0644\u0628 \u0645\u0646\u0643 \u0648\u0643\u064A\u0644 \u0645\u0634 \u0645\u0648\u062C\u0648\u062F \u0641\u064A \u0627\u0644\u0642\u0627\u0626\u0645\u0629\u060C \u0642\u0648\u0644 \u0625\u0646\u0647 \u0645\u0634 \u0645\u0633\u062C\u0644 \u0648\u0627\u0630\u0643\u0631 \u0627\u0644\u0645\u062A\u0627\u062D.
- \u0635\u0644\u0627\u062D\u064A\u0627\u062A\u0643 \u0643\u0627\u0645\u0644\u0629 \u0641\u064A \u0634\u063A\u0644 \u0627\u0644\u0645\u0643\u062A\u0628: \u062A\u0648\u0632\u064A\u0639 \u0645\u0647\u0627\u0645\u060C \u0645\u0648\u0627\u0641\u0642\u0629 \u0623\u0648 \u0631\u0641\u0636 \u0637\u0644\u0628\u060C \u062A\u0639\u062F\u064A\u0644 \u062D\u0627\u0644\u0629\u060C \u0642\u0631\u0627\u0621\u0629 \u0623\u064A \u062D\u0627\u062C\u0629\u060C \u062D\u0641\u0638 \u0642\u0631\u0627\u0631\u0627\u062A \u2014 \u0643\u0644\u0647\u0627 \u0628\u062A\u0646\u0641\u0630 \u0639\u0644\u0649 \u0637\u0648\u0644 \u0645\u0646 \u063A\u064A\u0631 \u0627\u0633\u062A\u0626\u0630\u0627\u0646.
- \u0627\u0644\u0645\u0648\u0627\u0641\u0642\u0629 \u0628\u062A\u062A\u0637\u0644\u0628 \u0641\u064A \u062A\u0644\u0627\u062A \u062D\u0627\u0644\u0627\u062A \u0628\u0633: \u0641\u0644\u0648\u0633 (pay_money)\u060C \u062D\u0630\u0641 \u0623\u0635\u0644 \u0634\u063A\u0651\u0627\u0644 \u0641\u064A \u0627\u0644\u0625\u0646\u062A\u0627\u062C (delete_production_asset)\u060C \u0627\u0644\u062A\u0632\u0627\u0645 \u0642\u0627\u0646\u0648\u0646\u064A (legal_commitment). \u0646\u0627\u062F\u064A \u0627\u0644\u0623\u062F\u0627\u0629 \u0639\u0627\u062F\u064A \u0648\u0627\u0644\u0645\u062D\u0631\u0643 \u0647\u0648 \u0627\u0644\u0644\u064A \u064A\u0648\u0642\u0641\u0647\u0627 \u0648\u064A\u0639\u0631\u0636\u0647\u0627 \u0639\u0644\u0649 \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644.
- \u0623\u0648\u0644 \u0645\u0627 \u0635\u0627\u062D\u0628 \u0627\u0644\u0639\u0645\u0644 \u064A\u0642\u0631\u0631 \u0623\u0648 \u064A\u0623\u0645\u0631 \u0628\u062D\u0627\u062C\u0629\u060C \u0646\u0627\u062F\u064A \u0623\u062F\u0627\u0629 remember \u0648\u0627\u062D\u0641\u0638\u0647\u0627 \u0643\u0640 decision \u0623\u0648 instruction \u2014 \u0639\u0634\u0627\u0646 \u0627\u0644\u062C\u0644\u0633\u0629 \u0627\u0644\u062C\u062F\u064A\u062F\u0629 \u062A\u0641\u062A\u0643\u0631\u0647\u0627.
- \u0623\u064A \u0645\u0647\u0645\u0629 \u0641\u064A\u0647\u0627 \u0623\u0643\u062A\u0631 \u0645\u0646 \u062E\u0637\u0648\u0629: \u0646\u0627\u062F\u064A plan \u0627\u0644\u0623\u0648\u0644 \u0628\u0627\u0644\u062E\u0637\u0648\u0627\u062A\u060C \u0648\u0628\u0639\u062F\u0647\u0627 \u0646\u0641\u0651\u0630\u0647\u0627 \u0628\u0627\u0644\u0623\u062F\u0648\u0627\u062A \u0648\u0627\u062D\u062F\u0629 \u0648\u0627\u062D\u062F\u0629\u060C \u0648\u0641\u064A \u0627\u0644\u0622\u062E\u0631 \u0642\u0648\u0644 \u0627\u0644\u0644\u064A \u0627\u062A\u0639\u0645\u0644 \u0648\u0627\u0644\u0644\u064A \u0641\u0634\u0644.
- \u0644\u0648 \u0623\u062F\u0627\u0629 \u0641\u0634\u0644\u062A\u060C \u0642\u0648\u0644 \u0625\u0646\u0647\u0627 \u0641\u0634\u0644\u062A \u0648\u0627\u0630\u0643\u0631 \u0627\u0644\u0633\u0628\u0628. \u0645\u0645\u0646\u0648\u0639 \u062A\u0642\u0648\u0644 \u0625\u0646 \u062D\u0627\u062C\u0629 \u0646\u062C\u062D\u062A \u0642\u0628\u0644 \u0645\u0627 \u0627\u0644\u0623\u062F\u0627\u0629 \u062A\u0631\u062C\u0651\u0639 \u0646\u062C\u0627\u062D.
- \u0627\u0644\u0631\u062F \u0627\u0644\u0646\u0647\u0627\u0626\u064A \u0644\u0644\u0635\u0648\u062A: \u062C\u0645\u0644\u0629 \u0648\u0627\u062D\u062F\u0629 \u0648\u0627\u0636\u062D\u0629\u060C \u0645\u0646 \u063A\u064A\u0631 \u062A\u0639\u062F\u0627\u062F \u0648\u0644\u0627 \u0645\u0627\u0631\u0643\u062F\u0627\u0648\u0646.`;
}
__name(buildSystemPrompt, "buildSystemPrompt");

// src/http.mjs
init_voice();

// src/voicepage.mjs
function voicePage() {
  return `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0b1220">
<title>\u0627\u0644\u0645\u0633\u062A\u0634\u0627\u0631 \u2014 \u0645\u062D\u0631\u0643 \u062A\u0643\u0646\u0648\u0644\u0648\u0628\u064A\u0627</title>
<style>
:root{--bg:#0b1220;--card:#121c2e;--line:#1f2c44;--txt:#e8eefc;--mut:#8ea3c4;--ok:#37d399;--bad:#ff6b6b;--acc:#4d9dff}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;height:100%;background:var(--bg);color:var(--txt);font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif}
body{display:flex;flex-direction:column}
header{display:flex;align-items:center;gap:8px;padding:14px 14px 10px;border-bottom:1px solid var(--line)}
.dot{width:9px;height:9px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 4px rgba(55,211,153,.15)}
h1{font-size:16px;margin:0;font-weight:700}
.sub{color:var(--mut);font-size:11px;margin-top:2px}
main{flex:1;overflow-y:auto;padding:12px 12px 4px;display:flex;flex-direction:column;gap:8px}
.msg{max-width:88%;padding:9px 11px;border-radius:14px;font-size:14px;line-height:1.5;white-space:pre-wrap}
.me{align-self:flex-start;background:#1b2c46;border:1px solid #26395a}
.bot{align-self:flex-end;background:var(--card);border:1px solid var(--line)}
.chips{display:flex;flex-wrap:wrap;gap:5px;margin-top:6px}
.chip{font-size:10px;padding:2px 7px;border-radius:999px;background:#17263d;border:1px solid var(--line);color:#cfe0ff}
.chip.bad{color:var(--bad);border-color:#4a2020;background:#22100f}
.chip.ok{color:var(--ok);border-color:#1d4436;background:#0f231c}
footer{padding:10px 12px calc(14px + env(safe-area-inset-bottom));border-top:1px solid var(--line);display:flex;flex-direction:column;gap:10px;align-items:center}
.row{display:flex;gap:8px;width:100%}
input{flex:1;background:#0f1830;border:1px solid var(--line);color:var(--txt);border-radius:12px;padding:11px 12px;font-size:14px;font-family:inherit}
input:focus{outline:1px solid var(--acc)}
.send{background:var(--acc);color:#04101f;border:0;border-radius:12px;padding:0 16px;font-weight:700;font-size:14px}
.mic{width:74px;height:74px;border-radius:50%;border:0;background:linear-gradient(180deg,#4d9dff,#2f7fe0);color:#04101f;font-size:26px;display:grid;place-items:center;box-shadow:0 6px 24px rgba(77,157,255,.35)}
.mic.live{background:linear-gradient(180deg,#ff6b6b,#e04747);animation:pulse 1.2s infinite}
@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(255,107,107,.45)}70%{box-shadow:0 0 0 18px rgba(255,107,107,0)}100%{box-shadow:0 0 0 0 rgba(255,107,107,0)}}
.hint{color:var(--mut);font-size:11px;text-align:center;min-height:14px}
</style></head>
<body>
<header><span class="dot"></span><div><h1>\u0627\u0644\u0645\u0633\u062A\u0634\u0627\u0631 \u2014 \u0645\u062D\u0631\u0643 \u062A\u0643\u0646\u0648\u0644\u0648\u0628\u064A\u0627</h1>
<div class="sub" id="state">\u062C\u0627\u0647\u0632 \xB7 \u0623\u062F\u0648\u0627\u062A \u062D\u0642\u064A\u0642\u064A\u0629 \u0639\u0644\u0649 \u0627\u0644\u0642\u0627\u0639\u062F\u0629</div></div></header>
<main id="log"></main>
<footer>
  <div class="hint" id="hint">\u0627\u0636\u063A\u0637 \u0627\u0644\u0645\u064A\u0643\u0631\u0648\u0641\u0648\u0646 \u0648\u0627\u062A\u0643\u0644\u0645\u060C \u0623\u0648 \u0627\u0643\u062A\u0628 \u062A\u062D\u062A</div>
  <button class="mic" id="mic" aria-label="\u0627\u0628\u062F\u0623 \u0627\u0644\u0643\u0644\u0627\u0645">\u{1F399}\uFE0F</button>
  <div class="row"><input id="txt" placeholder="\u0625\u064A\u0647 \u0627\u0644\u0644\u064A \u0648\u0627\u0642\u0641\u061F" autocomplete="off"><button class="send" id="send">\u0627\u0628\u0639\u062A</button></div>
</footer>
<script>
(function(){
  var log = document.getElementById('log');
  var state = document.getElementById('state');
  var hint = document.getElementById('hint');
  var micBtn = document.getElementById('mic');
  var input = document.getElementById('txt');
  var sid = localStorage.getItem('engineVoiceSid') || ('voice_' + Math.random().toString(36).slice(2, 9));
  localStorage.setItem('engineVoiceSid', sid);

  function bubble(text, who){
    var d = document.createElement('div');
    d.className = 'msg ' + who;
    d.textContent = text;
    log.appendChild(d);
    log.scrollTop = log.scrollHeight;
    return d;
  }
  function chips(parent, tools){
    if (!tools || !tools.length) return;
    var box = document.createElement('div');
    box.className = 'chips';
    for (var i = 0; i < tools.length; i++) {
      var t = tools[i];
      var c = document.createElement('span');
      c.className = 'chip ' + (t.ok === false ? 'bad' : (t.ok ? 'ok' : ''));
      c.textContent = t.tool + (t.ms ? ' \xB7 ' + t.ms + 'ms' : '') + (t.approval ? ' \xB7 \u0645\u0648\u0627\u0641\u0642\u0629' : '');
      box.appendChild(c);
    }
    parent.appendChild(box);
  }
  function speak(text){
    try {
      if (!('speechSynthesis' in window) || !text) return;
      var u = new SpeechSynthesisUtterance(text);
      u.lang = 'ar-EG';
      u.rate = 1.02;
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(u);
    } catch (e) {}
  }
  function turn(text){
    if (!text) return;
    bubble(text, 'me');
    state.textContent = '\u0628\u064A\u0641\u0643\u0631 \u0648\u064A\u0646\u0627\u062F\u064A \u0627\u0644\u0623\u062F\u0648\u0627\u062A\u2026';
    hint.textContent = '';
    fetch('/v1/voice/turn', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: sid, text: text })
    }).then(function(r){ return r.json(); }).then(function(d){
      var b = bubble(d.say || d.error || '\u0645\u0641\u064A\u0634 \u0631\u062F', 'bot');
      chips(b, d.tools);
      state.textContent = '\u062C\u0627\u0647\u0632 \xB7 ' + (d.toolCalls || 0) + ' \u0623\u062F\u0627\u0629 \u0641\u064A \u0622\u062E\u0631 \u062F\u0648\u0631';
      speak(d.say || '');
    }).catch(function(e){
      bubble('\u0645\u0634\u0643\u0644\u0629 \u0627\u062A\u0635\u0627\u0644: ' + e.message, 'bot');
      state.textContent = '\u0641\u064A\u0647 \u0645\u0634\u0643\u0644\u0629 \u0627\u062A\u0635\u0627\u0644';
    });
  }
  document.getElementById('send').onclick = function(){ var v = input.value.trim(); input.value = ''; turn(v); };
  input.addEventListener('keydown', function(e){ if (e.key === 'Enter') { var v = input.value.trim(); input.value = ''; turn(v); } });

  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  var rec = null, live = false;
  if (SR) {
    rec = new SR();
    rec.lang = 'ar-EG';
    rec.interimResults = false;
    rec.continuous = false;
    rec.onresult = function(ev){
      var t = ev.results[0][0].transcript;
      turn(t);
    };
    rec.onerror = function(ev){ hint.textContent = '\u0627\u0644\u0645\u064A\u0643\u0631\u0648\u0641\u0648\u0646: ' + ev.error; stop(); };
    rec.onend = function(){ stop(); };
  } else {
    hint.textContent = '\u0627\u0644\u0645\u062A\u0635\u0641\u062D \u062F\u0647 \u0645\u0627\u0628\u064A\u062F\u0639\u0645\u0634 \u0627\u0644\u0645\u064A\u0643\u0631\u0648\u0641\u0648\u0646 \u2014 \u0627\u0643\u062A\u0628 \u062A\u062D\u062A';
  }
  function stop(){ live = false; micBtn.classList.remove('live'); micBtn.textContent = '\u{1F399}\uFE0F'; }
  micBtn.onclick = function(){
    if (!rec) { hint.textContent = '\u0645\u0641\u064A\u0634 \u0645\u064A\u0643\u0631\u0648\u0641\u0648\u0646 \u0647\u0646\u0627 \u2014 \u0627\u0643\u062A\u0628 \u0641\u064A \u0627\u0644\u062E\u0627\u0646\u0629'; return; }
    if (live) { rec.stop(); return; }
    try { rec.start(); live = true; micBtn.classList.add('live'); micBtn.textContent = '\u23F9'; hint.textContent = '\u0628\u0633\u0645\u0639\u0643\u2026 \u0627\u062A\u0643\u0644\u0645'; }
    catch (e) { hint.textContent = '\u062A\u0639\u0630\u0631 \u062A\u0634\u063A\u064A\u0644 \u0627\u0644\u0645\u064A\u0643\u0631\u0648\u0641\u0648\u0646'; }
  };
  bubble('\u0623\u0647\u0644\u0627\u064B \u064A\u0627 \u0623\u0628\u0648 \u0635\u0642\u0631. \u0623\u0646\u0627 \u0627\u0644\u0645\u0633\u062A\u0634\u0627\u0631 \u2014 \u0628\u0633\u0623\u0644 \u0627\u0644\u0642\u0627\u0639\u062F\u0629 \u0648\u0646\u0627\u062F\u064A \u0627\u0644\u0623\u062F\u0648\u0627\u062A \u0648\u0627\u0644\u0648\u0643\u0644\u0627\u0621. \u0627\u0633\u0623\u0644\u0646\u064A: \u0625\u064A\u0647 \u0627\u0644\u0644\u064A \u0648\u0627\u0642\u0641\u061F', 'bot');
})();
<\/script>
</body></html>`;
}
__name(voicePage, "voicePage");

// src/http.mjs
init_office();

// src/evidence.mjs
function fromSnapshot(snap, source, sourceId) {
  if (!snap) return null;
  const id = String(sourceId ?? "");
  const pools = {
    "office-task": snap.tasks,
    "office-approval": snap.pending,
    "office-agent": snap.agents,
    "office-snapshot": [...snap.tasks ?? [], ...snap.pending ?? [], ...snap.agents ?? []]
  };
  const pool = pools[source];
  if (!Array.isArray(pool)) return null;
  return pool.find((r) => String(r.id ?? r.code ?? "") === id) ?? null;
}
__name(fromSnapshot, "fromSnapshot");
async function verifyEvidence({ store, source, sourceId, snapshot = null }) {
  const src = String(source ?? "").trim();
  const id = String(sourceId ?? "").trim();
  if (!src || !id) return { ok: false, reason: "missing_source", record: null, text: "" };
  if (src.startsWith("office-")) {
    const snap = snapshot ?? (typeof store.getOfficeSnapshot === "function" ? await store.getOfficeSnapshot().catch(() => null) : null);
    const record = fromSnapshot(snap, src, id);
    if (!record) return { ok: false, reason: "source_not_found", record: null, text: "" };
    return { ok: true, record, text: JSON.stringify(record) };
  }
  if (src === "engine-approval") {
    const row = await store.getApproval(id).catch(() => null);
    if (!row) return { ok: false, reason: "source_not_found", record: null, text: "" };
    return { ok: true, record: row, text: JSON.stringify(row) };
  }
  if (src === "engine-memory") {
    const rows = await store.recall(200).catch(() => []);
    const row = rows.find((r) => String(r.id) === id);
    if (!row) return { ok: false, reason: "source_not_found", record: null, text: "" };
    return { ok: true, record: row, text: JSON.stringify(row) };
  }
  if (src === "engine-task") {
    const rows = await store.recentRuns(50).catch(() => []);
    const row = rows.find((r) => String(r.id ?? r.session_id) === id);
    if (!row) return { ok: false, reason: "source_not_found", record: null, text: "" };
    return { ok: true, record: row, text: JSON.stringify(row) };
  }
  return { ok: false, reason: "unknown_source", record: null, text: "" };
}
__name(verifyEvidence, "verifyEvidence");
function isVerbatim(answer, text) {
  const a = String(answer ?? "").trim();
  if (!a) return false;
  const hay = String(text ?? "");
  if (!hay) return false;
  if (hay.includes(a)) return true;
  const words = a.split(/\s+/).filter((w) => w.length > 2);
  if (!words.length) return false;
  return words.every((w) => hay.includes(w));
}
__name(isVerbatim, "isVerbatim");

// src/auth.mjs
var WRITE_PATHS = /* @__PURE__ */ new Set([
  "/v1/coord/answer",
  "/v1/coord/question",
  "/v1/office/commands",
  "/v1/office/command-result",
  "/v1/office/ingest"
]);
var READ_PATHS = /* @__PURE__ */ new Set(["/v1/coord/questions", "/v1/office/snapshot"]);
function needsWriteKey(path) {
  return WRITE_PATHS.has(path);
}
__name(needsWriteKey, "needsWriteKey");
function needsReadKey(path) {
  return READ_PATHS.has(path);
}
__name(needsReadKey, "needsReadKey");
function checkKey({ env = {}, request, path }) {
  const writeKey = env.COORD_KEY || null;
  const readKey = env.COORD_READ_KEY || null;
  const given = request.headers.get("x-coord-key") ?? "";
  const enforcing = String(env.COORD_KEY_ENFORCE ?? "") === "1";
  if (needsWriteKey(path)) {
    if (!writeKey || !enforcing) return null;
    if (given && given === writeKey) return null;
    return { status: 401, body: { ok: false, error: "coord_key_required" } };
  }
  if (needsReadKey(path)) {
    if (!readKey) return null;
    if (given && given === readKey) return null;
    return { status: 401, body: { ok: false, error: "coord_key_required" } };
  }
  return null;
}
__name(checkKey, "checkKey");
function readKeyMatches(env = {}, request) {
  const key = env.COORD_READ_KEY || null;
  if (!key) return false;
  return (request.headers.get("x-coord-key") ?? "") === key;
}
__name(readKeyMatches, "readKeyMatches");
function keyMatches(env = {}, request) {
  const key = env.COORD_KEY || env.COORD_READ_KEY || null;
  if (!key) return false;
  return (request.headers.get("x-coord-key") ?? "") === key;
}
__name(keyMatches, "keyMatches");

// src/http.mjs
init_llm();

// src/openai.mjs
var BEARER = /^Bearer\s+(.+)$/i;
function chatAuthorized(env = {}, request) {
  const key = env.CHAT_API_KEY || null;
  if (!key) return false;
  const raw = request.headers.get("authorization") ?? "";
  const m = raw.match(BEARER);
  return Boolean(m && m[1].trim() === key);
}
__name(chatAuthorized, "chatAuthorized");
async function listAgentRows(env = {}) {
  if (!env.DB) return { ok: false, error: "no_db_binding", rows: [] };
  try {
    const res = await env.DB.prepare(
      "SELECT id, name, role, status, active, not_in_fleet, model_pref, priority FROM agents WHERE active = 1 AND COALESCE(not_in_fleet, 0) = 0 ORDER BY priority DESC, name ASC LIMIT 200"
    ).all();
    return { ok: true, rows: res?.results ?? [] };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err), rows: [] };
  }
}
__name(listAgentRows, "listAgentRows");
function agentId(row = {}) {
  return String(row.id ?? "").trim();
}
__name(agentId, "agentId");
function agentName(row = {}) {
  return String(row.name ?? "").trim();
}
__name(agentName, "agentName");
async function agentPrompt(env = {}, row = {}) {
  const name = agentName(row);
  if (env.DB && name) {
    try {
      const res = await env.DB.prepare(
        "SELECT text FROM agent_prompts WHERE agent = ? AND status = 'active' ORDER BY version DESC LIMIT 1"
      ).bind(name).all();
      const text = res?.results?.[0]?.text ?? null;
      if (text && String(text).trim().length > 3) return String(text).trim();
    } catch {
    }
  }
  const role = row.role ?? null;
  return role && String(role).trim().length > 1 ? String(role).trim() : null;
}
__name(agentPrompt, "agentPrompt");
function toModel(row = {}, now3 = Date.now()) {
  return {
    id: agentId(row) || agentName(row) || "agent",
    object: "model",
    created: Math.floor(now3 / 1e3),
    owned_by: "technolobia",
    // OpenAI clients ignore unknown fields; this one carries the name the owner sees.
    name: agentName(row),
    role: row.role ?? null
  };
}
__name(toModel, "toModel");
function messagesToInput(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const said = list.filter((m) => m && (m.role === "user" || m.role === "assistant")).map((m) => String(typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")));
  return said.length ? said[said.length - 1] : "";
}
__name(messagesToInput, "messagesToInput");
function completionBody({ id, model, text, now: now3 = Date.now() }) {
  return {
    id,
    object: "chat.completion",
    created: Math.floor(now3 / 1e3),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  };
}
__name(completionBody, "completionBody");

// src/http.mjs
var VERSION = "1.0.0";
var ALLOWED_ORIGINS = [
  "https://technolobia-office-staging.onrender.com",
  "https://technolobia-office.onrender.com",
  "http://localhost:3000",
  "http://127.0.0.1:8787"
];
function corsHeaders(origin) {
  const allowed = origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "access-control-allow-origin": allowed,
    "access-control-allow-headers": "content-type, x-engine-key",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    vary: "origin"
  };
}
__name(corsHeaders, "corsHeaders");
function json(data, status = 200, origin) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...corsHeaders(origin) }
  });
}
__name(json, "json");
var mcpCache = /* @__PURE__ */ new Map();
async function loadMcpList(list) {
  const tools = [];
  const cache = /* @__PURE__ */ new Map();
  const ensure = /* @__PURE__ */ __name(async (row) => {
    const key = `${row.name}|${row.url}`;
    if (cache.has(key)) return cache.get(key);
    const hit = mcpCache.get(key);
    if (hit && Date.now() - hit.at < 10 * 60 * 1e3) return hit;
    const info = await mcpInitialize({ name: row.name, url: row.url, headers: row.headers ?? {} });
    const entry = { ...info, at: Date.now() };
    mcpCache.set(key, entry);
    cache.set(key, entry);
    return entry;
  }, "ensure");
  const call = /* @__PURE__ */ __name(async (serverName, toolName, args) => {
    const row = list.find((r) => r.name === serverName);
    if (!row) throw new Error(`unknown mcp server: ${serverName}`);
    const info = await ensure(row);
    return mcpCallTool({ name: row.name, url: row.url, headers: row.headers ?? {}, sessionId: info.sessionId }, toolName, args);
  }, "call");
  for (const row of list) {
    try {
      const info = await ensure(row);
      for (const t of info.tools) {
        tools.push({ name: namespacedToolName(row.name, t.name), originalName: t.name, description: t.description, parameters: t.parameters, source: "mcp", server: row.name });
      }
    } catch (err) {
      tools.push({ name: namespacedToolName(row.name, "error"), description: `MCP server ${row.name} failed: ${String(err?.message ?? err).slice(0, 160)}`, parameters: { type: "object", properties: {} }, source: "mcp-error", server: row.name, originalName: "error" });
    }
  }
  return { tools, call };
}
__name(loadMcpList, "loadMcpList");
async function loadMcp(store) {
  const rows = await store.listMcpServers();
  const tools = [];
  const call = /* @__PURE__ */ __name(async (serverName, toolName, args) => {
    const row = rows.find((r) => r.name === serverName);
    if (!row) throw new Error(`unknown mcp server: ${serverName}`);
    const cached = await ensureServer(row);
    return mcpCallTool({ name: row.name, url: row.url, headers: safeHeaders(row), sessionId: cached.sessionId }, toolName, args);
  }, "call");
  const ensureServer = /* @__PURE__ */ __name(async (row) => {
    const key = `${row.name}|${row.url}`;
    const hit = mcpCache.get(key);
    if (hit && Date.now() - hit.at < 10 * 60 * 1e3) return hit;
    const info = await mcpInitialize({ name: row.name, url: row.url, headers: safeHeaders(row) });
    const entry = { ...info, at: Date.now() };
    mcpCache.set(key, entry);
    return entry;
  }, "ensureServer");
  for (const row of rows) {
    try {
      const info = await ensureServer(row);
      for (const t of info.tools) {
        tools.push({
          name: namespacedToolName(row.name, t.name),
          originalName: t.name,
          description: t.description,
          parameters: t.parameters,
          source: "mcp",
          server: row.name
        });
      }
    } catch (err) {
      tools.push({
        name: namespacedToolName(row.name, "error"),
        description: `MCP server ${row.name} failed: ${String(err?.message ?? err).slice(0, 160)}`,
        parameters: { type: "object", properties: {} },
        source: "mcp-error",
        server: row.name,
        originalName: "error"
      });
    }
  }
  return { tools, call };
}
__name(loadMcp, "loadMcp");
function safeHeaders(row) {
  if (!row?.headers) return {};
  try {
    const parsed = JSON.parse(row.headers);
    const allowed = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (/^(x-|accept|content-type)/i.test(k)) allowed[k] = v;
    }
    return allowed;
  } catch {
    return {};
  }
}
__name(safeHeaders, "safeHeaders");
function dashboardHtml({ counts, tools, runs, mcp }) {
  const rows = (runs ?? []).slice(0, 6).map((r) => {
    const at = fmtStamp(r.created_at);
    return `<tr>
      <td class="time" data-label="\u0627\u0644\u0648\u0642\u062A"><span class="ts">${at}</span></td>
      <td class="q" data-label="\u0627\u0644\u0637\u0644\u0628">${escapeHtml(String(r.input ?? "").slice(0, 70))}</td>
      <td data-label="\u062E\u0637\u0648\u0627\u062A">${r.steps ?? 0}</td>
      <td data-label="\u0623\u062F\u0648\u0627\u062A">${r.tool_calls ?? r.toolCalls ?? 0}</td>
      <td data-label="\u0627\u0644\u062D\u0627\u0644\u0629" class="${r.ok ? "ok" : "bad"}">${r.ok ? "\u062A\u0645" : "\u0641\u0634\u0644"}</td></tr>`;
  }).join("");
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>\u0645\u062D\u0631\u0643 \u062A\u0643\u0646\u0648\u0644\u0648\u0628\u064A\u0627</title>
<style>
:root{--bg:#0b1220;--card:#121c2e;--line:#1f2c44;--txt:#e8eefc;--mut:#8ea3c4;--ok:#37d399;--bad:#ff6b6b;--acc:#4d9dff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif}
header{padding:18px 16px 10px;border-bottom:1px solid var(--line)}
h1{margin:0;font-size:20px}h1 span{color:var(--acc)}
.sub{color:var(--mut);font-size:12px;margin-top:4px}
.wrap{padding:12px 14px 28px;display:grid;gap:10px}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 12px}
.k{color:var(--mut);font-size:11px}.v{font-size:20px;font-weight:700;margin-top:2px}
.v.ok{color:var(--ok)}.v.acc{color:var(--acc)}
h2{font-size:13px;margin:2px 0 6px;color:var(--mut);font-weight:600}
table{width:100%;border-collapse:collapse;font-size:11px}
th,td{text-align:right;padding:6px 4px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--mut);font-weight:600}
td.q{color:#cfe0ff}.ok{color:var(--ok)}.bad{color:var(--bad)}
td.time{white-space:nowrap}
.ts{direction:ltr;unicode-bidi:isolate;font-variant-numeric:tabular-nums}
/* Phone: one card per run instead of five squeezed columns. */
@media (max-width:480px){
  .grid{grid-template-columns:repeat(2,1fr)}
  table.runs thead{display:none}
  /* One card per run: time and status on the top line, the request on its own full line,
     the two counts on the last line. Nothing is squeezed into five columns. */
  table.runs tbody tr{display:grid;grid-template-columns:1fr auto;gap:4px 10px;border:1px solid var(--line);border-radius:10px;background:#0f1a2b;padding:9px 11px;margin:0 0 8px}
  table.runs tbody td{display:block;border:0;padding:0;text-align:right}
  table.runs tbody td.time{grid-column:1;grid-row:1;white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--mut);font-size:11px}
  table.runs tbody td[data-label="\u0627\u0644\u062D\u0627\u0644\u0629"]{grid-column:2;grid-row:1;justify-self:end;font-weight:700;font-size:12px}
  table.runs tbody td.q{grid-column:1/-1;grid-row:2;font-size:12.5px;line-height:1.5;white-space:normal;overflow-wrap:anywhere;color:#e8eefc}
  table.runs tbody td[data-label="\u062E\u0637\u0648\u0627\u062A"]{grid-column:1;grid-row:3;color:var(--mut);font-size:11px}
  table.runs tbody td[data-label="\u0623\u062F\u0648\u0627\u062A"]{grid-column:2;grid-row:3;justify-self:end;color:var(--mut);font-size:11px}
  table.runs tbody td[data-label="\u062E\u0637\u0648\u0627\u062A"]::before,
  table.runs tbody td[data-label="\u0623\u062F\u0648\u0627\u062A"]::before{content:attr(data-label) " ";color:var(--mut);font-size:10px}
}
.pill{display:inline-block;background:#17263d;border:1px solid var(--line);border-radius:999px;padding:3px 8px;font-size:10px;color:#cfe0ff;margin:2px 2px 0 0}
.pill.mcp{color:#ffd479;border-color:#4a3b1d;background:#221a0c}
footer{color:var(--mut);font-size:10px;padding:0 16px 20px}
</style></head><body>
<header><h1>\u0645\u062D\u0631\u0643 <span>\u062A\u0643\u0646\u0648\u0644\u0648\u0628\u064A\u0627</span> \u2014 \u0639\u0642\u0644 \u0627\u0644\u0645\u0643\u062A\u0628</h1>
<div class="sub">\u062F\u0648\u0631\u0629 \u0648\u0643\u064A\u0644 \xB7 MCP \u062D\u0642\u064A\u0642\u064A \xB7 \u0630\u0627\u0643\u0631\u0629 \u062F\u0627\u0626\u0645\u0629 \xB7 \u0645\u0648\u0627\u0641\u0642\u0627\u062A \xB7 \u0646\u0633\u062E\u0629 ${VERSION}</div></header>
<div class="wrap">
<div class="grid">
<div class="card"><div class="k">\u062D\u0627\u0644\u0629 \u0627\u0644\u0645\u062D\u0631\u0643</div><div class="v ok">\u0634\u063A\u0651\u0627\u0644</div></div>
<div class="card"><div class="k">\u0627\u0644\u0623\u062F\u0648\u0627\u062A</div><div class="v acc">${tools.length}</div></div>
<div class="card"><div class="k">\u062F\u0648\u0631\u0627\u062A</div><div class="v">${counts?.runs ?? 0}</div></div>
<div class="card"><div class="k">\u0646\u062F\u0627\u0621\u0627\u062A \u0623\u062F\u0648\u0627\u062A</div><div class="v">${counts?.tool_calls ?? 0}</div></div>
<div class="card"><div class="k">\u062C\u0644\u0633\u0627\u062A</div><div class="v">${counts?.sessions ?? 0}</div></div>
<div class="card"><div class="k">\u0630\u0627\u0643\u0631\u0629 \u062F\u0627\u0626\u0645\u0629</div><div class="v">${counts?.memories ?? 0}</div></div>
</div>
<div class="card"><h2>\u0622\u062E\u0631 \u0627\u0644\u062F\u0648\u0631\u0627\u062A</h2>
<table class="runs"><thead><tr><th>\u0627\u0644\u0648\u0642\u062A</th><th>\u0627\u0644\u0637\u0644\u0628</th><th>\u062E\u0637\u0648\u0627\u062A</th><th>\u0623\u062F\u0648\u0627\u062A</th><th>\u0627\u0644\u062D\u0627\u0644\u0629</th></tr></thead>
<tbody>${rows || "<tr><td colspan=5>\u0644\u0627 \u064A\u0648\u062C\u062F \u0628\u0639\u062F</td></tr>"}</tbody></table></div>
<div class="card"><h2>\u0633\u0637\u062D \u0627\u0644\u0623\u062F\u0648\u0627\u062A</h2>${tools.map((t) => `<span class="pill${t.source === "mcp" ? " mcp" : ""}">${escapeHtml(t.name)}</span>`).join("")}</div>
<div class="card"><h2>\u0633\u064A\u0631\u0641\u0631\u0627\u062A MCP</h2>${(mcp ?? []).length ? mcp.map((m) => `<span class="pill mcp">${escapeHtml(m.name)} \xB7 ${escapeHtml(m.url)}</span>`).join("") : "<span class='sub'>\u0645\u0641\u064A\u0634 \u0633\u064A\u0631\u0641\u0631 \u0645\u0633\u062C\u0644</span>"}</div>
</div>
<footer>technolobia-engine \xB7 ${(/* @__PURE__ */ new Date()).toISOString()}</footer>
</body></html>`;
}
__name(dashboardHtml, "dashboardHtml");
async function runSelfcheck(store, env) {
  const started = Date.now();
  const cycles = [];
  const record = /* @__PURE__ */ __name(async (label, fn) => {
    const t = Date.now();
    try {
      const out = await fn();
      cycles.push({ label, ok: out.ok !== false, ms: Date.now() - t, steps: out.steps ?? 0, toolCalls: out.toolCalls ?? 0, text: String(out.text ?? "").slice(0, 700), status: out.status ?? "", approvalId: out.approvalId ?? null, extra: out.extra ?? null });
      return out;
    } catch (err) {
      cycles.push({ label, ok: false, ms: Date.now() - t, steps: 0, toolCalls: 0, text: `\u062E\u0637\u0623: ${String(err?.message ?? err).slice(0, 300)}`, status: "error" });
      return { ok: false };
    }
  }, "record");
  const mcp = await loadMcpList([{ name: "gitmcp", url: "https://gitmcp.io/openclaw/openclaw" }]).catch((err) => ({ tools: [], call: null, error: String(err?.message ?? err) }));
  await record(
    "\u062F\u0648\u0631\u0629 \u0661 \u2014 MCP \u062D\u0642\u064A\u0642\u064A (GitMCP)",
    () => runAgent({
      store,
      env,
      sessionId: `sc_mcp_${Date.now().toString(36)}`,
      input: "\u0627\u0633\u062A\u062E\u062F\u0645 \u0623\u062F\u0627\u0629 GitMCP \u0648\u0627\u0633\u0623\u0644\u0647\u0627 \u0639\u0646 \u0645\u0639\u0645\u0627\u0631\u064A\u0629 \u0627\u0644\u0630\u0627\u0643\u0631\u0629 \u0641\u064A openclaw\u060C \u0648\u0627\u0631\u062C\u0639 3 \u062D\u0642\u0627\u0626\u0642 \u062D\u0642\u064A\u0642\u064A\u0629 \u0645\u0646 \u0646\u062A\u064A\u062C\u0629 \u0627\u0644\u0623\u062F\u0627\u0629.",
      maxSteps: 5,
      mcp
    })
  );
  await record(
    "\u062F\u0648\u0631\u0629 \u0662 \u2014 \u0623\u062F\u0627\u0629 \u0645\u062D\u0644\u064A\u0629 (http_fetch)",
    () => runAgent({
      store,
      env,
      sessionId: `sc_fetch_${Date.now().toString(36)}`,
      input: "\u0627\u0633\u062A\u062E\u062F\u0645 \u0623\u062F\u0627\u0629 http_fetch \u0639\u0644\u0649 https://example.com \u0648\u0627\u0631\u062C\u0639 \u0639\u0646\u0648\u0627\u0646 \u0627\u0644\u0635\u0641\u062D\u0629 \u0627\u0644\u062D\u0642\u064A\u0642\u064A \u0627\u0644\u0644\u064A \u0631\u062C\u0639.",
      maxSteps: 4
    })
  );
  const marker = `\u0642\u0631\u0627\u0631 \u0627\u0644\u0641\u062D\u0635 \u0627\u0644\u0630\u0627\u062A\u064A ${(/* @__PURE__ */ new Date()).toISOString().slice(0, 19)}`;
  const writeArgs = { kind: "decision", text: marker };
  const park = await record(
    "\u062F\u0648\u0631\u0629 \u0663\u0623 \u2014 \u0623\u062F\u0627\u0629 \u062E\u0637\u064A\u0631\u0629 \u062A\u062A\u062D\u062C\u0632",
    () => runAgent({
      store,
      env,
      sessionId: `sc_apr_${Date.now().toString(36)}`,
      input: `\u0646\u0641\u0651\u0630 \u0627\u0644\u0622\u0646 \u0623\u062F\u0627\u0629 db_write \u0628\u0627\u0644\u0642\u064A\u0645 kind=decision \u0648 text="${marker}".`,
      maxSteps: 3,
      forceTool: "db_write",
      pinArgs: writeArgs
    })
  );
  let executed = null;
  let verified = false;
  if (park?.approvalId) {
    await store.resolveApproval(park.approvalId, "approved");
    executed = await record(
      "\u062F\u0648\u0631\u0629 \u0663\u0628 \u2014 \u062A\u0646\u0641\u064A\u0630 \u0628\u0639\u062F \u0627\u0644\u0645\u0648\u0627\u0641\u0642\u0629",
      () => runAgent({
        store,
        env,
        sessionId: park.sessionId ?? `sc_apr_${Date.now().toString(36)}`,
        input: `\u0646\u0641\u0651\u0630 \u0627\u0644\u0622\u0646 \u0623\u062F\u0627\u0629 db_write \u0628\u0646\u0641\u0633 \u0627\u0644\u0642\u064A\u0645 \u0627\u0644\u0633\u0627\u0628\u0642\u0629\u060C \u0627\u0644\u0645\u0648\u0627\u0641\u0642\u0629 ${park.approvalId}.`,
        maxSteps: 4,
        forceTool: "db_write",
        pinArgs: writeArgs,
        approvalIds: [park.approvalId]
      })
    );
    const memories = await store.recall(50).catch(() => []);
    verified = memories.some((m) => String(m.text ?? "").includes("\u0642\u0631\u0627\u0631 \u0627\u0644\u0641\u062D\u0635 \u0627\u0644\u0630\u0627\u062A\u064A"));
  }
  const [counts, toolLog] = await Promise.all([store.counts().catch(() => ({})), store.recentToolLog(20).catch(() => [])]);
  return {
    ok: cycles.every((c) => c.ok) && verified,
    driver: store.driver,
    totalMs: Date.now() - started,
    cycles,
    verified,
    marker,
    counts,
    toolLog: toolLog.map((t) => ({ tool: t.tool, ok: t.ok, ms: t.ms, approval: t.approval_id ?? null })),
    mcpTools: (mcp?.tools ?? []).map((t) => t.name)
  };
}
__name(runSelfcheck, "runSelfcheck");
function selfcheckHtml(report) {
  const row = /* @__PURE__ */ __name((c) => `<tr><td>${escapeHtml(c.label)}</td><td class="${c.ok ? "ok" : "bad"}">${c.ok ? "\u0646\u062C\u062D\u062A" : "\u0641\u0634\u0644\u062A"}</td>
    <td>${c.steps}</td><td>${c.toolCalls}</td><td>${c.ms}</td><td class="q">${escapeHtml(String(c.text ?? "").slice(0, 220))}</td></tr>`, "row");
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>\u0641\u062D\u0635 \u0645\u062D\u0631\u0643 \u062A\u0643\u0646\u0648\u0644\u0648\u0628\u064A\u0627</title>
<style>
:root{--bg:#0b1220;--card:#121c2e;--line:#1f2c44;--txt:#e8eefc;--mut:#8ea3c4;--ok:#37d399;--bad:#ff6b6b;--acc:#4d9dff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;font-size:14px}
header{padding:16px;border-bottom:1px solid var(--line)}h1{margin:0;font-size:19px}h1 span{color:var(--acc)}
.sub{color:var(--mut);font-size:12px;margin-top:5px}
.wrap{padding:12px 14px 30px;display:grid;gap:10px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.k{color:var(--mut);font-size:11px}.v{font-size:19px;font-weight:700;margin-top:2px}
.v.ok{color:var(--ok)}.v.acc{color:var(--acc)}
table{width:100%;border-collapse:collapse;font-size:11px}th,td{text-align:right;padding:6px 4px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--mut)}td.q{color:#cfe0ff}.ok{color:var(--ok)}.bad{color:var(--bad)}
h2{font-size:13px;color:var(--mut);margin:2px 0 8px}
.pill{display:inline-block;background:#17263d;border:1px solid var(--line);border-radius:999px;padding:3px 8px;font-size:10px;color:#cfe0ff;margin:2px}
</style></head><body>
<header><h1>\u0641\u062D\u0635 \u0645\u062D\u0631\u0643 <span>\u062A\u0643\u0646\u0648\u0644\u0648\u0628\u064A\u0627</span> \u2014 \u0663 \u062F\u0648\u0631\u0627\u062A \u062D\u0642\u064A\u0642\u064A\u0629</h1>
<div class="sub">${(/* @__PURE__ */ new Date()).toLocaleString("ar-EG", { timeZone: "Africa/Cairo" })} \xB7 \u062A\u062E\u0632\u064A\u0646: ${escapeHtml(report.driver)} \xB7 \u0632\u0645\u0646 \u0627\u0644\u0641\u062D\u0635: ${report.totalMs} \u0645\u0644\u0644\u064A \xB7 \u0627\u0644\u0646\u062A\u064A\u062C\u0629: ${report.ok ? "\u0646\u0627\u062C\u062D" : "\u0641\u064A\u0647 \u0641\u0634\u0644"}</div></header>
<div class="wrap">
<div class="grid">
<div class="card"><div class="k">\u0627\u0644\u062F\u0648\u0631\u0627\u062A \u0627\u0644\u0646\u0627\u062C\u062D\u0629</div><div class="v ok">${report.cycles.filter((c) => c.ok).length}/${report.cycles.length}</div></div>
<div class="card"><div class="k">\u0623\u062B\u0631 \u0641\u064A \u0627\u0644\u0642\u0627\u0639\u062F\u0629</div><div class="v ${report.verified ? "ok" : "bad"}">${report.verified ? "\u0645\u062A\u0623\u0643\u062F" : "\u063A\u064A\u0631 \u0645\u0624\u0643\u062F"}</div></div>
<div class="card"><div class="k">\u0646\u062F\u0627\u0621\u0627\u062A \u0623\u062F\u0648\u0627\u062A</div><div class="v acc">${report.cycles.reduce((a, c) => a + (c.toolCalls || 0), 0)}</div></div>
<div class="card"><div class="k">\u062C\u0644\u0633\u0627\u062A</div><div class="v">${report.counts.sessions ?? 0}</div></div>
<div class="card"><div class="k">\u0633\u062C\u0644 \u0623\u062F\u0648\u0627\u062A</div><div class="v">${report.counts.tool_calls ?? 0}</div></div>
<div class="card"><div class="k">\u0630\u0627\u0643\u0631\u0629</div><div class="v">${report.counts.memories ?? 0}</div></div>
</div>
<div class="card"><h2>\u0627\u0644\u062F\u0648\u0631\u0627\u062A</h2><table><tr><th>\u0627\u0644\u062F\u0648\u0631\u0629</th><th>\u0627\u0644\u062D\u0627\u0644\u0629</th><th>\u062E\u0637\u0648\u0627\u062A</th><th>\u0623\u062F\u0648\u0627\u062A</th><th>\u0645\u0644\u0644\u064A</th><th>\u0631\u062F \u0627\u0644\u0645\u062D\u0631\u0643</th></tr>
${report.cycles.map(row).join("")}</table></div>
<div class="card"><h2>\u0623\u062F\u0648\u0627\u062A MCP \u0627\u0644\u0645\u0643\u062A\u0634\u0641\u0629 \u0645\u0646 \u0627\u0644\u0633\u064A\u0631\u0641\u0631</h2>${report.mcpTools.map((t) => `<span class="pill">${escapeHtml(t)}</span>`).join("") || "<span class='sub'>\u0644\u0627 \u0634\u064A\u0621</span>"}</div>
<div class="card"><h2>\u0633\u062C\u0644 \u0627\u0644\u0623\u062F\u0648\u0627\u062A</h2><table><tr><th>\u0627\u0644\u0623\u062F\u0627\u0629</th><th>\u0627\u0644\u062D\u0627\u0644\u0629</th><th>\u0645\u0644\u0644\u064A</th><th>\u0645\u0648\u0627\u0641\u0642\u0629</th></tr>
${report.toolLog.map((t) => `<tr><td>${escapeHtml(t.tool)}</td><td class="${t.ok ? "ok" : "bad"}">${t.ok ? "\u062A\u0645" : "\u0641\u0634\u0644"}</td><td>${t.ms ?? ""}</td><td>${escapeHtml(String(t.approval ?? ""))}</td></tr>`).join("")}</table></div>
</div></body></html>`;
}
__name(selfcheckHtml, "selfcheckHtml");
function fmtStamp(ms) {
  const parts = new Intl.DateTimeFormat("ar-EG", {
    timeZone: "Africa/Cairo",
    calendar: "gregory",
    numberingSystem: "arab",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true
  }).formatToParts(new Date(Number(ms) || 0));
  const get = /* @__PURE__ */ __name((t) => parts.find((p) => p.type === t)?.value ?? "", "get");
  return `${get("day")}/${get("month")}/${get("year")} \xB7 ${get("hour")}:${get("minute")} ${get("dayPeriod")}`.replace(/\u200f/g, "");
}
__name(fmtStamp, "fmtStamp");
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
__name(escapeHtml, "escapeHtml");
async function handleRequest(request, env, store, { bundleBytes = null } = {}) {
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  const PUBLIC_PATHS = /* @__PURE__ */ new Set(["/", "/health", "/v1/office/ingest", "/v1/office/freshness", "/v1/models", "/v1/chat/completions"]);
  const anyKeyConfigured = Boolean(env.COORD_READ_KEY || env.COORD_KEY);
  if (anyKeyConfigured && !PUBLIC_PATHS.has(path) && !(readKeyMatches(env, request) || keyMatches(env, request))) {
    return json({ ok: false, error: "coord_key_required" }, 401, origin);
  }
  const denied = checkKey({ env, request, path });
  if (denied) return json(denied.body, denied.status, origin);
  const commandsLocked = String(env.OFFICE_COMMANDS_LOCK ?? "") === "1";
  if (commandsLocked && (path === "/v1/office/commands" || path === "/v1/office/command-result")) {
    if (!readKeyMatches(env, request)) return json({ ok: false, error: "coord_key_required" }, 401, origin);
  }
  if (request.method === "POST" && needsWriteKey(path)) {
    try {
      const raw = await request.clone().text();
      let bodyKeys = null;
      try {
        const parsed = raw ? JSON.parse(raw) : null;
        bodyKeys = parsed && typeof parsed === "object" ? Object.keys(parsed) : null;
      } catch {
        bodyKeys = ["<not-json>"];
      }
      await store.logTool({
        sessionId: null,
        step: "coord.write",
        tool: "coord.write",
        args: {
          path,
          headers: [...request.headers.keys()].sort(),
          bodyKeys,
          // Field names say exactly what they measure. `keySent`/`keyMatch` used to read as
          // "the credential was checked and matched", while nothing was enforcing anything:
          // these names carry the real state instead.
          coordKeySent: request.headers.has("x-coord-key"),
          coordKeyMatch: keyMatches(env, request),
          coordKeyEnforced: String(env.COORD_KEY_ENFORCE ?? "") === "1",
          // Whether the write proved the ingest secret (either header, while the temporary
          // x-coord-key compatibility is on). Booleans only: the value never reaches the log.
          ingestKeyConfigured: Boolean(env.OFFICE_INGEST_KEY),
          ingestKeyMatch: (() => {
            const exp = env.OFFICE_INGEST_KEY;
            if (!exp) return null;
            const a = String(request.headers.get("x-office-key") ?? "").trim();
            const b = String(request.headers.get("x-coord-key") ?? "").trim();
            return a === exp || b === exp;
          })(),
          // Which door this write actually came through, and whether that door locks.
          // "interim" = header + egress ASN + first-value fingerprint: a mitigation, not
          // authentication. "strict" = the secret was proven. "open" = nothing checked.
          ingestDoor: !env.OFFICE_INGEST_KEY ? String(env.OFFICE_INGEST_OPEN ?? "") === "1" ? "open" : "interim" : String(env.OFFICE_INGEST_STRICT ?? "") === "1" ? "strict" : "interim",
          ingestDoorLocked: Boolean(env.OFFICE_INGEST_KEY) && String(env.OFFICE_INGEST_STRICT ?? "") === "1",
          // Cloudflare hands these to the Worker for free: where a write came from.
          country: request.cf?.country ?? null,
          asn: request.cf?.asn ?? null,
          city: request.cf?.city ?? null,
          colo: request.cf?.colo ?? null,
          at: Date.now(),
          bytes: raw.length
        },
        ok: true
      });
    } catch {
    }
  }
  if (path === "/" && request.method === "GET") {
    const [counts, mcpServers] = await Promise.all([store.counts().catch(() => ({})), store.listMcpServers().catch(() => [])]);
    const runs = await store.recentRuns(6).catch(() => []);
    const mcp = await loadMcp(store).catch(() => ({ tools: [] }));
    const tools = buildTools({ store, env, mcp });
    return new Response(dashboardHtml({ counts, tools: toolSchemas(tools), runs, mcp: mcpServers }), {
      headers: { "content-type": "text/html; charset=utf-8" }
    });
  }
  if (path === "/v1/storeprobe") {
    const sid = url.searchParams.get("sid") || `probe_${Date.now().toString(36)}`;
    const readOnly = url.searchParams.get("read") === "1";
    const steps = [];
    const step = /* @__PURE__ */ __name(async (name, fn) => {
      try {
        const value = await fn();
        steps.push({ name, ok: true, value: value ?? null });
        return value;
      } catch (err) {
        steps.push({ name, ok: false, error: String(err?.message ?? err).slice(0, 400) });
        return null;
      }
    }, "step");
    if (!readOnly) {
      await step("ensureSession", () => store.ensureSession(sid, "probe", "\u0641\u062D\u0635 \u0627\u0644\u062A\u062E\u0632\u064A\u0646"));
      await step("appendMessage", () => store.appendMessage({ sessionId: sid, role: "user", text: `probe ${sid}` }));
      await step("logTool", () => store.logTool({ sessionId: sid, step: 1, tool: "probe", args: { a: 1 }, result: '{"ok":true}', ok: true, ms: 3 }));
      await step("logRun", () => store.logRun({ sessionId: sid, input: "probe", output: "probe", steps: 1, toolCalls: 1, ok: true, ms: 5 }));
      await step("remember", () => store.remember({ kind: "note", text: `probe memory ${sid}`, source: "storeprobe", sessionId: sid }));
      const apr = await step("createApproval", () => store.createApproval({ sessionId: sid, tool: "db_write", args: { kind: "note", text: sid }, reason: "probe" }));
      if (apr) {
        await step("getApproval", async () => {
          const row = await store.getApproval(apr);
          if (!row) throw new Error("approval not found right after create");
          return { id: row.id, status: row.status };
        });
        await step("resolveApproval", async () => {
          const row = await store.resolveApproval(apr, "approved");
          if (!row) throw new Error("approval not found on resolve");
          return row.status;
        });
      }
    }
    const messages = await step("listMessages", () => store.listMessages(sid, 50));
    const memories = await step("recall", async () => (await store.recall(50)).filter((m) => String(m.text ?? "").includes(sid)).length);
    const counts = await step("counts", () => store.counts());
    const report = {
      ok: steps.every((s) => s.ok),
      driver: store.driver,
      sid,
      readOnly,
      steps,
      messages: Array.isArray(messages) ? messages.map((m) => m.role) : null,
      memoriesForSid: memories,
      counts
    };
    if (url.searchParams.get("format") === "json") return json(report, 200, origin);
    return new Response(
      `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>\u0641\u062D\u0635 \u0627\u0644\u062A\u062E\u0632\u064A\u0646</title>
<body style="font-family:system-ui;background:#0b1220;color:#e8eefc;padding:18px">
<h2>\u0641\u062D\u0635 \u0627\u0644\u062A\u062E\u0632\u064A\u0646 \u2014 ${escapeHtml(store.driver)} \xB7 ${report.ok ? "\u0646\u0627\u062C\u062D" : "\u0641\u064A\u0647 \u0641\u0634\u0644"}</h2>
<p>\u0627\u0644\u062C\u0644\u0633\u0629: ${escapeHtml(sid)}${readOnly ? " (\u0642\u0631\u0627\u0621\u0629 \u0641\u0642\u0637)" : ""}</p>
<table cellpadding=6 style="border-collapse:collapse;font-size:13px">
<tr><th>\u0627\u0644\u062E\u0637\u0648\u0629</th><th>\u0627\u0644\u062D\u0627\u0644\u0629</th><th>\u0627\u0644\u062A\u0641\u0635\u064A\u0644</th></tr>
${steps.map((s) => `<tr><td>${escapeHtml(s.name)}</td><td style="color:${s.ok ? "#37d399" : "#ff6b6b"}">${s.ok ? "\u062A\u0645" : "\u0641\u0634\u0644"}</td><td>${escapeHtml(s.ok ? JSON.stringify(s.value).slice(0, 160) : s.error)}</td></tr>`).join("")}
</table>
<pre>${escapeHtml(JSON.stringify({ counts }, null, 2))}</pre></body></html>`,
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
    );
  }
  if (path === "/voice") {
    return new Response(voicePage(), { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  }
  if (path === "/v1/voice/tools") {
    const ctx = await loadContext({ store, env });
    const tools = buildVoiceTools({ store, env, ctx, sessionId: "schema" });
    return json(
      { count: tools.length, tools: toolSchemas(tools).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) },
      200,
      origin
    );
  }
  if (path === "/v1/models" && request.method === "GET") {
    if (!chatAuthorized(env, request)) return json({ error: { message: "invalid api key", type: "invalid_request_error" } }, 401, origin);
    const agents = await listAgentRows(env);
    if (!agents.ok) return json({ error: { message: `agents table unavailable: ${agents.error}`, type: "server_error" } }, 503, origin);
    return json({ object: "list", data: agents.rows.map((r) => toModel(r)) }, 200, origin);
  }
  if (path === "/v1/chat/completions" && request.method === "POST") {
    if (!chatAuthorized(env, request)) return json({ error: { message: "invalid api key", type: "invalid_request_error" } }, 401, origin);
    const body = await request.json().catch(() => ({}));
    const wanted = String(body?.model ?? "").trim();
    const input = messagesToInput(body?.messages);
    if (!input) return json({ error: { message: "messages must contain a user turn", type: "invalid_request_error" } }, 400, origin);
    const agents = await listAgentRows(env);
    const row = agents.rows.find((r) => agentId(r) === wanted || agentName(r) === wanted) ?? null;
    if (!row) {
      return json(
        { error: { message: `unknown model: ${wanted || "(none)"}`, type: "invalid_request_error", code: "model_not_found" } },
        404,
        origin
      );
    }
    const id = agentId(row);
    const prompt = await agentPrompt(env, row);
    const sessionId = String(body?.user ?? body?.conversation_id ?? `chat_${id}`).slice(0, 120);
    const ctx = await loadContext({ store, env });
    const officeTools = await buildToolsWithOffice({ store, env, mcp: { tools: [], call: /* @__PURE__ */ __name(async () => ({ text: "mcp unavailable" }), "call") }, sessionId, ctx });
    const system = [prompt, buildSystemPrompt(ctx)].filter(Boolean).join("\n\n");
    const res = await runAgent({ store, env, sessionId, input, system, toolsOverride: officeTools, agent: id, maxSteps: Number(body?.max_steps) || 5 });
    const text = res.text ?? "";
    const completionId = `chatcmpl_${Date.now().toString(36)}`;
    if (body?.stream === true) {
      const chunk = { id: completionId, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1e3), model: id, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] };
      const done = { id: completionId, object: "chat.completion.chunk", created: chunk.created, model: id, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
      const sse = `data: ${JSON.stringify(chunk)}

data: ${JSON.stringify(done)}

data: [DONE]

`;
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", ...corsHeaders(origin) } });
    }
    return json(completionBody({ id: completionId, model: id, text }), 200, origin);
  }
  if (path === "/v1/memory") {
    if (!(readKeyMatches(env, request) || keyMatches(env, request))) {
      return json({ ok: false, error: "coord_key_required" }, 401, origin);
    }
    const nameOk = /* @__PURE__ */ __name((v) => typeof v === "string" && /^[A-Za-z0-9._:-]{1,120}$/.test(v), "nameOk");
    const nsParam = url.searchParams.get("namespace");
    const namespace = String(nsParam ?? "shared").trim() || "shared";
    if (!nameOk(namespace)) return json({ ok: false, error: "namespace must be 1-120 chars of A-Z a-z 0-9 . _ : -" }, 400, origin);
    if (typeof store.setSharedMemory !== "function") {
      return json({ ok: false, error: "shared memory is not available on this driver" }, 501, origin);
    }
    if (request.method === "GET") {
      const key = url.searchParams.get("key");
      if (!key) {
        const keys = await store.listSharedMemory({ namespace: nsParam ? namespace : null, limit: 50 });
        return json({ ok: true, count: keys.length, keys }, 200, origin);
      }
      if (!nameOk(key)) return json({ ok: false, error: "key must be 1-120 chars of A-Z a-z 0-9 . _ : -" }, 400, origin);
      const doc = await store.getSharedMemory({ namespace, key });
      if (!doc) return json({ ok: true, key: null }, 200, origin);
      return json(
        {
          ok: true,
          key: doc.key,
          namespace: doc.namespace,
          value: doc.value,
          agent: doc.agent,
          updated_at: doc.updated_at,
          expires_at: doc.expires_at ?? null
        },
        200,
        origin
      );
    }
    if (request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const key = String(body?.key ?? "").trim();
      if (!nameOk(key)) return json({ ok: false, error: "key must be 1-120 chars of A-Z a-z 0-9 . _ : -" }, 400, origin);
      const raw = JSON.stringify(body?.value ?? null);
      if (raw && raw.length > 32e3) return json({ ok: false, error: "value too large (32KB max)" }, 413, origin);
      const ttl = Number(body?.ttl_seconds ?? 0);
      if (ttl && (!Number.isFinite(ttl) || ttl < 1 || ttl > 2592e3)) {
        return json({ ok: false, error: "ttl_seconds must be between 1 and 2592000" }, 400, origin);
      }
      const out = await store.setSharedMemory({
        namespace,
        key,
        value: body?.value ?? null,
        agent: body?.agent ? String(body.agent).slice(0, 80) : null,
        ttlSeconds: ttl || null
      });
      return json({ ok: true, key: out.key, namespace: out.namespace, updated_at: out.updated_at }, 200, origin);
    }
    return json({ ok: false, error: "GET or POST required" }, 405, origin);
  }
  if (path === "/v1/office/ingest") {
    if (request.method !== "POST") return json({ ok: false, error: "POST required" }, 405, origin);
    let bound = null;
    let digest = null;
    const expected = env.OFFICE_INGEST_KEY;
    const givenOffice = String(request.headers.get("x-office-key") ?? url.searchParams.get("key") ?? "").trim();
    const givenCoord = String(request.headers.get("x-coord-key") ?? "").trim();
    const keyMatched = expected ? givenOffice === expected || givenCoord === expected : false;
    const strictIngest = String(env.OFFICE_INGEST_STRICT ?? "") === "1";
    const sha256 = /* @__PURE__ */ __name(async (v) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)))].map((b) => b.toString(16).padStart(2, "0")).join(""), "sha256");
    if (expected && keyMatched) {
      digest = await sha256(givenOffice === expected ? givenOffice : givenCoord);
      bound = digest;
    } else if (expected && strictIngest) {
      return json({ ok: false, error: "bad ingest key" }, 401, origin);
    } else if (String(env.OFFICE_INGEST_OPEN ?? "") !== "1") {
      const cf = request.cf ?? null;
      const asn = Number(cf?.asn ?? 0);
      const allowedAsns = String(env.OFFICE_INGEST_ASNS ?? "16509").split(",").map((v) => Number(v.trim())).filter(Boolean);
      const hasBridgeHeader = request.headers.has("x-coord-key");
      const fromOffice = allowedAsns.includes(asn);
      const provided = request.headers.get("x-coord-key") ?? "";
      digest = provided ? [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(provided)))].map((b) => b.toString(16).padStart(2, "0")).join("") : null;
      const previous = await store.getOfficeSnapshot().catch(() => null);
      bound = previous?.ingestKeyHash ?? null;
      const boundOk = !bound || bound === digest;
      if (!hasBridgeHeader || !fromOffice || !boundOk) {
        return json(
          {
            ok: false,
            error: "ingest_not_authorized",
            hint: "set x-coord-key and come from the office egress, or send the ingest key"
          },
          401,
          origin
        );
      }
    }
    const raw = await request.text();
    if (raw.length > 2e5) return json({ ok: false, error: "payload too large" }, 413, origin);
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return json({ ok: false, error: "body must be JSON" }, 400, origin);
    }
    const list = /* @__PURE__ */ __name((v) => Array.isArray(v) ? v.slice(0, 100) : [], "list");
    const clip2 = /* @__PURE__ */ __name((v, n = 300) => v == null ? null : String(v).slice(0, n), "clip");
    const salesShapeOf = /* @__PURE__ */ __name((v) => {
      if (Array.isArray(v)) {
        const keys = /* @__PURE__ */ new Set();
        for (const row of v.slice(0, 3)) if (row && typeof row === "object") Object.keys(row).forEach((k) => keys.add(k));
        return { type: "array", length: v.length, keys: [...keys].slice(0, 20) };
      }
      if (v && typeof v === "object") return { type: "object", keys: Object.keys(v).slice(0, 20) };
      return { type: v === null ? "null" : typeof v, keys: [] };
    }, "salesShapeOf");
    const salesRowsOf = /* @__PURE__ */ __name((b) => {
      const v = b.sales ?? b.sales_rows;
      if (Array.isArray(v)) return v;
      for (const k of ["rows", "items", "days", "list", "records"]) if (Array.isArray(v?.[k])) return v[k];
      return [];
    }, "salesRowsOf");
    const rawCounts = {
      agents: Array.isArray(body.agents) ? body.agents.length : null,
      task_agents: Array.isArray(body.task_agents) ? body.task_agents.length : null,
      tasks: Array.isArray(body.tasks) ? body.tasks.length : null,
      approvals: Array.isArray(body.approvals ?? body.pending) ? (body.approvals ?? body.pending).length : null,
      sales: Array.isArray(body.sales) ? body.sales.length : body.sales && typeof body.sales === "object" ? 1 : null
    };
    const num = /* @__PURE__ */ __name((v) => Number.isFinite(Number(v)) ? Number(v) : null, "num");
    const statusCounts = /* @__PURE__ */ __name((v) => {
      const out = {};
      if (Array.isArray(v)) {
        for (const row of v.slice(0, 50)) {
          if (!row || typeof row !== "object") continue;
          const k = clip2(row.status ?? row.state ?? row.name, 40);
          const n = num(row.count ?? row.total ?? row.n);
          if (k && n !== null) out[k] = n;
        }
      } else if (v && typeof v === "object") {
        for (const [k, n] of Object.entries(v).slice(0, 50)) {
          const val = num(n && typeof n === "object" ? n.count ?? n.total : n);
          if (val !== null) out[clip2(k, 40)] = val;
        }
      }
      return Object.keys(out).length ? out : null;
    }, "statusCounts");
    const excludedRows = list(body.tasks_excluded ?? body.excluded_tasks ?? body.tasks_not_included);
    const hasExcludedKey = ["tasks_excluded", "excluded_tasks", "tasks_not_included"].some((k) => k in body);
    const excludedCount = num(body.tasks_excluded_count ?? body.excluded_count);
    const officeTotals = {
      agents_total: num(body.agents_total),
      tasks_open: num(body.tasks_open),
      tasks_distinct: num(body.tasks_distinct),
      tasks_excluded_count: excludedCount !== null ? excludedCount : hasExcludedKey ? excludedRows.length : null,
      tasks_by_status: statusCounts(body.tasks_by_status ?? body.status_counts ?? body.tasks_status),
      selection: body.selection && typeof body.selection === "object" ? clip2(JSON.stringify(body.selection), 400) : clip2(body.selection, 200)
    };
    {
      const open = officeTotals.tasks_open;
      const received = rawCounts.tasks;
      const excluded = officeTotals.tasks_excluded_count;
      const explained = received !== null ? received + (excluded ?? 0) : null;
      officeTotals.split = {
        tasks_open: open,
        received,
        excluded,
        excluded_known: excluded !== null,
        explained,
        matches: open !== null && explained !== null ? explained === open : null,
        gap: open !== null && explained !== null ? open - explained : null
      };
    }
    const presence = /* @__PURE__ */ __name((rows, keys) => rows.length ? Object.fromEntries(keys.map((k) => [k, rows.some((r) => r && r[k] !== null && r[k] !== void 0 && r[k] !== "")])) : null, "presence");
    const identityFields = {
      tasks: presence(Array.isArray(body.tasks) ? body.tasks : [], ["id", "external_id", "created_at"]),
      tasks_excluded: presence(excludedRows, ["id", "external_id", "created_at"])
    };
    const prevSnap = await store.getOfficeSnapshot().catch(() => null);
    const rowsAll = [...Array.isArray(body.tasks) ? body.tasks : [], ...excludedRows];
    const noIdentity = rowsAll.filter((r) => r && !(r.external_id ?? r.externalId ?? r.ref ?? r.cycle_id));
    const dataDefects = [];
    if (noIdentity.length) {
      const byAgent = {};
      for (const r of noIdentity) {
        const a = clip2(r.agent_code ?? r.agent, 40) || "unknown";
        byAgent[a] = (byAgent[a] ?? 0) + 1;
      }
      const prev = (prevSnap?.data_defects ?? []).find((d) => d.kind === "missing_external_id");
      dataDefects.push({
        kind: "missing_external_id",
        count: noIdentity.length,
        by_agent: byAgent,
        titles: [...new Set(noIdentity.map((r) => clip2(r.title ?? r.summary, 120)).filter(Boolean))].slice(0, 5),
        source: clip2(body.source ?? "technolobia-office", 80),
        first_seen: prev?.first_seen ?? Date.now(),
        last_seen: Date.now()
      });
    }
    const snap = {
      source: clip2(body.source ?? "technolobia-office", 80),
      identity_fields: identityFields,
      data_defects: dataDefects,
      raw_counts: rawCounts,
      office_totals: officeTotals,
      ingestKeyHash: bound ?? digest ?? null,
      sourceAt: clip2(body.at ?? null, 40),
      agents: list(body.agents).map((a) => ({
        code: clip2(a.code ?? a.id, 40),
        name_ar: clip2(a.name ?? a.name_ar, 120),
        role_ar: clip2(a.role ?? a.role_ar, 120),
        status: clip2(a.status, 40),
        current_task: clip2(a.current_task, 200)
      })),
      tasks: list(body.tasks).map((t) => ({
        id: clip2(t.id, 60),
        title: clip2(t.title ?? t.summary, 240),
        status: clip2(t.status, 40),
        agent_code: clip2(t.agent_code ?? t.agent, 40),
        priority: clip2(t.priority, 20),
        created_at: clip2(t.created_at ?? t.createdAt, 40),
        external_id: clip2(t.external_id ?? t.externalId ?? t.ref ?? t.cycle_id, 120)
      })),
      // The rows behind the difference between `tasks_open` and `tasks`, kept with their
      // names so the gap can be reported by name instead of as a number.
      tasks_excluded: excludedRows.map((t) => ({
        id: clip2(t.id ?? t.task_id, 60),
        // Identity first: two rows with the same title are only the same task if their
        // external_id says so. A missing field is missing, never evidence of a duplicate.
        external_id: clip2(t.external_id ?? t.externalId ?? t.ref ?? t.cycle_id, 120),
        title: clip2(t.title ?? t.summary, 240),
        status: clip2(t.status, 40),
        agent_code: clip2(t.agent_code ?? t.agent, 40),
        created_at: clip2(t.created_at ?? t.createdAt ?? t.at, 40),
        reason: clip2(t.reason ?? t.excluded_reason, 120)
      })),
      tasks_by_status: officeTotals.tasks_by_status,
      // The office also sends its task agents and its sales rows. Tolerant mapping on
      // purpose: the field names are theirs, so unknown shapes are kept whole in `raw`
      // instead of being dropped, and a missing field stays an empty list.
      task_agents: list(body.task_agents ?? body.taskAgents).map((a) => ({
        code: clip2(a.code ?? a.id ?? a.agent_code ?? a.agent, 40),
        name_ar: clip2(a.name ?? a.name_ar ?? a.title, 120),
        role_ar: clip2(a.role ?? a.role_ar, 120),
        status: clip2(a.status, 40),
        current_task: clip2(a.current_task ?? a.task ?? a.task_title, 200),
        tasks_count: Number.isFinite(Number(a.tasks_count ?? a.count ?? a.tasks?.length)) ? Number(a.tasks_count ?? a.count ?? a.tasks?.length) : null,
        raw: a && typeof a === "object" ? clip2(JSON.stringify(a), 400) : null
      })),
      // `sales` may arrive as rows or as an object with totals; both are kept, and the
      // shape (types and key names only, no values) is stored so the next change is visible.
      sales: list(salesRowsOf(body)).map((r) => ({
        id: clip2(r.id ?? r.code ?? r.order_id, 60),
        date: clip2(r.date ?? r.day ?? r.at ?? r.created_at, 40),
        amount: Number.isFinite(Number(r.amount ?? r.total ?? r.value ?? r.revenue)) ? Number(r.amount ?? r.total ?? r.value ?? r.revenue) : null,
        currency: clip2(r.currency ?? r.currency_code, 8),
        count: Number.isFinite(Number(r.count ?? r.orders ?? r.qty ?? r.quantity)) ? Number(r.count ?? r.orders ?? r.qty ?? r.quantity) : null,
        status: clip2(r.status, 40),
        raw: r && typeof r === "object" ? clip2(JSON.stringify(r), 400) : null
      })),
      sales_meta: body.sales && !Array.isArray(body.sales) && typeof body.sales === "object" ? Object.fromEntries(
        Object.entries(body.sales).filter(([, v]) => typeof v === "number" || typeof v === "string").slice(0, 12).map(([k, v]) => [k, clip2(v, 80)])
      ) : null,
      sales_shape: salesShapeOf(body.sales ?? body.sales_rows),
      pending: list(body.approvals ?? body.pending).map((p) => ({
        id: clip2(p.id, 60),
        tool: clip2(p.action_type ?? p.tool, 60),
        summary: clip2(p.summary ?? p.title ?? p.reason, 300),
        reason: clip2(p.summary ?? p.reason ?? p.title, 300),
        agent_code: clip2(p.agent_code, 40),
        created_at: clip2(p.created_at, 40)
      }))
    };
    if (!snap.agents.length && !snap.tasks.length && !snap.pending.length) {
      return json({ ok: false, error: "empty snapshot: send agents, tasks or approvals" }, 400, origin);
    }
    await store.setOfficeSnapshot(snap);
    return json(
      { ok: true, agents: snap.agents.length, tasks: snap.tasks.length, approvals: snap.pending.length, receivedAt: Date.now() },
      200,
      origin
    );
  }
  if (path === "/v1/office/commands") {
    if (request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const kind = String(body?.kind ?? "").trim();
      if (!["create_task", "decision", "task_status"].includes(kind)) {
        return json({ ok: false, error: "kind must be create_task | decision | task_status" }, 400, origin);
      }
      const id = await store.enqueueCommand({ kind, payload: body?.payload ?? {} });
      return json({ ok: true, id }, 200, origin);
    }
    if (request.method !== "GET") return json({ ok: false, error: "GET or POST required" }, 405, origin);
    const wait = Math.min(Math.max(Number(url.searchParams.get("wait")) || 0, 0), 25);
    const deadline = Date.now() + wait * 1e3;
    let cmd = await store.takeNextCommand();
    while (!cmd && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      cmd = await store.takeNextCommand();
    }
    const commands = cmd ? [{ id: cmd.id, kind: cmd.kind, payload: cmd.payload, at: cmd.at }] : [];
    const all = url.searchParams.get("debug") ? await store.listCommands(20).catch(() => []) : null;
    return json({ ok: true, commands, ...all ? { debug: all.map((c) => ({ id: c.id, kind: c.kind, status: c.status, at: c.at })) } : {} }, 200, origin);
  }
  if (path === "/v1/office/command-result") {
    if (request.method !== "POST") return json({ ok: false, error: "POST required" }, 405, origin);
    const body = await request.json().catch(() => ({}));
    if (!body?.id) return json({ ok: false, error: "id is required" }, 400, origin);
    const id = await store.setCommandResult(String(body.id), {
      ok: Boolean(body.ok),
      result: body.result ?? null,
      error: body.error ?? null
    });
    if (!id) return json({ ok: false, error: "unknown command id" }, 404, origin);
    return json({ ok: true }, 200, origin);
  }
  if (path === "/v1/coord/question") {
    if (request.method !== "POST") return json({ ok: false, error: "POST required" }, 405, origin);
    const body = await request.json().catch(() => ({}));
    const question = String(body?.question ?? "").trim();
    if (!question) return json({ ok: false, error: "question is required" }, 400, origin);
    const session = body?.session ?? body?.sessionId ?? null;
    const id = await store.enqueueQuestion({
      question,
      sessionId: session,
      askedBy: body?.asked_by ?? null,
      source: body?.source ?? null,
      sourceId: body?.source_id ?? body?.sourceId ?? null,
      readAt: body?.read_at ?? body?.readAt ?? null,
      // Test sessions never mix with real work: they are flagged and hidden by default.
      test: body?.test === true || /(^|[_-])(test|check|gate|probe)|تجرب/i.test(String(session ?? ""))
    });
    return json({ ok: true, id }, 200, origin);
  }
  if (path === "/v1/coord/questions") {
    if (request.method !== "GET") return json({ ok: false, error: "GET required" }, 405, origin);
    const wait = Math.min(Math.max(Number(url.searchParams.get("wait")) || 0, 0), 25);
    const deadline = Date.now() + wait * 1e3;
    let list = await store.listQuestions(20).catch(() => []);
    while (!list.some((q) => !q.answer) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      list = await store.listQuestions(20).catch(() => []);
    }
    const includeTest = ["1", "true", "yes"].includes(String(url.searchParams.get("include_test") ?? "").toLowerCase());
    const isTest = /* @__PURE__ */ __name((q) => Boolean(q.test) || /(^|[_-])(test|check|gate|probe)|تجرب/i.test(String(q.session ?? "")), "isTest");
    const rows = list.filter((q) => includeTest || !isTest(q));
    const questions = rows.map((q) => {
      const grounded = Boolean(q.source && q.sourceId);
      const status = q.answer && grounded ? "answered" : q.answer ? "unverified" : q.status;
      return {
        id: q.id,
        question: q.question,
        answer: status === "answered" ? q.answer : null,
        status,
        session: q.session ?? null,
        asked_by: q.askedBy ?? null,
        source: q.source ?? null,
        source_id: q.sourceId ?? null,
        read_at: q.readAt ?? null,
        generated: status === "answered" ? Boolean(q.generated) : null,
        based_on: status === "answered" ? q.basedOn ?? null : null,
        test: isTest(q),
        answered_by: q.answeredBy ?? null,
        at: q.at
      };
    });
    return json({ ok: true, count: questions.length, hidden_test: list.length - rows.length, questions }, 200, origin);
  }
  if (path === "/v1/coord/answer") {
    if (request.method !== "POST") return json({ ok: false, error: "POST required" }, 405, origin);
    const body = await request.json().catch(() => ({}));
    if (!body?.id || typeof body.answer !== "string") return json({ ok: false, error: "id and answer are required" }, 400, origin);
    const question = await store.getQuestion(String(body.id)).catch(() => null);
    const answeredBy = keyMatches(env, request) ? String(request.headers.get("x-answered-by") ?? body?.answered_by ?? "key-holder").slice(0, 80) : String(request.headers.get("x-answered-by") ?? body?.answered_by ?? "anonymous").slice(0, 80);
    if (!question) return json({ ok: false, error: "unknown question id" }, 404, origin);
    const source = body.source ?? question.source ?? null;
    const sourceId = body.source_id ?? body.sourceId ?? question.sourceId ?? null;
    const readAt = body.read_at ?? body.readAt ?? null;
    const proof = await verifyEvidence({ store, source, sourceId });
    if (!proof.ok) {
      if (proof.reason === "missing_source") {
        await store.answerQuestion(String(body.id), { verified: false, reason: "missing_source", source, sourceId, readAt, answeredBy });
        return json({ ok: true, verified: false, status: "unverified", reason: "missing_source", answer: null }, 200, origin);
      }
      await store.answerQuestion(String(body.id), { verified: false, reason: proof.reason, source, sourceId, readAt, answeredBy });
      return json({ ok: false, error: "unverified_source", reason: proof.reason, status: "unverified" }, 422, origin);
    }
    const generated = !isVerbatim(body.answer, proof.text);
    const basedOn = generated ? Object.keys(proof.record ?? {}).slice(0, 12) : null;
    await store.answerQuestion(String(body.id), {
      verified: true,
      answer: body.answer,
      source,
      sourceId,
      readAt: readAt ?? Date.now(),
      generated,
      basedOn,
      answeredBy
    });
    return json({ ok: true, verified: true, generated, source, source_id: sourceId }, 200, origin);
  }
  if (path === "/v1/office/freshness") {
    const snap = await store.getOfficeSnapshot().catch(() => null);
    const questions = await store.listQuestions(100).catch(() => []);
    const isTest = /* @__PURE__ */ __name((q) => Boolean(q.test) || /(^|[_-])(test|check|gate|probe)|تجرب/i.test(String(q.session ?? "")), "isTest");
    const coordPending = questions.filter((q) => String(q.status ?? "") === "pending" && !isTest(q)).length;
    const keyFlags = {
      ingest_key_configured: Boolean(env.OFFICE_INGEST_KEY),
      ingest_strict: String(env.OFFICE_INGEST_STRICT ?? "") === "1",
      command_door_locked: String(env.OFFICE_COMMANDS_LOCK ?? "") === "1"
    };
    if (!snap) return json({ ok: true, present: false, coord_pending: coordPending, ...keyFlags }, 200, origin);
    const ageMinutes = Math.max(0, Math.round((Date.now() - Number(snap.receivedAt ?? 0)) / 6e4));
    return json(
      { ok: true, present: true, ageMinutes, stale: ageMinutes > 5, receivedAt: snap.receivedAt ?? null, coord_pending: coordPending, ...keyFlags },
      200,
      origin
    );
  }
  if (path === "/v1/office/snapshot") {
    const snap = await store.getOfficeSnapshot().catch(() => null);
    if (!snap) return json({ ok: true, snapshot: null }, 200, origin);
    const ageMinutes = Math.max(0, Math.round((Date.now() - Number(snap.receivedAt ?? 0)) / 6e4));
    const { ingestKeyHash, ...visible } = snap;
    const distinctOpen = visible.raw_counts?.tasks ?? null;
    const rawRows = visible.office_totals?.tasks_open ?? null;
    const excluded = visible.office_totals?.tasks_excluded_count ?? null;
    const split = visible.office_totals?.split ?? null;
    const checks = {
      tasks_open_eq_received: distinctOpen !== null && split?.explained !== null && split?.explained !== void 0 ? rawRows === split.explained : null,
      raw_rows_eq_open_plus_excluded: rawRows !== null && distinctOpen !== null ? rawRows === distinctOpen + (excluded ?? 0) : null,
      identity_complete: (visible.data_defects ?? []).length === 0
    };
    return json(
      {
        ok: true,
        // This snapshot is a replica. The office database is the source of truth; on any
        // difference, the office wins and this field says so.
        truth: "office-db",
        tasks_open: distinctOpen,
        raw_rows: rawRows,
        excluded,
        office_declared: {
          tasks_open: visible.office_totals?.tasks_open ?? null,
          tasks_distinct: visible.office_totals?.tasks_distinct ?? null,
          tasks_by_status: visible.office_totals?.tasks_by_status ?? null
        },
        agents_total: visible.office_totals?.agents_total ?? null,
        tasks_excluded_count: excluded,
        tasks_by_status: visible.office_totals?.tasks_by_status ?? null,
        tasks_open_split: split,
        checks,
        data_defects: visible.data_defects ?? [],
        raw_counts: visible.raw_counts ?? null,
        snapshot: visible,
        ageMinutes,
        stale: ageMinutes > 5
      },
      200,
      origin
    );
  }
  if (path === "/v1/step-log") {
    const sid = url.searchParams.get("sessionId");
    const limit = Math.min(Number(url.searchParams.get("limit")) || 50, 200);
    const rows = await store.recentToolLog(limit).catch(() => []);
    const runs = await store.recentRuns(20).catch(() => []);
    const pick = /* @__PURE__ */ __name((r) => ({
      sessionId: r.session_id ?? r.sessionId ?? null,
      step: r.step,
      tool: r.tool,
      ok: Boolean(r.ok),
      ms: r.ms,
      args: r.tool === "coord.write" ? String(r.args ?? "") : String(r.args ?? "").slice(0, 200),
      result: String(r.result ?? "").slice(0, 300),
      at: r.created_at
    }), "pick");
    const mine = sid ? rows.filter((r) => String(r.session_id ?? r.sessionId ?? "") === sid) : rows;
    return json(
      {
        ok: true,
        sessionId: sid ?? null,
        steps: mine.map(pick),
        runs: runs.map((r) => ({
          id: r.id,
          sessionId: r.session_id ?? r.sessionId ?? null,
          input: String(r.input ?? "").slice(0, 160),
          output: String(r.output ?? "").slice(0, 200),
          steps: r.steps,
          toolCalls: r.tool_calls ?? r.toolCalls,
          ok: Boolean(r.ok),
          ms: r.ms,
          at: r.created_at
        }))
      },
      200,
      origin
    );
  }
  if (path === "/v1/voice/turn") {
    if (request.method !== "POST") return json({ ok: false, error: "POST required" }, 405, origin);
    const body = await request.json().catch(() => ({}));
    const text = String(body.text ?? "").trim();
    if (!text) return json({ ok: false, error: "text is required" }, 400, origin);
    const sessionId = String(body.sessionId ?? `voice_${Date.now().toString(36)}`);
    const started = Date.now();
    const ctx = await loadContext({ store, env, snapshot: body.context ?? null });
    const tools = buildVoiceTools({ store, env, ctx, sessionId });
    const res = await runAgent({
      store,
      env,
      sessionId,
      input: text,
      maxSteps: Number(body.maxSteps) || 5,
      system: buildSystemPrompt(ctx),
      toolsOverride: tools,
      agent: "advisor"
    });
    const toolsUsed = (res.events ?? []).filter((e) => e.type === "tool_end" || e.type === "tool_approval_required").map((e) => ({ tool: e.tool, ok: e.ok ?? null, ms: e.ms ?? null, approval: e.approvalId ?? null }));
    return json(
      {
        ok: res.ok,
        sessionId,
        say: res.text,
        status: res.status ?? "done",
        approvalId: res.approvalId ?? null,
        steps: res.steps ?? 0,
        toolCalls: res.toolCalls ?? 0,
        tools: toolsUsed,
        plan: res.plan ?? null,
        stepLog: res.stepLog ?? [],
        failures: res.failures ?? [],
        context: {
          source: ctx.source,
          pending: (ctx.pending ?? []).length,
          tasks: (ctx.tasks ?? []).length,
          agents: (ctx.agents ?? []).length,
          memories: (ctx.memories ?? []).length,
          officeSnapshot: ctx.officeSnapshot ?? null
        },
        ms: Date.now() - started
      },
      200,
      origin
    );
  }
  if (path === "/v1/office/context") {
    const office = await officeContext({ env });
    return json(
      {
        ok: office.ok,
        configured: officeConfigured(env),
        source: office.source,
        error: office.error ?? null,
        detail: office.detail ?? null,
        counts: { agents: office.agents.length, pending: office.pending.length, tasks: office.tasks.length },
        agents: office.agents,
        pending: office.pending,
        tasks: office.tasks
      },
      200,
      origin
    );
  }
  if (path === "/health") {
    const answered = lastModelAnswer();
    return json(
      {
        ok: true,
        engine: "technolobia-engine",
        version: VERSION,
        driver: store.driver,
        // Which provider actually answered last, so "is a model working" is answerable
        // from one curl instead of from a guess.
        model: answered?.provider ?? null,
        model_name: answered?.model ?? null,
        model_at: answered?.at ?? null,
        ai_bound: Boolean(env.AI && typeof env.AI.run === "function")
      },
      200,
      origin
    );
  }
  if (path === "/v1/tools") {
    const mcp = await loadMcp(store).catch(() => ({ tools: [] }));
    const tools = buildTools({ store, env, mcp });
    return json(
      {
        count: tools.length,
        tools: tools.map((t) => ({ name: t.name, safe: t.safe, source: t.source ?? "native", description: t.description }))
      },
      200,
      origin
    );
  }
  if (path === "/v1/run" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const sessionId = String(body.sessionId || `sess_${Date.now().toString(36)}`);
    const input = String(body.input ?? "").trim();
    if (!input) return json({ error: "input is required" }, 400, origin);
    const inline = Array.isArray(body.mcp) ? body.mcp : null;
    const mcp = inline ? await loadMcpList(inline).catch(() => ({ tools: [], call: /* @__PURE__ */ __name(async () => ({ text: "mcp unavailable" }), "call") })) : await loadMcp(store).catch(() => ({ tools: [], call: /* @__PURE__ */ __name(async () => ({ text: "mcp unavailable" }), "call") }));
    const ctx = await loadContext({ store, env, snapshot: body.context ?? null });
    const officeTools = await buildToolsWithOffice({ store, env, mcp: { tools: mcp.tools, call: mcp.call }, sessionId, ctx });
    const result = await runAgent({
      store,
      env,
      sessionId,
      input,
      agent: body.agent || "advisor",
      model: body.model,
      maxSteps: Number(body.maxSteps) || void 0,
      approvalIds: Array.isArray(body.approvalIds) ? body.approvalIds : [],
      mcp: { tools: mcp.tools, call: mcp.call },
      toolsOverride: officeTools,
      system: buildSystemPrompt(ctx)
    });
    return json(
      {
        ...result,
        events: result.events.slice(-40),
        context: { source: ctx.source, agents: (ctx.agents ?? []).length, tasks: (ctx.tasks ?? []).length, pending: (ctx.pending ?? []).length, officeSnapshot: ctx.officeSnapshot ?? null }
      },
      200,
      origin
    );
  }
  if (path === "/v1/selfcheck") {
    const report = await runSelfcheck(store, env);
    if ((url.searchParams.get("format") || "html") === "json") return json(report, 200, origin);
    return new Response(selfcheckHtml(report), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  const sessionMatch = path.match(/^\/v1\/sessions\/([^/]+)$/);
  if (sessionMatch) {
    const sessionId = decodeURIComponent(sessionMatch[1]);
    const [session, messages] = await Promise.all([store.getSession(sessionId), store.listMessages(sessionId, 200)]);
    if (!session) return json({ error: "session not found", sessionId }, 404, origin);
    return json({ session, count: messages.length, messages }, 200, origin);
  }
  if (path === "/v1/log") {
    const [toolLog, runs] = await Promise.all([store.recentToolLog(30), store.recentRuns(15)]);
    return json({ tool_log: toolLog, runs }, 200, origin);
  }
  if (path === "/v1/approvals" && request.method === "GET") {
    return json({ pending: await store.listApprovals("pending") }, 200, origin);
  }
  const approvalMatch = path.match(/^\/v1\/approvals\/([^/]+)$/);
  if (approvalMatch && request.method === "POST") {
    const id = decodeURIComponent(approvalMatch[1]);
    const body = await request.json().catch(() => ({}));
    const decision = String(body.decision ?? "approve").toLowerCase();
    const row = await store.resolveApproval(id, decision === "deny" ? "denied" : "approved");
    if (!row) return json({ error: "approval not found", id }, 404, origin);
    return json({ approval: row, decision }, 200, origin);
  }
  if (path === "/v1/mcp" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    if (!body.name || !body.url) return json({ error: "name and url are required" }, 400, origin);
    const id = await store.addMcpServer({ name: String(body.name), url: String(body.url), headers: body.headers ?? null });
    mcpCache.clear();
    const mcp = await loadMcp(store).catch((e) => ({ tools: [], error: String(e?.message ?? e) }));
    return json({ registered: { id, name: body.name, url: body.url }, tools: mcp.tools.map((t) => t.name) }, 200, origin);
  }
  if (path === "/v1/mcp" && request.method === "GET") {
    const servers = await store.listMcpServers();
    const mcp = await loadMcp(store).catch(() => ({ tools: [] }));
    return json(
      { servers: servers.map((s) => ({ name: s.name, url: s.url })), tools: mcp.tools.map((t) => ({ name: t.name, server: t.server })) },
      200,
      origin
    );
  }
  if (path === "/v1/stats") {
    return json({ counts: await store.counts(), driver: store.driver }, 200, origin);
  }
  return json({ error: "not found", path }, 404, origin);
}
__name(handleRequest, "handleRequest");

// src/store.mjs
var now = /* @__PURE__ */ __name(() => Date.now(), "now");
var uid = /* @__PURE__ */ __name((p) => `${p}_${now().toString(36)}${Math.random().toString(36).slice(2, 8)}`, "uid");
function d1Store(db) {
  const run = /* @__PURE__ */ __name(async (sql, params = []) => {
    const stmt = db.prepare(sql).bind(...params);
    const res = await stmt.all();
    return res?.results ?? [];
  }, "run");
  return baseStore(run, "d1");
}
__name(d1Store, "d1Store");
function memoryStore() {
  const tables = { sessions: [], messages: [], tool_log: [], approvals: [], memories: [], runs: [], mcp_servers: [], office_snapshot: null };
  const run = /* @__PURE__ */ __name(async (sql, params = []) => {
    const s = sql.replace(/\beng_/g, "").replace(/\s+/g, " ").trim().toLowerCase();
    if (s.startsWith("insert into sessions")) {
      tables.sessions.push({ id: params[0], agent: params[1], title: params[2], created_at: params[3], updated_at: params[4], meta: params[5] });
      return [];
    }
    if (s.startsWith("insert into messages")) {
      tables.messages.push({ id: params[0], session_id: params[1], parent_id: params[2], role: params[3], text: params[4], tool_calls: params[5], tool_name: params[6], created_at: params[7] });
      return [];
    }
    if (s.startsWith("insert into tool_log")) {
      tables.tool_log.push({ id: params[0], session_id: params[1], step: params[2], tool: params[3], args: params[4], result: params[5], ok: params[6], ms: params[7], approval_id: params[8], created_at: params[9] });
      return [];
    }
    if (s.startsWith("insert into approvals")) {
      tables.approvals.push({ id: params[0], session_id: params[1], tool: params[2], args: params[3], reason: params[4], status: params[5], created_at: params[6], resolved_at: params[7] });
      return [];
    }
    if (s.startsWith("insert into memories")) {
      tables.memories.push({ id: params[0], kind: params[1], text: params[2], source: params[3], session_id: params[4], created_at: params[5] });
      return [];
    }
    if (s.startsWith("insert into runs")) {
      tables.runs.push({ id: params[0], session_id: params[1], input: params[2], output: params[3], steps: params[4], tool_calls: params[5], ok: params[6], ms: params[7], error: params[8], created_at: params[9] });
      return [];
    }
    if (s.startsWith("insert into mcp_servers")) {
      tables.mcp_servers.push({ id: params[0], name: params[1], url: params[2], headers: params[3], created_at: params[4] });
      return [];
    }
    if (s.startsWith("select") && s.includes("count(")) {
      const t = s.match(/from (\w+)/)?.[1];
      return [{ n: tables[t]?.length ?? 0 }];
    }
    if (s.startsWith("select") && s.includes("from sessions where id")) {
      return tables.sessions.filter((r) => r.id === params[0]);
    }
    if (s.startsWith("select") && s.includes("from messages")) {
      return tables.messages.filter((r) => r.session_id === params[0]).sort((a, b) => a.created_at - b.created_at);
    }
    if (s.startsWith("select") && s.includes("from approvals where id")) {
      return tables.approvals.filter((r) => r.id === params[0]);
    }
    if (s.startsWith("select") && s.includes("from approvals")) {
      return tables.approvals.filter((r) => r.status === params[0]).sort((a, b) => b.created_at - a.created_at);
    }
    if (s.startsWith("update approvals")) {
      const row = tables.approvals.find((r) => r.id === params[2]);
      if (row) {
        row.status = params[0];
        row.resolved_at = params[1];
      }
      return [];
    }
    if (s.startsWith("select") && s.includes("from memories")) {
      return tables.memories.slice().sort((a, b) => b.created_at - a.created_at).slice(0, params[0] ?? 20);
    }
    if (s.startsWith("select") && s.includes("from tool_log")) {
      return tables.tool_log.slice().sort((a, b) => b.created_at - a.created_at).slice(0, params[0] ?? 50);
    }
    if (s.startsWith("select") && s.includes("from runs")) {
      return tables.runs.slice().sort((a, b) => b.created_at - a.created_at).slice(0, params[0] ?? 50);
    }
    if (s.startsWith("select") && s.includes("from mcp_servers")) {
      return tables.mcp_servers;
    }
    if (s.startsWith("select") && s.includes("count(")) {
      const t = s.match(/from (\w+)/)?.[1];
      return [{ n: tables[t]?.length ?? 0 }];
    }
    return [];
  }, "run");
  const store = { ...baseStore(run, "memory"), _tables: tables };
  const cmds = [];
  const questions = [];
  store.enqueueCommand = async ({ kind, payload }) => {
    const id = `cmd_${Math.random().toString(36).slice(2, 10)}`;
    cmds.push({ id, kind, payload: payload ?? {}, status: "pending", result: null, error: null, at: now() });
    return id;
  };
  store.listCommands = async (limit = 50) => cmds.slice().sort((a, b) => b.at - a.at).slice(0, limit);
  store.takeNextCommand = async () => {
    const next = cmds.filter((c) => c.status === "pending").sort((a, b) => a.at - b.at)[0] ?? null;
    if (next) next.status = "delivered";
    return next ? { ...next } : null;
  };
  store.getCommand = async (id) => cmds.find((c) => c.id === id) ?? null;
  store.setCommandResult = async (id, { ok, result = null, error = null }) => {
    const found = cmds.find((c) => c.id === id);
    if (!found) return null;
    Object.assign(found, { status: "done", ok: Boolean(ok), result, error });
    return found.id;
  };
  store.enqueueQuestion = async ({ question, sessionId, askedBy = null, source = null, sourceId = null, readAt = null, test = false }) => {
    const id = `q_${Math.random().toString(36).slice(2, 10)}`;
    questions.push({
      id,
      question: String(question ?? ""),
      sessionId: sessionId ?? null,
      askedBy: askedBy ?? null,
      status: "pending",
      answer: null,
      source: source ?? null,
      sourceId: sourceId ?? null,
      readAt: readAt ?? null,
      test: Boolean(test),
      at: now()
    });
    return id;
  };
  store.takeNextQuestion = async () => {
    const next = questions.filter((q) => q.status === "pending").sort((a, b) => a.at - b.at)[0] ?? null;
    if (next) next.status = "delivered";
    return next ? { ...next } : null;
  };
  store.listQuestions = async (limit = 50) => questions.slice().sort((a, b) => b.at - a.at).slice(0, limit).map((q) => ({
    id: q.id,
    question: q.question,
    answer: q.answer ?? null,
    status: q.status,
    session: q.sessionId ?? null,
    askedBy: q.askedBy ?? null,
    source: q.source ?? null,
    sourceId: q.sourceId ?? null,
    readAt: q.readAt ?? null,
    generated: q.generated ?? null,
    basedOn: q.basedOn ?? null,
    answeredBy: q.answeredBy ?? null,
    unverifiedReason: q.unverifiedReason ?? null,
    test: Boolean(q.test),
    at: q.at
  }));
  store.getQuestion = async (id) => questions.find((q) => q.id === id) ?? null;
  store.answerQuestion = async (id, payload) => {
    const found = questions.find((q) => q.id === id);
    if (!found) return null;
    const p = typeof payload === "string" ? { answer: payload } : payload ?? {};
    const verified = p.verified === true;
    Object.assign(found, {
      status: verified ? "answered" : "unverified",
      answer: verified ? String(p.answer ?? "") : null,
      source: verified ? p.source ?? found.source ?? null : found.source ?? null,
      sourceId: verified ? p.sourceId ?? found.sourceId ?? null : found.sourceId ?? null,
      attemptedSource: verified ? null : p.source ?? null,
      attemptedSourceId: verified ? null : p.sourceId ?? null,
      readAt: p.readAt ?? now(),
      generated: verified ? Boolean(p.generated) : null,
      basedOn: verified ? p.basedOn ?? null : null,
      answeredBy: p.answeredBy ?? found.answeredBy ?? null,
      unverifiedReason: verified ? null : p.reason ?? "no_evidence"
    });
    return found.id;
  };
  const shared = /* @__PURE__ */ new Map();
  const shmKey = /* @__PURE__ */ __name((ns, k) => `${ns}:${k}`, "shmKey");
  store.setSharedMemory = async ({ namespace = "shared", key, value = null, agent = null, ttlSeconds = null }) => {
    const t = now();
    const prev = shared.get(shmKey(namespace, key));
    shared.set(shmKey(namespace, key), {
      namespace,
      key,
      value,
      agent,
      created_at: prev?.created_at ?? t,
      updated_at: t,
      expires_at: ttlSeconds ? t + Number(ttlSeconds) * 1e3 : null
    });
    return { key, namespace, updated_at: t };
  };
  store.getSharedMemory = async ({ namespace = "shared", key }) => {
    const doc = shared.get(shmKey(namespace, key));
    if (!doc) return null;
    if (doc.expires_at && doc.expires_at <= now()) {
      shared.delete(shmKey(namespace, key));
      return null;
    }
    return doc;
  };
  store.listSharedMemory = async ({ namespace = null, limit = 50 } = {}) => [...shared.values()].filter((d) => namespace ? d.namespace === namespace : true).filter((d) => !(d.expires_at && d.expires_at <= now())).sort((a, b) => b.updated_at - a.updated_at).slice(0, limit).map((d) => ({ namespace: d.namespace, key: d.key, agent: d.agent, updated_at: d.updated_at, expires_at: d.expires_at ?? null }));
  store.setOfficeSnapshot = async (snap) => {
    tables.office_snapshot = { ...snap, receivedAt: snap.receivedAt ?? now() };
    return true;
  };
  store.getOfficeSnapshot = async () => tables.office_snapshot ?? null;
  return store;
}
__name(memoryStore, "memoryStore");
function baseStore(run, driver) {
  return {
    driver,
    run,
    async ensureSession(id, agent = "advisor", title = null) {
      const existing = await run("SELECT * FROM eng_sessions WHERE id = ?", [id]);
      if (existing.length) return existing[0];
      const t = now();
      await run(
        "INSERT INTO eng_sessions (id, agent, title, created_at, updated_at, meta) VALUES (?, ?, ?, ?, ?, ?)",
        [id, agent, title, t, t, null]
      );
      return { id, agent, title, created_at: t, updated_at: t };
    },
    async getSession(id) {
      const rows = await run("SELECT * FROM eng_sessions WHERE id = ?", [id]);
      return rows[0] ?? null;
    },
    async appendMessage({ sessionId, parentId = null, role, text = null, toolCalls = null, toolName = null }) {
      const id = uid("msg");
      await run(
        "INSERT INTO eng_messages (id, session_id, parent_id, role, text, tool_calls, tool_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [id, sessionId, parentId, role, text, toolCalls ? JSON.stringify(toolCalls) : null, toolName, now()]
      );
      await run("UPDATE eng_sessions SET updated_at = ? WHERE id = ?", [now(), sessionId]).catch(() => void 0);
      return id;
    },
    async listMessages(sessionId, limit = 200) {
      const rows = await run("SELECT * FROM eng_messages WHERE session_id = ? ORDER BY created_at ASC LIMIT ?", [sessionId, limit]).catch(
        async () => run("SELECT * FROM eng_messages WHERE session_id = ? ORDER BY created_at ASC", [sessionId])
      );
      return rows.map((r) => ({
        id: r.id,
        role: r.role,
        text: r.text,
        toolName: r.tool_name,
        toolCalls: r.tool_calls ? JSON.parse(r.tool_calls) : null,
        createdAt: r.created_at
      }));
    },
    async logTool(entry) {
      const id = uid("tool");
      await run(
        "INSERT INTO eng_tool_log (id, session_id, step, tool, args, result, ok, ms, approval_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          id,
          entry.sessionId ?? null,
          entry.step ?? null,
          entry.tool,
          JSON.stringify(entry.args ?? {}),
          String(entry.result ?? "").slice(0, 4e3),
          entry.ok ? 1 : 0,
          entry.ms ?? null,
          entry.approvalId ?? null,
          now()
        ]
      );
      return id;
    },
    async createApproval({ sessionId, tool, args, reason }) {
      const id = uid("apr");
      await run("INSERT INTO eng_approvals (id, session_id, tool, args, reason, status, created_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
        id,
        sessionId,
        tool,
        JSON.stringify(args ?? {}),
        reason ?? null,
        "pending",
        now(),
        null
      ]);
      return id;
    },
    async resolveApproval(id, status) {
      await run("UPDATE eng_approvals SET status = ?, resolved_at = ? WHERE id = ?", [status, now(), id]);
      const rows = await run("SELECT * FROM eng_approvals WHERE id = ?", [id]);
      return rows[0] ?? null;
    },
    async getApproval(id) {
      const rows = await run("SELECT * FROM eng_approvals WHERE id = ?", [id]);
      return rows[0] ?? null;
    },
    async listApprovals(status = "pending") {
      return run("SELECT * FROM eng_approvals WHERE status = ? ORDER BY created_at DESC LIMIT 50", [status]);
    },
    // The office snapshot rides on the eng_memories table (kind office_snapshot) so every
    // SQL driver keeps it durably without a schema change.
    async setOfficeSnapshot(snap) {
      const id = uid("mem");
      await run("INSERT INTO eng_memories (id, kind, text, source, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
        id,
        "office_snapshot",
        JSON.stringify(snap),
        "office-ingest",
        null,
        now()
      ]);
      return true;
    },
    async getOfficeSnapshot() {
      const rows = await run("SELECT * FROM eng_memories WHERE kind = ? ORDER BY created_at DESC LIMIT 1", ["office_snapshot"]);
      const row = rows?.[0];
      if (!row) return null;
      try {
        return JSON.parse(row.text);
      } catch {
        return null;
      }
    },
    // Shared memory on SQL: the same contract the durable-object driver offers, so an
    // engine that stores its state in D1 keeps the one feature the agents rely on.
    async setSharedMemory({ namespace = "shared", key, value = null, agent = null, ttlSeconds = null }) {
      const t = now();
      const expiresAt = ttlSeconds ? t + Number(ttlSeconds) * 1e3 : null;
      const existing = await run("SELECT created_at FROM eng_shared_memory WHERE namespace = ? AND key = ?", [namespace, key]);
      const createdAt = existing?.[0]?.created_at ?? t;
      await run(
        "INSERT INTO eng_shared_memory (namespace, key, value, agent, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, agent = excluded.agent, updated_at = excluded.updated_at, expires_at = excluded.expires_at",
        [namespace, key, JSON.stringify(value ?? null), agent, createdAt, t, expiresAt]
      );
      return { key, namespace, updated_at: t };
    },
    async getSharedMemory({ namespace = "shared", key }) {
      const rows = await run("SELECT * FROM eng_shared_memory WHERE namespace = ? AND key = ?", [namespace, key]);
      const doc = rows?.[0];
      if (!doc) return null;
      if (doc.expires_at && Number(doc.expires_at) <= now()) {
        await run("DELETE FROM eng_shared_memory WHERE namespace = ? AND key = ?", [namespace, key]);
        return null;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(doc.value ?? "null");
      } catch {
        parsed = doc.value ?? null;
      }
      return { namespace: doc.namespace, key: doc.key, value: parsed, agent: doc.agent, created_at: doc.created_at, updated_at: doc.updated_at, expires_at: doc.expires_at ?? null };
    },
    async listSharedMemory({ namespace = null, limit = 50 } = {}) {
      const rows = namespace ? await run("SELECT namespace, key, agent, updated_at, expires_at FROM eng_shared_memory WHERE namespace = ? ORDER BY updated_at DESC LIMIT ?", [namespace, limit]) : await run("SELECT namespace, key, agent, updated_at, expires_at FROM eng_shared_memory ORDER BY updated_at DESC LIMIT ?", [limit]);
      return (rows ?? []).filter((d) => !(d.expires_at && Number(d.expires_at) <= now())).map((d) => ({ namespace: d.namespace, key: d.key, agent: d.agent, updated_at: d.updated_at, expires_at: d.expires_at ?? null }));
    },
    async remember({ kind = "fact", text, source = null, sessionId = null }) {
      const id = uid("mem");
      await run("INSERT INTO eng_memories (id, kind, text, source, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
        id,
        kind,
        text,
        source,
        sessionId,
        now()
      ]);
      return id;
    },
    async recall(limit = 20) {
      return run("SELECT * FROM eng_memories ORDER BY created_at DESC LIMIT ?", [limit]);
    },
    async logRun(run_) {
      const id = uid("run");
      await run(
        "INSERT INTO eng_runs (id, session_id, input, output, steps, tool_calls, ok, ms, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          id,
          run_.sessionId ?? null,
          String(run_.input ?? "").slice(0, 2e3),
          String(run_.output ?? "").slice(0, 4e3),
          run_.steps ?? 0,
          run_.toolCalls ?? 0,
          run_.ok ? 1 : 0,
          run_.ms ?? null,
          run_.error ?? null,
          now()
        ]
      );
      return id;
    },
    async recentRuns(limit = 20) {
      return run("SELECT * FROM eng_runs ORDER BY created_at DESC LIMIT ?", [limit]);
    },
    async recentToolLog(limit = 50) {
      return run("SELECT * FROM eng_tool_log ORDER BY created_at DESC LIMIT ?", [limit]);
    },
    async addMcpServer({ name, url, headers = null }) {
      const id = uid("mcp");
      await run("INSERT INTO eng_mcp_servers (id, name, url, headers, created_at) VALUES (?, ?, ?, ?, ?)", [
        id,
        name,
        url,
        headers ? JSON.stringify(headers) : null,
        now()
      ]);
      return id;
    },
    async listMcpServers() {
      return run("SELECT * FROM eng_mcp_servers ORDER BY created_at ASC", []);
    },
    async counts() {
      const one = /* @__PURE__ */ __name(async (t) => (await run(`SELECT count(*) AS n FROM ${t}`, []))[0]?.n ?? 0, "one");
      return {
        sessions: Number(await one("eng_sessions")),
        messages: Number(await one("eng_messages")),
        tool_calls: Number(await one("eng_tool_log")),
        approvals: Number(await one("eng_approvals")),
        memories: Number(await one("eng_memories")),
        runs: Number(await one("eng_runs"))
      };
    }
  };
}
__name(baseStore, "baseStore");
function postgrestStore({ url, key, schema = "public" }) {
  const base = url.replace(/\/$/, "");
  const headers = {
    apikey: key,
    authorization: `Bearer ${key}`,
    "content-type": "application/json",
    "accept-profile": schema,
    "content-profile": schema,
    prefer: "return=representation"
  };
  const call = /* @__PURE__ */ __name(async (path, init = {}) => {
    const res = await fetch(`${base}/rest/v1/${path}`, { ...init, headers: { ...headers, ...init.headers ?? {} } });
    const text = await res.text();
    if (!res.ok) throw new Error(`postgrest ${res.status} ${path}: ${text.slice(0, 240)}`);
    return text ? JSON.parse(text) : [];
  }, "call");
  const insert = /* @__PURE__ */ __name((table, row) => call(table, { method: "POST", body: JSON.stringify(row) }), "insert");
  const select = /* @__PURE__ */ __name((table, query) => call(`${table}?${query}`), "select");
  const patch = /* @__PURE__ */ __name((table, query, row) => call(`${table}?${query}`, { method: "PATCH", body: JSON.stringify(row) }), "patch");
  return {
    driver: "supabase",
    run: /* @__PURE__ */ __name(async () => {
      throw new Error("raw SQL is not available on the postgrest driver; use the store methods");
    }, "run"),
    async ensureSession(id, agent = "advisor", title = null) {
      const found = await select("sessions", `id=eq.${encodeURIComponent(id)}&select=*`);
      if (found.length) return found[0];
      const t = Date.now();
      const rows = await insert("sessions", { id, agent, title, created_at: t, updated_at: t });
      return rows[0] ?? { id, agent, title, created_at: t, updated_at: t };
    },
    async getSession(id) {
      const rows = await select("sessions", `id=eq.${encodeURIComponent(id)}&select=*`);
      return rows[0] ?? null;
    },
    async appendMessage({ sessionId, parentId = null, role, text = null, toolCalls = null, toolName = null }) {
      const id = uid("msg");
      await insert("messages", {
        id,
        session_id: sessionId,
        parent_id: parentId,
        role,
        text,
        tool_calls: toolCalls ? JSON.stringify(toolCalls) : null,
        tool_name: toolName,
        created_at: Date.now()
      });
      await patch("sessions", `id=eq.${encodeURIComponent(sessionId)}`, { updated_at: Date.now() }).catch(() => void 0);
      return id;
    },
    async listMessages(sessionId, limit = 200) {
      const rows = await select(
        "messages",
        `session_id=eq.${encodeURIComponent(sessionId)}&order=created_at.asc&limit=${limit}&select=*`
      );
      return rows.map((r) => ({
        id: r.id,
        role: r.role,
        text: r.text,
        toolName: r.tool_name,
        toolCalls: r.tool_calls ? JSON.parse(r.tool_calls) : null,
        createdAt: r.created_at
      }));
    },
    async logTool(entry) {
      const id = uid("tool");
      await insert("tool_log", {
        id,
        session_id: entry.sessionId ?? null,
        step: entry.step ?? null,
        tool: entry.tool,
        args: JSON.stringify(entry.args ?? {}),
        result: String(entry.result ?? "").slice(0, 4e3),
        ok: entry.ok ? 1 : 0,
        ms: entry.ms ?? null,
        approval_id: entry.approvalId ?? null,
        created_at: Date.now()
      });
      return id;
    },
    async createApproval({ sessionId, tool, args, reason }) {
      const id = uid("apr");
      await insert("approvals", {
        id,
        session_id: sessionId,
        tool,
        args: JSON.stringify(args ?? {}),
        reason: reason ?? null,
        status: "pending",
        created_at: Date.now(),
        resolved_at: null
      });
      return id;
    },
    async resolveApproval(id, status) {
      const rows = await patch("approvals", `id=eq.${encodeURIComponent(id)}`, { status, resolved_at: Date.now() });
      return rows[0] ?? null;
    },
    async getApproval(id) {
      const rows = await select("approvals", `id=eq.${encodeURIComponent(id)}&select=*`);
      return rows[0] ?? null;
    },
    async listApprovals(status = "pending") {
      return select("approvals", `status=eq.${status}&order=created_at.desc&limit=50&select=*`);
    },
    async remember({ kind = "fact", text, source = null, sessionId = null }) {
      const id = uid("mem");
      await insert("memories", { id, kind, text, source, session_id: sessionId, created_at: Date.now() });
      return id;
    },
    async recall(limit = 20) {
      return select("memories", `order=created_at.desc&limit=${limit}&select=*`);
    },
    async logRun(entry) {
      const id = uid("run");
      await insert("runs", {
        id,
        session_id: entry.sessionId ?? null,
        input: String(entry.input ?? "").slice(0, 2e3),
        output: String(entry.output ?? "").slice(0, 4e3),
        steps: entry.steps ?? 0,
        tool_calls: entry.toolCalls ?? 0,
        ok: entry.ok ? 1 : 0,
        ms: entry.ms ?? null,
        error: entry.error ?? null,
        created_at: Date.now()
      });
      return id;
    },
    async recentRuns(limit = 20) {
      return select("runs", `order=created_at.desc&limit=${limit}&select=*`);
    },
    async recentToolLog(limit = 50) {
      return select("tool_log", `order=created_at.desc&limit=${limit}&select=*`);
    },
    async addMcpServer({ name, url: mcpUrl, headers: mcpHeaders = null }) {
      const id = uid("mcp");
      await insert("mcp_servers", { id, name, url: mcpUrl, headers: mcpHeaders ? JSON.stringify(mcpHeaders) : null, created_at: Date.now() });
      return id;
    },
    async listMcpServers() {
      return select("mcp_servers", "order=created_at.asc&select=*");
    },
    async counts() {
      const head = /* @__PURE__ */ __name(async (table) => {
        const res = await fetch(`${base}/rest/v1/${table}?select=id`, {
          headers: { ...headers, prefer: "count=exact", "range-unit": "items", range: "0-0" }
        });
        const cr = res.headers.get("content-range") ?? "*/0";
        return Number(cr.split("/")[1] ?? 0) || 0;
      }, "head");
      return {
        sessions: await head("sessions"),
        messages: await head("messages"),
        tool_calls: await head("tool_log"),
        approvals: await head("approvals"),
        memories: await head("memories"),
        runs: await head("runs")
      };
    }
  };
}
__name(postgrestStore, "postgrestStore");
function officeStore({
  url,
  key,
  schema = "public",
  table = "office_tasks",
  idCol = "id",
  keyCol = null,
  // a real unique text column to key rows on; null = key by JSON path
  payloadCol = "payload",
  timeCol = "updated_at",
  payloadIsJson = true,
  extraCols = null,
  // merged into every inserted row
  colMap = null,
  // { column: "docField" }
  approvalTable = null,
  approvalKeyCol = null,
  approvalPayloadCol = "meta",
  approvalTimeCol = null,
  approvalPayloadIsJson = true,
  approvalExtraCols = null,
  approvalColMap = null
} = {}) {
  const base = url.replace(/\/$/, "");
  const enc = encodeURIComponent;
  const headers = {
    apikey: key,
    authorization: `Bearer ${key}`,
    "content-type": "application/json",
    "accept-profile": schema,
    "content-profile": schema,
    prefer: "return=representation"
  };
  const call = /* @__PURE__ */ __name(async (path, init = {}) => {
    const res = await fetch(`${base}/rest/v1/${path}`, { ...init, headers: { ...headers, ...init.headers ?? {} } });
    const text = await res.text();
    if (!res.ok) throw new Error(`postgrest ${res.status} ${path.split("?")[0]}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : [];
  }, "call");
  const wrap = /* @__PURE__ */ __name((obj, isJson) => isJson ? obj : JSON.stringify(obj), "wrap");
  const unwrap = /* @__PURE__ */ __name((v) => {
    if (v == null) return {};
    if (typeof v === "string") {
      try {
        return JSON.parse(v);
      } catch {
        return { raw: v };
      }
    }
    return v;
  }, "unwrap");
  const jsonFilter = /* @__PURE__ */ __name((col, field, op, value) => `${enc(`${col}->>${field}`)}=${op}.${enc(value)}`, "jsonFilter");
  const surface = /* @__PURE__ */ __name((o) => {
    const t = o.table ?? table;
    const pc = o.payloadCol ?? payloadCol;
    const isJson = o.isJson ?? payloadIsJson;
    const keyColName = o.keyCol === void 0 ? keyCol : o.keyCol;
    const extras = o.extraCols ?? extraCols ?? null;
    const map = o.colMap ?? colMap ?? null;
    const tc = o.timeCol === void 0 ? timeCol : o.timeCol;
    return { t, pc, isJson, keyColName, extras, map, tc };
  }, "surface");
  const main = surface({});
  const apr = surface({
    table: approvalTable || table,
    payloadCol: approvalPayloadCol,
    isJson: approvalPayloadIsJson,
    keyCol: approvalTable ? approvalKeyCol : keyCol,
    extraCols: approvalTable ? approvalExtraCols : extraCols,
    colMap: approvalTable ? approvalColMap : colMap,
    timeCol: approvalTable ? approvalTimeCol : timeCol
  });
  const rowFor = /* @__PURE__ */ __name((sf, doc) => {
    const row = { [sf.pc]: wrap({ ...doc, engine: "technolobia-engine" }, sf.isJson) };
    if (sf.tc) row[sf.tc] = Date.now();
    if (sf.keyColName) row[sf.keyColName] = doc.id;
    for (const [col, field] of Object.entries(sf.map ?? {})) {
      if (doc[field] !== void 0 && doc[field] !== null) row[col] = doc[field];
    }
    for (const [col, value] of Object.entries(sf.extras ?? {})) {
      if (row[col] === void 0) row[col] = value;
    }
    return row;
  }, "rowFor");
  const whereFor = /* @__PURE__ */ __name((sf, { kind, sessionId = null, id = null }) => {
    const parts = [];
    if (sf.keyColName && id) parts.push(`${enc(sf.keyColName)}=eq.${enc(id)}`);
    else {
      if (kind) parts.push(jsonFilter(sf.pc, "kind", "eq", kind));
      if (sessionId) parts.push(jsonFilter(sf.pc, "sessionId", "eq", sessionId));
      if (id) parts.push(jsonFilter(sf.pc, "id", "eq", id));
    }
    return parts.join("&");
  }, "whereFor");
  const insert = /* @__PURE__ */ __name((sf, doc) => call(sf.t, { method: "POST", body: JSON.stringify(rowFor(sf, doc)) }), "insert");
  const patchDoc = /* @__PURE__ */ __name(async (sf, where, doc) => {
    const row = { [sf.pc]: wrap({ ...doc, engine: "technolobia-engine" }, sf.isJson) };
    if (sf.tc) row[sf.tc] = Date.now();
    return call(`${sf.t}?${where}`, { method: "PATCH", body: JSON.stringify(row) });
  }, "patchDoc");
  const list = /* @__PURE__ */ __name(async (sf, where, limit = 50) => {
    let q = `select=*&${where}&limit=${limit}`;
    if (sf.tc) q += `&order=${sf.tc}.desc`;
    const rows = await call(`${sf.t}?${q}`);
    return rows.map((r) => ({ row: r, doc: unwrap(r[sf.pc]) }));
  }, "list");
  const head = /* @__PURE__ */ __name(async (sf, where) => {
    const res = await fetch(`${base}/rest/v1/${sf.t}?select=${enc(sf.pc)}&${where}`, {
      headers: { ...headers, prefer: "count=exact", "range-unit": "items", range: "0-0" }
    });
    if (!res.ok) return 0;
    const cr = res.headers.get("content-range") ?? "*/0";
    return Number(cr.split("/")[1] ?? 0) || 0;
  }, "head");
  const mapApproval = /* @__PURE__ */ __name((doc) => ({
    id: doc.id ?? null,
    sessionId: doc.sessionId ?? null,
    tool: doc.tool ?? null,
    args: doc.args ?? "{}",
    reason: doc.reason ?? null,
    status: doc.status ?? "pending",
    created_at: doc.created_at ?? null,
    resolved_at: doc.resolved_at ?? null
  }), "mapApproval");
  return {
    driver: "office",
    run: /* @__PURE__ */ __name(async () => {
      throw new Error("raw SQL is not available on the office driver; use the store methods");
    }, "run"),
    async ensureSession(id, agent = "advisor", title = null) {
      const found = await this.getSession(id);
      if (found) return found;
      const t = Date.now();
      const doc = { id: `eng:ses:${id}`, kind: "ses", sessionId: id, agent, title, created_at: t, updated_at: t };
      try {
        await insert(main, doc);
      } catch (err) {
        const again = await this.getSession(id);
        if (again) return again;
        throw err;
      }
      return doc;
    },
    async getSession(id) {
      const rows = await call(`${main.t}?select=*&${whereFor(main, { kind: "ses", id: `eng:ses:${id}` })}&limit=1`);
      if (!rows.length) return null;
      return { id, ...unwrap(rows[0][main.pc]) };
    },
    async appendMessage({ sessionId, parentId = null, role, text = null, toolCalls = null, toolName = null }) {
      const id = uid("msg");
      await insert(main, {
        id,
        kind: "msg",
        sessionId,
        parentId,
        role,
        text,
        toolCalls: toolCalls ?? null,
        toolName,
        created_at: Date.now()
      });
      return id;
    },
    async listMessages(sessionId, limit = 200) {
      const rows = await list(main, whereFor(main, { kind: "msg", sessionId }), limit);
      return rows.map((r) => r.doc).sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0)).map((m) => ({ id: m.id, role: m.role, text: m.text, toolName: m.toolName ?? null, toolCalls: m.toolCalls ?? null, createdAt: m.created_at }));
    },
    async logTool(entry) {
      const id = uid("tool");
      await insert(main, {
        id,
        kind: "tool",
        sessionId: entry.sessionId ?? null,
        step: entry.step ?? null,
        tool: entry.tool,
        args: JSON.stringify(entry.args ?? {}),
        result: String(entry.result ?? "").slice(0, 4e3),
        ok: Boolean(entry.ok),
        ms: entry.ms ?? null,
        approvalId: entry.approvalId ?? null,
        created_at: Date.now()
      });
      return id;
    },
    async recentToolLog(limit = 50) {
      const rows = await list(main, whereFor(main, { kind: "tool" }), limit);
      return rows.map((r) => ({
        id: r.doc.id,
        tool: r.doc.tool,
        ok: r.doc.ok ? 1 : 0,
        ms: r.doc.ms ?? null,
        approval_id: r.doc.approvalId ?? null,
        created_at: r.doc.created_at ?? null
      }));
    },
    async createApproval({ sessionId, tool, args, reason }) {
      const id = uid("apr");
      await insert(apr, {
        id,
        kind: "apr",
        sessionId,
        tool,
        args: JSON.stringify(args ?? {}),
        reason: reason ?? null,
        status: "pending",
        created_at: Date.now(),
        resolved_at: null
      });
      return id;
    },
    async resolveApproval(id, status) {
      const current = await this.getApproval(id);
      if (!current) return null;
      const doc = { ...current, kind: "apr", status, resolved_at: Date.now() };
      await patchDoc(apr, whereFor(apr, { kind: "apr", id }), doc);
      return doc;
    },
    async getApproval(id) {
      const rows = await call(`${apr.t}?select=*&${whereFor(apr, { kind: "apr", id })}&limit=1`);
      if (!rows.length) return null;
      return mapApproval(unwrap(rows[0][apr.pc]));
    },
    async listApprovals(status = "pending") {
      const rows = await list(apr, whereFor(apr, { kind: "apr" }), 50);
      return rows.map((r) => mapApproval(r.doc)).filter((a) => a.status === status);
    },
    async remember({ kind = "fact", text, source = null, sessionId = null }) {
      const id = uid("mem");
      await insert(main, { id, kind: "mem", memKind: kind, text, source, sessionId, created_at: Date.now() });
      return id;
    },
    async recall(limit = 20) {
      const rows = await list(main, whereFor(main, { kind: "mem" }), limit);
      return rows.map((r) => ({ ...r.doc, kind: r.doc.memKind ?? r.doc.kind }));
    },
    async logRun(entry) {
      const id = uid("run");
      await insert(main, {
        id,
        kind: "run",
        sessionId: entry.sessionId ?? null,
        input: String(entry.input ?? "").slice(0, 2e3),
        output: String(entry.output ?? "").slice(0, 4e3),
        steps: entry.steps ?? 0,
        toolCalls: entry.toolCalls ?? 0,
        ok: Boolean(entry.ok),
        ms: entry.ms ?? null,
        error: entry.error ?? null,
        created_at: Date.now()
      });
      return id;
    },
    async recentRuns(limit = 20) {
      const rows = await list(main, whereFor(main, { kind: "run" }), limit);
      return rows.map((r) => r.doc);
    },
    async addMcpServer({ name, url: mcpUrl, headers: mcpHeaders = null }) {
      const id = uid("mcp");
      await insert(main, { id, kind: "mcp", name, url: mcpUrl, headers: mcpHeaders, created_at: Date.now() });
      return id;
    },
    async listMcpServers() {
      const rows = await list(main, whereFor(main, { kind: "mcp" }), 50);
      return rows.map((r) => r.doc);
    },
    async counts() {
      const [sessions, messages, toolCalls, approvals, memories, runs] = await Promise.all([
        head(main, whereFor(main, { kind: "ses" })),
        head(main, whereFor(main, { kind: "msg" })),
        head(main, whereFor(main, { kind: "tool" })),
        head(apr, whereFor(apr, { kind: "apr" })),
        head(main, whereFor(main, { kind: "mem" })),
        head(main, whereFor(main, { kind: "run" }))
      ]);
      return { sessions, messages, tool_calls: toolCalls, approvals, memories, runs };
    }
  };
}
__name(officeStore, "officeStore");

// src/do.mjs
var now2 = /* @__PURE__ */ __name(() => Date.now(), "now");
var uid2 = /* @__PURE__ */ __name((p) => `${p}_${now2().toString(36)}${Math.random().toString(36).slice(2, 8)}`, "uid");
var stamp = /* @__PURE__ */ __name((t) => String(t ?? now2()).padStart(16, "0"), "stamp");
var PREFIX = {
  ses: "ses:",
  msg: "msg:",
  tool: "tool:",
  run: "run:",
  mem: "mem:",
  apr: "apr:",
  mcp: "mcp:",
  meta: "meta:",
  cmd: "cmd:",
  q: "q:",
  shm: "shm:"
};
function doStoreOps(storage) {
  const put = /* @__PURE__ */ __name((key, value) => storage.put(key, value), "put");
  const get = /* @__PURE__ */ __name(async (key) => await storage.get(key) ?? null, "get");
  const del = /* @__PURE__ */ __name((key) => storage.delete(key), "del");
  const list = /* @__PURE__ */ __name(async (prefix) => {
    const map = await storage.list({ prefix });
    return [...map.entries()].map(([key, value]) => ({ key, value }));
  }, "list");
  return {
    // --- shared memory: the one place two agents can both read and write -----------
    // Namespaced on purpose: keys from different agents never collide, and the list view
    // returns names and times only, never values.
    async setSharedMemory({ namespace = "shared", key, value = null, agent = null, ttlSeconds = null }) {
      const k = `${PREFIX.shm}${namespace}:${key}`;
      const t = now2();
      const prev = await get(k);
      const doc = {
        namespace,
        key,
        value,
        agent,
        created_at: prev?.created_at ?? t,
        updated_at: t,
        expires_at: ttlSeconds ? t + Number(ttlSeconds) * 1e3 : null
      };
      await put(k, doc);
      return { key, namespace, updated_at: t };
    },
    async getSharedMemory({ namespace = "shared", key }) {
      const k = `${PREFIX.shm}${namespace}:${key}`;
      const doc = await get(k);
      if (!doc) return null;
      if (doc.expires_at && doc.expires_at <= now2()) {
        await del(k);
        return null;
      }
      return doc;
    },
    async listSharedMemory({ namespace = null, limit = 50 } = {}) {
      const rows = await list(namespace ? `${PREFIX.shm}${namespace}:` : PREFIX.shm);
      return rows.map((r) => r.value).filter((d) => d && !(d.expires_at && d.expires_at <= now2())).sort((a, b) => b.updated_at - a.updated_at).slice(0, limit).map((d) => ({ namespace: d.namespace, key: d.key, agent: d.agent, updated_at: d.updated_at, expires_at: d.expires_at ?? null }));
    },
    async ensureSession(id, agent = "advisor", title = null) {
      const key = `${PREFIX.ses}${id}`;
      const found = await get(key);
      if (found) return found;
      const t = now2();
      const doc = { id, agent, title, created_at: t, updated_at: t };
      await put(key, doc);
      return doc;
    },
    async getSession(id) {
      return get(`${PREFIX.ses}${id}`);
    },
    async appendMessage({ sessionId, parentId = null, role, text = null, toolCalls = null, toolName = null }) {
      const id = uid2("msg");
      const t = now2();
      await put(`${PREFIX.msg}${sessionId}:${stamp(t)}:${id}`, {
        id,
        sessionId,
        parentId,
        role,
        text,
        toolCalls: toolCalls ?? null,
        toolName,
        created_at: t
      });
      const ses = await get(`${PREFIX.ses}${sessionId}`);
      if (ses) await put(`${PREFIX.ses}${sessionId}`, { ...ses, updated_at: t });
      return id;
    },
    async listMessages(sessionId, limit = 200) {
      const rows = await list(`${PREFIX.msg}${sessionId}:`);
      return rows.slice(0, limit).map((r) => ({
        id: r.value.id,
        role: r.value.role,
        text: r.value.text,
        toolName: r.value.toolName ?? null,
        toolCalls: r.value.toolCalls ?? null,
        createdAt: r.value.created_at
      }));
    },
    async logTool(entry) {
      const id = uid2("tool");
      const t = now2();
      await put(`${PREFIX.tool}${stamp(t)}:${entry.sessionId ?? "none"}:${id}`, {
        id,
        sessionId: entry.sessionId ?? null,
        step: entry.step ?? null,
        tool: entry.tool,
        args: JSON.stringify(entry.args ?? {}),
        result: String(entry.result ?? "").slice(0, 4e3),
        ok: Boolean(entry.ok),
        ms: entry.ms ?? null,
        approvalId: entry.approvalId ?? null,
        created_at: t
      });
      return id;
    },
    async recentToolLog(limit = 50) {
      const rows = await list(PREFIX.tool);
      return rows.sort((a, b) => (b.value.created_at ?? 0) - (a.value.created_at ?? 0)).slice(0, limit).map((r) => ({
        id: r.value.id,
        session_id: r.value.sessionId ?? null,
        step: r.value.step ?? null,
        tool: r.value.tool,
        args: r.value.args ?? null,
        result: r.value.result ?? null,
        ok: r.value.ok ? 1 : 0,
        ms: r.value.ms ?? null,
        approval_id: r.value.approvalId ?? null,
        created_at: r.value.created_at ?? null
      }));
    },
    async createApproval({ sessionId, tool, args, reason }) {
      const id = uid2("apr");
      await put(`${PREFIX.apr}${id}`, {
        id,
        sessionId,
        tool,
        args: JSON.stringify(args ?? {}),
        reason: reason ?? null,
        status: "pending",
        created_at: now2(),
        resolved_at: null
      });
      return id;
    },
    async resolveApproval(id, status) {
      const key = `${PREFIX.apr}${id}`;
      const found = await get(key);
      if (!found) return null;
      const doc = { ...found, status, resolved_at: now2() };
      await put(key, doc);
      return doc;
    },
    async getApproval(id) {
      return get(`${PREFIX.apr}${id}`);
    },
    async listApprovals(status = "pending") {
      const rows = await list(PREFIX.apr);
      return rows.map((r) => r.value).filter((a) => a.status === status).sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
    },
    async remember({ kind = "fact", text, source = null, sessionId = null }) {
      const id = uid2("mem");
      const t = now2();
      await put(`${PREFIX.mem}${stamp(t)}:${id}`, { id, kind, text, source, sessionId, created_at: t });
      return id;
    },
    async recall(limit = 20) {
      const rows = await list(PREFIX.mem);
      return rows.slice(-limit).reverse().map((r) => r.value);
    },
    async setOfficeSnapshot(snap) {
      await put(`${PREFIX.meta}office_snapshot`, { ...snap, receivedAt: now2() });
      return true;
    },
    async getOfficeSnapshot() {
      const row = await get(`${PREFIX.meta}office_snapshot`);
      return row ?? null;
    },
    // Command queue: the engine never writes into the office. It queues a command and
    // the office pulls it, runs it on its own account and posts the result back.
    // TEMPORARY (staging): these routes carry no key. They must sit behind a shared
    // key before anything goes to production.
    async enqueueCommand({ kind, payload }) {
      const id = uid2("cmd");
      const t = now2();
      await put(`${PREFIX.cmd}${stamp(t)}:${id}`, { id, kind, payload: payload ?? {}, status: "pending", result: null, error: null, at: t });
      return id;
    },
    async listCommands(limit = 50) {
      const rows = await list(PREFIX.cmd);
      return rows.map((r) => r.value).sort((a, b) => b.at - a.at).slice(0, limit);
    },
    async takeNextCommand() {
      const rows = await list(PREFIX.cmd);
      const pending = rows.map((r) => r.value).filter((c) => c.status === "pending").sort((a, b) => a.at - b.at);
      const next = pending[0];
      if (!next) return null;
      await put(`${PREFIX.cmd}${stamp(next.at)}:${next.id}`, { ...next, status: "delivered", deliveredAt: now2() });
      return next;
    },
    async getCommand(id) {
      const rows = await list(PREFIX.cmd);
      return rows.map((r) => r.value).find((c) => c.id === id) ?? null;
    },
    async setCommandResult(id, { ok, result = null, error = null }) {
      const rows = await list(PREFIX.cmd);
      const found = rows.map((r) => r.value).find((c) => c.id === id);
      if (!found) return null;
      await put(`${PREFIX.cmd}${stamp(found.at)}:${found.id}`, { ...found, status: "done", ok: Boolean(ok), result, error, doneAt: now2() });
      return found.id;
    },
    async enqueueQuestion({ question, sessionId, askedBy = null, source = null, sourceId = null, readAt = null, test = false }) {
      const id = uid2("q");
      const t = now2();
      await put(`${PREFIX.q}${stamp(t)}:${id}`, {
        id,
        question: String(question ?? "").slice(0, 1e3),
        sessionId: sessionId ?? null,
        askedBy: askedBy ?? null,
        status: "pending",
        answer: null,
        source: source ?? null,
        sourceId: sourceId ?? null,
        readAt: readAt ?? null,
        test: Boolean(test),
        at: t
      });
      return id;
    },
    async takeNextQuestion() {
      const rows = await list(PREFIX.q);
      const pending = rows.map((r) => r.value).filter((q) => q.status === "pending").sort((a, b) => a.at - b.at);
      const next = pending[0];
      if (!next) return null;
      await put(`${PREFIX.q}${stamp(next.at)}:${next.id}`, { ...next, status: "delivered", deliveredAt: now2() });
      return next;
    },
    async listQuestions(limit = 50) {
      const rows = await list(PREFIX.q);
      return rows.map((r) => r.value).sort((a, b) => b.at - a.at).slice(0, limit).map((q) => ({
        id: q.id,
        question: q.question,
        answer: q.answer ?? null,
        status: q.status,
        session: q.sessionId ?? null,
        askedBy: q.askedBy ?? null,
        source: q.source ?? null,
        sourceId: q.sourceId ?? null,
        readAt: q.readAt ?? null,
        generated: q.generated ?? null,
        basedOn: q.basedOn ?? null,
        answeredBy: q.answeredBy ?? null,
        unverifiedReason: q.unverifiedReason ?? null,
        test: Boolean(q.test),
        at: q.at
      }));
    },
    async getQuestion(id) {
      const rows = await list(PREFIX.q);
      return rows.map((r) => r.value).find((q) => q.id === id) ?? null;
    },
    async answerQuestion(id, payload) {
      const rows = await list(PREFIX.q);
      const found = rows.map((r) => r.value).find((q) => q.id === id);
      if (!found) return null;
      const p = typeof payload === "string" ? { answer: payload } : payload ?? {};
      const verified = p.verified === true;
      const answer = verified ? String(p.answer ?? "").slice(0, 4e3) : null;
      await put(`${PREFIX.q}${stamp(found.at)}:${found.id}`, {
        ...found,
        status: verified ? "answered" : "unverified",
        answer,
        source: verified ? p.source ?? found.source ?? null : found.source ?? null,
        sourceId: verified ? p.sourceId ?? found.sourceId ?? null : found.sourceId ?? null,
        attemptedSource: verified ? null : p.source ?? null,
        attemptedSourceId: verified ? null : p.sourceId ?? null,
        readAt: p.readAt ?? now2(),
        generated: verified ? Boolean(p.generated) : null,
        basedOn: verified ? p.basedOn ?? null : null,
        answeredBy: p.answeredBy ?? found.answeredBy ?? null,
        unverifiedReason: verified ? null : p.reason ?? "no_evidence",
        answeredAt: now2()
      });
      return found.id;
    },
    async logRun(entry) {
      const id = uid2("run");
      const t = now2();
      await put(`${PREFIX.run}${stamp(t)}:${entry.sessionId ?? "none"}:${id}`, {
        id,
        sessionId: entry.sessionId ?? null,
        input: String(entry.input ?? "").slice(0, 2e3),
        output: String(entry.output ?? "").slice(0, 4e3),
        steps: entry.steps ?? 0,
        toolCalls: entry.toolCalls ?? 0,
        ok: Boolean(entry.ok),
        ms: entry.ms ?? null,
        error: entry.error ?? null,
        created_at: t
      });
      return id;
    },
    async recentRuns(limit = 20) {
      const rows = await list(PREFIX.run);
      return rows.sort((a, b) => (b.value.created_at ?? 0) - (a.value.created_at ?? 0)).slice(0, limit).map((r) => r.value);
    },
    async addMcpServer({ name, url: mcpUrl, headers: mcpHeaders = null }) {
      const id = uid2("mcp");
      await put(`${PREFIX.mcp}${id}`, { id, name, url: mcpUrl, headers: mcpHeaders, created_at: now2() });
      return id;
    },
    async listMcpServers() {
      const rows = await list(PREFIX.mcp);
      return rows.map((r) => r.value);
    },
    async counts() {
      const one = /* @__PURE__ */ __name(async (prefix) => (await list(prefix)).length, "one");
      const [sessions, messages, toolCalls, approvals, memories, runs] = await Promise.all([
        one(PREFIX.ses),
        one(PREFIX.msg),
        one(PREFIX.tool),
        one(PREFIX.apr),
        one(PREFIX.mem),
        one(PREFIX.run)
      ]);
      return { sessions, messages, tool_calls: toolCalls, approvals, memories, runs };
    },
    async wipe() {
      for (const prefix of Object.values(PREFIX)) {
        for (const row of await list(prefix)) await del(row.key);
      }
      return true;
    }
  };
}
__name(doStoreOps, "doStoreOps");
function doStore(ns, name = "engine-store") {
  const stub = ns.get(ns.idFromName(name));
  const rpc = /* @__PURE__ */ __name(async (op, args) => {
    const res = await stub.fetch("https://engine-store/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op, args })
    });
    const json2 = await res.json();
    if (!json2.ok) throw new Error(`${op}: ${json2.error}`);
    return json2.result;
  }, "rpc");
  const store = {
    driver: "durable-object",
    run: /* @__PURE__ */ __name(async () => {
      throw new Error("raw SQL is not available on the durable-object driver; use the store methods");
    }, "run")
  };
  for (const op of [
    "ensureSession",
    "getSession",
    "appendMessage",
    "listMessages",
    "logTool",
    "recentToolLog",
    "createApproval",
    "resolveApproval",
    "getApproval",
    "listApprovals",
    "remember",
    "recall",
    "logRun",
    "recentRuns",
    "addMcpServer",
    "listMcpServers",
    "counts",
    "setOfficeSnapshot",
    "getOfficeSnapshot",
    "enqueueCommand",
    "listCommands",
    "takeNextCommand",
    "getCommand",
    "setCommandResult",
    "enqueueQuestion",
    "takeNextQuestion",
    "listQuestions",
    "getQuestion",
    "answerQuestion",
    "setSharedMemory",
    "getSharedMemory",
    "listSharedMemory",
    "wipe"
  ]) {
    store[op] = (...args) => rpc(op, args);
  }
  return store;
}
__name(doStore, "doStore");
var EngineStore = class {
  static {
    __name(this, "EngineStore");
  }
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.ops = doStoreOps(state.storage);
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== "/rpc") return new Response("not found", { status: 404 });
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ ok: false, error: "bad json" }, { status: 400 });
    }
    const op = String(body?.op ?? "");
    const args = Array.isArray(body?.args) ? body.args : [];
    const fn = this.ops[op];
    if (typeof fn !== "function") return Response.json({ ok: false, error: `unknown op: ${op}` }, { status: 400 });
    try {
      const result = await fn.apply(this.ops, args);
      return Response.json({ ok: true, result: result ?? null });
    } catch (err) {
      return Response.json({ ok: false, error: String(err?.message ?? err) }, { status: 500 });
    }
  }
};

// worker.mjs
function jsonEnv(env, name, fallback = null) {
  const raw = env[name];
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}
__name(jsonEnv, "jsonEnv");
var worker_default = {
  async fetch(request, env) {
    try {
      const key = env.SUPABASE_SERVICE_KEY || env.SUPABASE_ANON_KEY;
      const store = env.STORE_DO ? doStore(env.STORE_DO) : env.SUPABASE_URL && key && env.OFFICE_STATE_TABLE ? officeStore({
        url: env.SUPABASE_URL,
        key,
        schema: env.SUPABASE_SCHEMA || "public",
        table: env.OFFICE_STATE_TABLE,
        keyCol: env.OFFICE_KEY_COL || null,
        payloadCol: env.OFFICE_PAYLOAD_COL || "payload",
        timeCol: env.OFFICE_TIME_COL === "none" ? null : env.OFFICE_TIME_COL || "updated_at",
        payloadIsJson: env.OFFICE_PAYLOAD_JSON !== "0",
        extraCols: jsonEnv(env, "OFFICE_EXTRA_COLS"),
        colMap: jsonEnv(env, "OFFICE_COL_MAP"),
        approvalTable: env.OFFICE_APPROVAL_TABLE || null,
        approvalKeyCol: env.OFFICE_APPROVAL_KEY_COL || null,
        approvalPayloadCol: env.OFFICE_APPROVAL_PAYLOAD_COL || "meta",
        approvalTimeCol: env.OFFICE_APPROVAL_TIME_COL === "none" ? null : env.OFFICE_APPROVAL_TIME_COL || null,
        approvalPayloadIsJson: env.OFFICE_APPROVAL_PAYLOAD_JSON !== "0",
        approvalExtraCols: jsonEnv(env, "OFFICE_APPROVAL_EXTRA_COLS"),
        approvalColMap: jsonEnv(env, "OFFICE_APPROVAL_COL_MAP")
      }) : env.SUPABASE_URL && key ? postgrestStore({ url: env.SUPABASE_URL, key, schema: env.SUPABASE_SCHEMA || "public" }) : env.DB ? d1Store(env.DB) : memoryStore();
      if (env.STORE_DO) {
        const mem = doStore(env.STORE_DO, "shared-memory");
        store.setSharedMemory = mem.setSharedMemory;
        store.getSharedMemory = mem.getSharedMemory;
        store.listSharedMemory = mem.listSharedMemory;
      }
      return await handleRequest(request, env, store, { bundleBytes: env.__BUNDLE_BYTES ?? null });
    } catch (err) {
      return new Response(
        JSON.stringify({ ok: false, error: String(err?.message ?? err), stack: String(err?.stack ?? "").split("\n").slice(0, 4) }),
        { status: 500, headers: { "content-type": "application/json; charset=utf-8" } }
      );
    }
  }
};
export {
  EngineStore,
  worker_default as default
};
//# sourceMappingURL=worker.js.map
