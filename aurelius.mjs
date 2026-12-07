/**
 * Aurelius Lite - a minimal, provider-agnostic multi-agent orchestration core.
 *
 * One entry point (Nexus) routes a goal to domain managers. Each manager splits
 * its objective across its own specialists, and every step is written to an
 * append-only event log, so a step that fails is reported as failed instead of
 * being described as done.
 *
 * Zero runtime dependencies. Node 18+.
 */

export const VERSION = "0.1.0";

export class AureliusError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "AureliusError";
    this.code = code;
    this.details = details;
  }
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

/* ------------------------------------------------------------------ *
 * Team spec
 * ------------------------------------------------------------------ */

export function validateTeam(team) {
  if (!team || typeof team !== "object" || Array.isArray(team)) {
    throw new AureliusError("team_invalid", "Team spec must be an object");
  }
  const errors = [];
  if (typeof team.name !== "string" || team.name.trim() === "") {
    errors.push("name is required");
  }
  const nexus = team.nexus;
  if (!nexus || typeof nexus !== "object") {
    errors.push("nexus is required");
  }
  if (!Array.isArray(team.managers) || team.managers.length === 0) {
    errors.push("managers must be a non-empty array");
  }

  const seen = new Set();
  const claimId = (id, where) => {
    if (typeof id !== "string" || !SLUG.test(id)) {
      errors.push(`${where}.id must be a lowercase slug (a-z, 0-9, dash)`);
      return;
    }
    if (seen.has(id)) {
      errors.push(`${where}.id "${id}" is already used by another member`);
      return;
    }
    seen.add(id);
  };

  if (nexus && typeof nexus === "object") claimId(nexus.id, "nexus");

  for (const [mi, manager] of (team.managers ?? []).entries()) {
    const where = `managers[${mi}]`;
    if (!manager || typeof manager !== "object" || Array.isArray(manager)) {
      errors.push(`${where} must be an object`);
      continue;
    }
    claimId(manager.id, where);
    if (!Array.isArray(manager.agents) || manager.agents.length === 0) {
      errors.push(`${where}.agents must be a non-empty array`);
    }
    for (const [ai, agent] of (manager.agents ?? []).entries()) {
      const agentWhere = `${where}.agents[${ai}]`;
      if (!agent || typeof agent !== "object" || Array.isArray(agent)) {
        errors.push(`${agentWhere} must be an object`);
        continue;
      }
      claimId(agent.id, agentWhere);
      if (typeof agent.instructions !== "string" || agent.instructions.trim() === "") {
        errors.push(`${agentWhere}.instructions is required`);
      }
    }
  }

  if (errors.length > 0) {
    throw new AureliusError("team_invalid", "Team spec is invalid", { errors });
  }
  return team;
}

export function indexTeam(team) {
  validateTeam(team);
  const managers = team.managers.map((manager) => ({
    ...manager,
    agents: manager.agents.map((agent) => ({ ...agent, managerId: manager.id })),
  }));
  const managerById = new Map(managers.map((m) => [m.id, m]));
  const agentById = new Map(managers.flatMap((m) => m.agents.map((a) => [a.id, a])));
  return { team, nexus: team.nexus, managers, managerById, agentById };
}

/* ------------------------------------------------------------------ *
 * Event log
 * ------------------------------------------------------------------ */

export class EventLog {
  constructor(sink = () => {}) {
    this.sink = sink;
    this.seq = 0;
    this.events = [];
  }

  record(type, fields = {}) {
    const event = { seq: ++this.seq, at: new Date().toISOString(), type, ...fields };
    this.events.push(event);
    this.sink(event);
    return event;
  }
}

export function jsonLinesSink(write) {
  return (event) => write(JSON.stringify(event) + "\n");
}

/* ------------------------------------------------------------------ *
 * Memory
 *
 * Each agent reads and writes only its own namespace, which keeps agent
 * circles closed: two agents never share a file by accident.
 * ------------------------------------------------------------------ */

