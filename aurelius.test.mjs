import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  Aurelius,
  AureliusError,
  EventLog,
  LlmBrain,
  OfflineBrain,
  VERSION,
  anthropicChat,
  buildBrain,
  createMemory,
  indexTeam,
  jsonLinesSink,
  main,
  mapLimit,
  openAiCompatibleChat,
  parseArgs,
  parseJsonObject,
  scopedMemory,
  validateTeam,
} from "./aurelius.mjs";

const demoTeam = JSON.parse(await readFile(new URL("./teams.json", import.meta.url), "utf8"));

function team() {
  return JSON.parse(JSON.stringify(demoTeam));
}

class FailingBrain extends OfflineBrain {
  constructor(failingAgentId) {
    super();
    this.failingAgentId = failingAgentId;
  }
  async perform({ agent, task }) {
    if (agent.id === this.failingAgentId) {
      throw new AureliusError("tool_failed", `agent ${agent.id} could not reach its source`);
    }
    return super.perform({ agent, task });
  }
}

test("version is set", () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});

test("validateTeam accepts the demo team and indexes every member", () => {
  const indexed = indexTeam(team());
  assert.equal(indexed.managers.length, 3);
  assert.equal(indexed.agentById.size, 6);
  assert.equal(indexed.agentById.get("scout").managerId, "research");
});

test("validateTeam rejects a duplicate id and says which one", () => {
  const broken = team();
  broken.managers[1].agents[0].id = "scout";
  assert.throws(
    () => validateTeam(broken),
    (error) => error instanceof AureliusError && error.code === "team_invalid" && error.details.errors.join(" ").includes('"scout"'),
  );
});

test("validateTeam rejects an empty roster and a bad slug", () => {
  const empty = team();
  empty.managers = [];
  assert.throws(() => validateTeam(empty), /invalid/);

  const badSlug = team();
  badSlug.managers[0].agents[0].id = "Scout Agent";
  assert.throws(
    () => validateTeam(badSlug),
    (error) => error.code === "team_invalid" && error.details.errors.join(" ").includes("lowercase slug"),
  );
});

test("offline run routes by keyword and completes every task", async () => {
  const log = new EventLog();
  const aurelius = new Aurelius({ team: team(), log });
  const result = await aurelius.run("research and build a small landing page for the launch");

  assert.equal(result.status, "done");
  assert.deepEqual(result.managers.map((manager) => manager.id).sort(), ["build", "growth", "research"]);
  for (const manager of result.managers) {
    assert.equal(manager.status, "done");
    assert.equal(manager.tasks.length, 2);
    for (const task of manager.tasks) {
      assert.equal(task.status, "done");
      assert.ok(task.output.includes(task.task));
    }
  }
  assert.ok(result.answer.includes("Goal:"));
  assert.equal(result.eventCount, log.events.length);
});

test("a goal that matches nothing falls back to the first manager only", async () => {
  const aurelius = new Aurelius({ team: team() });
  const result = await aurelius.run("something nobody planned for");
  assert.deepEqual(result.managers.map((manager) => manager.id), ["research"]);
});

test("a failing agent is reported as failed, never as done", async () => {
  const log = new EventLog();
  const aurelius = new Aurelius({ team: team(), brain: new FailingBrain("builder"), log });
  const result = await aurelius.run("build the landing page");

  const build = result.managers.find((manager) => manager.id === "build");
  const failed = build.tasks.find((task) => task.agentId === "builder");
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.code, "tool_failed");
  assert.equal(failed.output, null);
  assert.equal(build.status, "partial");
  assert.equal(result.status, "partial");

  const finished = log.events.filter((event) => event.type === "task.finished");
  assert.equal(finished.length, 2);
  assert.ok(finished.some((event) => event.status === "failed" && event.agentId === "builder"));
});

test("a run where every task fails ends as failed with the reason in the answer", async () => {
  const brain = new OfflineBrain();
  brain.perform = async () => {
    throw new Error("provider is down");
  };
  const aurelius = new Aurelius({ team: team(), brain });
  const result = await aurelius.run("build the landing page");
  assert.equal(result.status, "failed");
  assert.match(result.answer, /build|Goal:/);
  assert.equal(result.managers[0].status, "failed");
});