export function createMemory(initial = {}) {
  const data = clone(initial);
  return {
    read(namespace, key) {
      const bucket = data[namespace];
      return bucket ? bucket[key] : undefined;
    },
    write(namespace, key, value) {
      if (!data[namespace]) data[namespace] = {};
      data[namespace][key] = value;
      return value;
    },
    keys(namespace) {
      return Object.keys(data[namespace] ?? {});
    },
    snapshot() {
      return clone(data);
    },
  };
}

export function scopedMemory(memory, namespace) {
  return {
    namespace,
    get: (key) => memory.read(namespace, key),
    set: (key, value) => memory.write(namespace, key, value),
    keys: () => memory.keys(namespace),
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/* ------------------------------------------------------------------ *
 * Brains
 *
 * A brain is the decision layer. It has four jobs: route the goal, split an
 * objective into agent tasks, do one task as an agent, and write the run
 * summary. OfflineBrain is deterministic and needs no network. LlmBrain asks a
 * chat model for JSON and validates what comes back.
 * ------------------------------------------------------------------ */

export class OfflineBrain {
  async chooseManagers({ goal, managers }) {
    const text = String(goal).toLowerCase();
    const matched = managers.filter((manager) =>
      (manager.keywords ?? []).some((keyword) => text.includes(String(keyword).toLowerCase())),
    );
    const chosen = matched.length > 0 ? matched : managers.slice(0, 1);
    return chosen.map((manager) => ({
      managerId: manager.id,
      objective: `${manager.title ?? manager.id}: ${goal}`,
    }));
  }

  async splitObjective({ objective, manager }) {
    return manager.agents.map((agent, index) => ({
      agentId: agent.id,
      task: `${objective} (part ${index + 1} of ${manager.agents.length} for ${agent.title ?? agent.id})`,
    }));
  }

  async perform({ agent, task }) {
    return `[${agent.id}] ${agent.instructions} -> ${task}`;
  }

  async synthesize({ objective, results }) {
    const done = results.filter((result) => result.status === "done");
    const failed = results.filter((result) => result.status === "failed");
    const tail = failed.length > 0 ? `, ${failed.length} failed (${failed.map((r) => r.agentId).join(", ")})` : "";
    return `${objective}: ${done.length} task(s) done${tail}.`;
  }

  async composeAnswer({ goal, managers }) {
    const lines = managers.map((manager) => {
      const tasks = manager.tasks.map((task) => `${task.agentId}=${task.status}`).join(", ");
      return `- ${manager.id} [${manager.status}] ${tasks}`;
    });
    return `Goal: ${goal}\n${lines.join("\n")}`;
  }
}

export class LlmBrain {
  constructor({ chat, maxTokens = 900, temperature = 0 } = {}) {
    if (typeof chat !== "function") {
      throw new AureliusError("brain_invalid", "LlmBrain needs a chat function");
    }
    this.chat = chat;
    this.maxTokens = maxTokens;
    this.temperature = temperature;
  }

  async ask(system, user) {
    const text = await this.chat({
      system,
      messages: [{ role: "user", content: user }],
      maxTokens: this.maxTokens,
      temperature: this.temperature,
    });
    const parsed = parseJsonObject(text);
    if (parsed === undefined) {
      throw new AureliusError("brain_bad_output", "The model did not return parsable JSON", {
        preview: String(text).slice(0, 300),
      });
    }
    return parsed;
  }

  async chooseManagers({ goal, managers }) {
    const menu = managers.map((manager) => ({
      id: manager.id,
      title: manager.title ?? manager.id,
      scope: manager.instructions ?? "",
    }));
    const out = await this.ask(
      "You route work. Pick only the managers that must act on the goal, and give each one a concrete objective. Reply with JSON only.",
      `Goal: ${goal}\nManagers: ${JSON.stringify(menu)}\nReply as {"managers":[{"managerId":"id","objective":"..."}]}`,
    );
    const list = Array.isArray(out.managers) ? out.managers : [];
    const routed = list
      .filter((entry) => entry && managers.some((manager) => manager.id === entry.managerId))
      .map((entry) => ({
        managerId: entry.managerId,
        objective: String(entry.objective ?? goal),
      }));
    if (routed.length === 0) {
      throw new AureliusError("brain_no_route", "The model returned no usable manager", { raw: out });
    }
    return routed;
  }

  async splitObjective({ objective, manager }) {
    const roster = manager.agents.map((agent) => ({
      id: agent.id,
      title: agent.title ?? agent.id,
      instructions: agent.instructions,
    }));
    const out = await this.ask(
      "You are a manager splitting an objective across your specialists. Give every specialist at most one task. Reply with JSON only.",
      `Objective: ${objective}\nSpecialists: ${JSON.stringify(roster)}\nReply as {"tasks":[{"agentId":"id","task":"..."}]}`,
    );
    const list = Array.isArray(out.tasks) ? out.tasks : [];
    const tasks = list
      .filter((entry) => entry && manager.agents.some((agent) => agent.id === entry.agentId))
      .map((entry) => ({ agentId: entry.agentId, task: String(entry.task ?? "") }))
      .filter((entry) => entry.task.trim() !== "");
    if (tasks.length === 0) {
      throw new AureliusError("brain_no_tasks", "The model returned no usable task");
    }
    return tasks;
  }

  async perform({ agent, task, memory }) {
    const notes = memory.keys().slice(-5).map((key) => `${key}: ${String(memory.get(key)).slice(0, 200)}`);
    const text = await this.chat({
      system: `${agent.instructions}\nAnswer with the work itself. If you cannot do it, say what is missing.`,
      messages: [
        {
          role: "user",
          content: `Task: ${task}${notes.length > 0 ? `\nYour earlier notes:\n${notes.join("\n")}` : ""}`,
        },
      ],
      maxTokens: this.maxTokens,
      temperature: this.temperature,
    });
    return String(text ?? "");
  }

  async synthesize({ objective, results }) {
    const out = await this.ask(
      "You are a manager writing a short report to your orchestrator. Use only what the task results contain. Reply with JSON only.",
      `Objective: ${objective}\nResults: ${JSON.stringify(results.map((r) => ({ agentId: r.agentId, status: r.status, output: r.output ?? r.error })))}\nReply as {"report":"..."}`,
    );
    return String(out.report ?? "");
  }

  async composeAnswer({ goal, managers }) {
    const out = await this.ask(
      "You are Nexus. Summarise the run for the person who asked. State failures plainly. Reply with JSON only.",
      `Goal: ${goal}\nManagers: ${JSON.stringify(managers.map((m) => ({ id: m.id, status: m.status, report: m.report, tasks: m.tasks.map((t) => ({ agentId: t.agentId, status: t.status })) })))}\nReply as {"answer":"..."}`,
    );
    return String(out.answer ?? "");
  }
}

export function parseJsonObject(text) {
  if (typeof text !== "string") return undefined;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return undefined;
  try {
    const value = JSON.parse(body.slice(start, end + 1));
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------------ *
 * Providers
 *
 * A provider is a chat function: ({ system, messages, maxTokens }) -> string.
 * Keys are read from the environment by the caller and never stored in a file.
 * ------------------------------------------------------------------ */

export function openAiCompatibleChat({
  apiKey,
  model,
  baseUrl = "https://api.openai.com/v1",
  fetchImpl = globalThis.fetch,
  temperature = 0,
} = {}) {
  if (!apiKey) throw new AureliusError("config_missing_key", "An API key is required");
  if (!model) throw new AureliusError("config_missing_model", "A model name is required");
  return async ({ system, messages, maxTokens = 900 }) => {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature,
        max_tokens: maxTokens,
        messages: [{ role: "system", content: system }, ...messages],
      }),
    });
    if (!response.ok) {
      throw new AureliusError("provider_http", `Provider returned HTTP ${response.status}`, {
        status: response.status,
        body: String(await response.text()).slice(0, 500),
      });
    }
    const data = await response.json();
    const text = data?.choices?.[0]?.message?.content;
    if (typeof text !== "string") {
      throw new AureliusError("provider_bad_response", "Provider returned no text");
    }
    return text;
  };
}