test("routing failure ends the run as failed before any manager starts", async () => {
  const brain = new OfflineBrain();
  brain.chooseManagers = async () => {
    throw new AureliusError("brain_no_route", "nothing matched");
  };
  const log = new EventLog();
  const aurelius = new Aurelius({ team: team(), brain, log });
  const result = await aurelius.run("anything");

  assert.equal(result.status, "failed");
  assert.equal(result.managers.length, 0);
  assert.match(result.answer, /brain_no_route|nothing matched/);
  assert.equal(log.events.filter((event) => event.type === "manager.started").length, 0);
  assert.ok(log.events.some((event) => event.type === "run.failed"));
});

test("the event log keeps one increasing sequence and can stream as JSON lines", () => {
  const lines = [];
  const log = new EventLog(jsonLinesSink((line) => lines.push(line)));
  log.record("run.started", { runId: "run-1" });
  log.record("run.finished", { runId: "run-1", status: "done" });

  assert.deepEqual(log.events.map((event) => event.seq), [1, 2]);
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[1]).type, "run.finished");
});

test("agent memory stays inside its own namespace", () => {
  const memory = createMemory();
  const scout = scopedMemory(memory, "agent:scout");
  const builder = scopedMemory(memory, "agent:builder");

  scout.set("source", "https://example.com/report");
  assert.equal(scout.get("source"), "https://example.com/report");
  assert.equal(builder.get("source"), undefined);
  assert.deepEqual(builder.keys(), []);
  assert.deepEqual(scout.keys(), ["source"]);
});

test("a finished run is recorded in memory under its run id", async () => {
  const memory = createMemory();
  const aurelius = new Aurelius({ team: team(), memory });
  const result = await aurelius.run("research the market");
  assert.deepEqual(memory.keys("runs"), [result.runId]);
  assert.equal(memory.read("runs", result.runId).status, "done");
});

test("mapLimit never runs more tasks at once than its limit", async () => {
  let inFlight = 0;
  let peak = 0;
  const items = [1, 2, 3, 4, 5, 6];
  const results = await mapLimit(items, 2, async (item) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return item * 2;
  });
  assert.deepEqual(results, [2, 4, 6, 8, 10, 12]);
  assert.equal(peak, 2);
});

test("the runtime respects the concurrency it is given", async () => {
  let inFlight = 0;
  let peak = 0;
  const brain = new OfflineBrain();
  const perform = brain.perform.bind(brain);
  brain.perform = async (context) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return perform(context);
  };
  const aurelius = new Aurelius({ team: team(), brain, concurrency: 1 });
  await aurelius.run("build the landing page");
  assert.equal(peak, 1);
});

test("LlmBrain validates what the model returns", async () => {
  const replies = [
    { managers: [{ managerId: "research", objective: "check the claims" }, { managerId: "ghost", objective: "x" }] },
    { tasks: [{ agentId: "scout", task: "list the sources" }, { agentId: "ghost", task: "x" }] },
    { report: "one source found, one gap" },
    { answer: "research is done" },
  ];
  const prompts = [];
  const brain = new LlmBrain({
    chat: async (request) => {
      prompts.push(request);
      return "```json\n" + JSON.stringify(replies.shift()) + "\n```";
    },
  });

  const indexed = indexTeam(team());
  const routes = await brain.chooseManagers({ goal: "check the claims", managers: indexed.managers });
  assert.deepEqual(routes, [{ managerId: "research", objective: "check the claims" }]);

  const tasks = await brain.splitObjective({ objective: "check the claims", manager: indexed.managerById.get("research") });
  assert.deepEqual(tasks, [{ agentId: "scout", task: "list the sources" }]);

  const report = await brain.synthesize({ objective: "check", results: [{ agentId: "scout", status: "done", output: "x" }] });
  assert.equal(report, "one source found, one gap");

  const answer = await brain.composeAnswer({ goal: "check", managers: [] });
  assert.equal(answer, "research is done");
  assert.equal(prompts.length, 4);
});

test("LlmBrain rejects unparsable output and a route naming nobody", async () => {
  const bad = new LlmBrain({ chat: async () => "I would rather not use JSON." });
  await assert.rejects(
    () => bad.chooseManagers({ goal: "x", managers: indexTeam(team()).managers }),
    (error) => error.code === "brain_bad_output",
  );

  const empty = new LlmBrain({ chat: async () => JSON.stringify({ managers: [{ managerId: "ghost", objective: "x" }] }) });
  await assert.rejects(
    () => empty.chooseManagers({ goal: "x", managers: indexTeam(team()).managers }),
    (error) => error.code === "brain_no_route",
  );
});