export function anthropicChat({
  apiKey,
  model,
  baseUrl = "https://api.anthropic.com/v1",
  version = "2023-06-01",
  fetchImpl = globalThis.fetch,
  temperature = 0,
} = {}) {
  if (!apiKey) throw new AureliusError("config_missing_key", "An API key is required");
  if (!model) throw new AureliusError("config_missing_model", "A model name is required");
  return async ({ system, messages, maxTokens = 900 }) => {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": version,
      },
      body: JSON.stringify({ model, system, max_tokens: maxTokens, temperature, messages }),
    });
    if (!response.ok) {
      throw new AureliusError("provider_http", `Provider returned HTTP ${response.status}`, {
        status: response.status,
        body: String(await response.text()).slice(0, 500),
      });
    }
    const data = await response.json();
    const text = Array.isArray(data?.content)
      ? data.content.filter((part) => part?.type === "text").map((part) => part.text).join("")
      : "";
    if (text.trim() === "") {
      throw new AureliusError("provider_bad_response", "Provider returned no text");
    }
    return text;
  };
}

/* ------------------------------------------------------------------ *
 * Runtime
 * ------------------------------------------------------------------ */

export async function mapLimit(items, limit, run) {
  const results = new Array(items.length);
  let cursor = 0;
  const size = Math.max(1, Math.min(Number(limit) || 1, items.length));
  const workers = Array.from({ length: size }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await run(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function describeError(error) {
  if (error instanceof AureliusError) {
    return { code: error.code, message: error.message, details: error.details };
  }
  return { code: "unexpected", message: String(error?.message ?? error) };
}

export class Aurelius {
  constructor({ team, brain = new OfflineBrain(), memory = createMemory(), log, concurrency = 4 } = {}) {
    const indexed = indexTeam(team);
    this.team = indexed.team;
    this.managers = indexed.managers;
    this.managerById = indexed.managerById;
    this.brain = brain;
    this.memory = memory;
    this.log = log ?? new EventLog();
    this.concurrency = concurrency;
    this.runs = 0;
  }

  async run(goal) {
    if (typeof goal !== "string" || goal.trim() === "") {
      throw new AureliusError("goal_invalid", "A goal is required");
    }
    const runId = `run-${Date.now().toString(36)}-${(++this.runs).toString(36)}`;
    const startedAt = new Date().toISOString();
    this.log.record("run.started", { runId, goal });

    let routes;
    try {
      routes = await this.brain.chooseManagers({ goal, managers: this.managers, nexus: this.team.nexus });
    } catch (error) {
      const failure = describeError(error);
      this.log.record("run.failed", { runId, stage: "route", error: failure });
      return this.#result({ runId, goal, status: "failed", startedAt, managers: [], answer: `Run failed at routing: ${failure.message}`, error: failure });
    }

    this.log.record("nexus.routed", { runId, managers: routes.map((route) => route.managerId) });

    const managers = await mapLimit(routes, this.concurrency, (route) =>
      this.#runManager({ runId, goal, route }),
    );

    const anyDone = managers.some((manager) => manager.status === "done" || manager.status === "partial");
    const allDone = managers.length > 0 && managers.every((manager) => manager.status === "done");
    const status = allDone ? "done" : anyDone ? "partial" : "failed";

    let answer = "";
    try {
      answer = await this.brain.composeAnswer({ goal, managers });
    } catch (error) {
      const failure = describeError(error);
      this.log.record("answer.fallback", { runId, error: failure });
      answer = `Goal: ${goal}\n${managers.map((manager) => `- ${manager.id} [${manager.status}]`).join("\n")}`;
    }
    if (typeof answer !== "string" || answer.trim() === "") {
      answer = `Goal: ${goal}\n${managers.map((manager) => `- ${manager.id} [${manager.status}]`).join("\n")}`;
    }

    const finishedAt = new Date().toISOString();
    this.memory.write("runs", runId, { goal, status, at: finishedAt });
    this.log.record("run.finished", { runId, status });
    return this.#result({ runId, goal, status, startedAt, finishedAt, managers, answer });
  }

  async #runManager({ runId, goal, route }) {
    const manager = this.managerById.get(route.managerId);
    const objective = String(route.objective ?? goal);
    this.log.record("manager.started", { runId, managerId: manager.id, objective });

    let planned;
    try {
      planned = await this.brain.splitObjective({ objective, manager, goal });
    } catch (error) {
      const failure = describeError(error);
      this.log.record("manager.finished", { runId, managerId: manager.id, status: "failed", error: failure });
      return { id: manager.id, title: manager.title ?? manager.id, objective, status: "failed", tasks: [], report: null, error: failure };
    }

    const known = new Set(manager.agents.map((agent) => agent.id));
    const tasks = planned
      .filter((entry) => entry && known.has(entry.agentId))
      .map((entry) => ({ agentId: entry.agentId, task: String(entry.task ?? "") }))
      .filter((entry) => entry.task.trim() !== "");

    if (tasks.length === 0) {
      const failure = { code: "no_valid_tasks", message: "No planned task named a known specialist" };
      this.log.record("manager.finished", { runId, managerId: manager.id, status: "failed", error: failure });
      return { id: manager.id, title: manager.title ?? manager.id, objective, status: "failed", tasks: [], report: null, error: failure };
    }

    const results = await mapLimit(tasks, this.concurrency, (task) =>
      this.#runTask({ runId, manager, task }),
    );

    const done = results.filter((result) => result.status === "done").length;
    const status = done === results.length ? "done" : done > 0 ? "partial" : "failed";

    let report = null;
    if (status !== "failed") {
      try {
        report = await this.brain.synthesize({ objective, results, manager });
      } catch (error) {
        this.log.record("report.failed", { runId, managerId: manager.id, error: describeError(error) });
        report = null;
      }
    }

    this.log.record("manager.finished", { runId, managerId: manager.id, status });
    return { id: manager.id, title: manager.title ?? manager.id, objective, status, tasks: results, report, error: null };
  }

  async #runTask({ runId, manager, task }) {
    const agent = manager.agents.find((entry) => entry.id === task.agentId);
    const memory = scopedMemory(this.memory, `agent:${agent.id}`);
    this.log.record("task.started", { runId, managerId: manager.id, agentId: agent.id });
    try {
      const output = await this.brain.perform({ agent, task: task.task, memory, manager, runId });
      if (typeof output !== "string" || output.trim() === "") {
        throw new AureliusError("empty_output", "The agent returned no output");
      }
      this.log.record("task.finished", { runId, managerId: manager.id, agentId: agent.id, status: "done" });
      return { agentId: agent.id, title: agent.title ?? agent.id, task: task.task, status: "done", output, error: null };
    } catch (error) {
      const failure = describeError(error);
      this.log.record("task.finished", { runId, managerId: manager.id, agentId: agent.id, status: "failed", error: failure });
      return { agentId: agent.id, title: agent.title ?? agent.id, task: task.task, status: "failed", output: null, error: failure };
    }
  }

  #result({ runId, goal, status, startedAt, finishedAt = new Date().toISOString(), managers, answer, error = null }) {
    return {
      runId,
      goal,
      status,
      startedAt,
      finishedAt,
      managers,
      answer,
      error,
      eventCount: this.log.events.length,
    };
  }
}

/* ------------------------------------------------------------------ *
 * Command line
 *
 *   node aurelius.mjs validate [--team teams.json]
 *   node aurelius.mjs inspect  [--team teams.json]
 *   node aurelius.mjs run "<goal>" [--team teams.json] [--provider offline|openai|anthropic]
 *                                  [--model name] [--json] [--log path]
 * ------------------------------------------------------------------ */

export function parseArgs(argv) {
  const options = {};
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        options[key] = true;
      } else {
        options[key] = next;
        index += 1;
      }
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0] ?? "help", args: positionals.slice(1), options };
}

export async function loadTeam(path) {
  const { readFile } = await import("node:fs/promises");
  const raw = await readFile(path, "utf8");
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new AureliusError("team_unreadable", `Could not parse ${path} as JSON`, { cause: String(error.message) });
  }
}

export function buildBrain({ provider = "offline", model, apiKey, baseUrl } = {}) {
  if (provider === "offline") return new OfflineBrain();
  if (provider === "openai") {
    const chat = openAiCompatibleChat({
      apiKey: apiKey ?? process.env.AURELIUS_API_KEY ?? process.env.OPENAI_API_KEY,
      model: model ?? process.env.AURELIUS_MODEL,
      baseUrl: baseUrl ?? process.env.AURELIUS_BASE_URL ?? "https://api.openai.com/v1",
    });
    return new LlmBrain({ chat });
  }
  if (provider === "anthropic") {
    const chat = anthropicChat({
      apiKey: apiKey ?? process.env.AURELIUS_API_KEY ?? process.env.ANTHROPIC_API_KEY,
      model: model ?? process.env.AURELIUS_MODEL,
      baseUrl: baseUrl ?? process.env.AURELIUS_BASE_URL ?? "https://api.anthropic.com/v1",
    });
    return new LlmBrain({ chat });
  }
  throw new AureliusError("provider_unknown", `Unknown provider "${provider}"`);
}