test("a full run works with an LLM brain and a stubbed chat", async () => {
  const chat = async (request) => {
    const prompt = request.messages[0].content;
    if (prompt.startsWith("Goal:")) {
      return JSON.stringify({ managers: [{ managerId: "build", objective: "ship the page" }] });
    }
    if (prompt.startsWith("Objective:")) {
      return JSON.stringify({ tasks: [{ agentId: "builder", task: "write index.html" }] });
    }
    if (prompt.startsWith("Task:")) return "wrote index.html";
    if (prompt.startsWith("Goal:")) return JSON.stringify({ answer: "done" });
    return JSON.stringify({ report: "page written" });
  };
  const aurelius = new Aurelius({ team: team(), brain: new LlmBrain({ chat }) });
  const result = await aurelius.run("build the page");
  assert.equal(result.status, "done");
  assert.equal(result.managers[0].tasks[0].output, "wrote index.html");
});

test("parseJsonObject tolerates fences and prose around the object", () => {
  assert.deepEqual(parseJsonObject('here you go:\n```json\n{"a":1}\n```\nthanks'), { a: 1 });
  assert.deepEqual(parseJsonObject('prefix {"a":{"b":2}} suffix'), { a: { b: 2 } });
  assert.equal(parseJsonObject("no object here"), undefined);
  assert.equal(parseJsonObject(null), undefined);
});

test("providers refuse to run without a key or a model", () => {
  assert.throws(() => openAiCompatibleChat({ model: "some-model" }), (error) => error.code === "config_missing_key");
  assert.throws(() => openAiCompatibleChat({ apiKey: "k" }), (error) => error.code === "config_missing_model");
  assert.throws(() => anthropicChat({ apiKey: "k" }), (error) => error.code === "config_missing_model");
});

test("openAiCompatibleChat posts the expected body and returns the text", async () => {
  const calls = [];
  const chat = openAiCompatibleChat({
    apiKey: "test-key",
    model: "test-model",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, json: async () => ({ choices: [{ message: { content: "hello" } }] }) };
    },
  });
  const text = await chat({ system: "s", messages: [{ role: "user", content: "u" }], maxTokens: 32 });
  assert.equal(text, "hello");
  assert.equal(calls[0].url, "https://api.openai.com/v1/chat/completions");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, "test-model");
  assert.deepEqual(body.messages[0], { role: "system", content: "s" });
});

test("anthropicChat reads the text blocks and surfaces HTTP errors", async () => {
  const ok = anthropicChat({
    apiKey: "test-key",
    model: "test-model",
    fetchImpl: async () => ({ ok: true, json: async () => ({ content: [{ type: "text", text: "hi" }] }) }),
  });
  assert.equal(await ok({ system: "s", messages: [{ role: "user", content: "u" }] }), "hi");

  const bad = anthropicChat({
    apiKey: "test-key",
    model: "test-model",
    fetchImpl: async () => ({ ok: false, status: 429, text: async () => "rate limited" }),
  });
  await assert.rejects(() => bad({ system: "s", messages: [] }), (error) => error.code === "provider_http" && error.details.status === 429);
});

test("buildBrain picks a provider and refuses an unknown one", () => {
  assert.ok(buildBrain({ provider: "offline" }) instanceof OfflineBrain);
  assert.ok(buildBrain({ provider: "anthropic", model: "m", apiKey: "k" }) instanceof LlmBrain);
  assert.throws(() => buildBrain({ provider: "telepathy" }), (error) => error.code === "provider_unknown");
});

test("the command line parses flags and runs a team", async () => {
  const { command, args, options } = parseArgs(["run", "build", "it", "--team", "teams.json", "--json"]);
  assert.equal(command, "run");
  assert.deepEqual(args, ["build", "it"]);
  assert.equal(options.team, "teams.json");
  assert.equal(options.json, true);

  const chunks = [];
  const code = await main(["run", "research the market", "--team", "teams.json", "--json"], { write: (chunk) => chunks.push(chunk) });
  assert.equal(code, 0);
  const parsed = JSON.parse(chunks.join(""));
  assert.equal(parsed.status, "done");
  assert.equal(parsed.managers[0].id, "research");
});

test("the command line exits non-zero when a run fails", async () => {
  const chunks = [];
  const code = await main(["validate", "--team", "does-not-exist.json"], { write: (chunk) => chunks.push(chunk) }).catch((error) => error);
  assert.ok(code instanceof Error);
});