export async function main(argv = process.argv.slice(2), io = process.stdout) {
  const { command, args, options } = parseArgs(argv);
  const teamPath = options.team ?? "teams.json";

  if (command === "help" || options.help) {
    io.write(
      [
        "Aurelius Lite " + VERSION,
        "",
        "  node aurelius.mjs validate [--team teams.json]",
        "  node aurelius.mjs inspect  [--team teams.json]",
        '  node aurelius.mjs run "<goal>" [--team teams.json] [--provider offline|openai|anthropic]',
        "                                 [--model name] [--json] [--log path]",
        "",
        "Providers read their key from the environment:",
        "  AURELIUS_API_KEY (or OPENAI_API_KEY / ANTHROPIC_API_KEY), AURELIUS_MODEL, AURELIUS_BASE_URL",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (command === "validate") {
    const team = await loadTeam(teamPath);
    validateTeam(team);
    const indexed = indexTeam(team);
    io.write(`Team "${team.name}" is valid: 1 nexus, ${indexed.managers.length} manager(s), ${indexed.agentById.size} specialist(s).\n`);
    return 0;
  }

  if (command === "inspect") {
    const team = await loadTeam(teamPath);
    const indexed = indexTeam(team);
    io.write(`Team: ${team.name}\n`);
    io.write(`Nexus: ${indexed.nexus.id}\n`);
    for (const manager of indexed.managers) {
      io.write(`  ${manager.id} (${manager.agents.length}): ${manager.agents.map((agent) => agent.id).join(", ")}\n`);
    }
    return 0;
  }

  if (command === "run") {
    const goal = args.join(" ").trim();
    if (goal === "") throw new AureliusError("goal_invalid", 'A goal is required: run "<goal>"');
    const team = await loadTeam(teamPath);
    const brain = buildBrain({ provider: options.provider ?? "offline", model: options.model, baseUrl: options.baseUrl });

    let sink = () => {};
    let close = () => {};
    if (typeof options.log === "string") {
      const { appendFile, mkdir } = await import("node:fs/promises");
      const { dirname } = await import("node:path");
      await mkdir(dirname(options.log), { recursive: true });
      sink = jsonLinesSink((line) => {
        appendFile(options.log, line).catch(() => {});
      });
      close = () => {};
    }

    const log = new EventLog(sink);
    const aurelius = new Aurelius({ team, brain, log });
    const result = await aurelius.run(goal);
    close();

    if (options.json) {
      io.write(JSON.stringify(result, null, 2) + "\n");
    } else {
      io.write(`Run ${result.runId}: ${result.status}\n`);
      for (const manager of result.managers) {
        io.write(`  ${manager.id} [${manager.status}]\n`);
        for (const task of manager.tasks) {
          io.write(`    ${task.agentId}: ${task.status}${task.error ? ` (${task.error.code}: ${task.error.message})` : ""}\n`);
        }
      }
      io.write("\n" + result.answer + "\n");
    }
    return result.status === "failed" ? 1 : 0;
  }

  throw new AureliusError("command_unknown", `Unknown command "${command}". Try: help`);
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      const message = error instanceof AureliusError ? `${error.code}: ${error.message}` : String(error?.stack ?? error);
      process.stderr.write(message + "\n");
      if (error instanceof AureliusError && error.details?.errors) {
        for (const line of error.details.errors) process.stderr.write(`  - ${line}\n`);
      }
      process.exitCode = 2;
    },
  );
    }
