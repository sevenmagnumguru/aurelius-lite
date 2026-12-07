# Aurelius Lite

A minimal multi-agent orchestration core. One orchestrator, domain managers, and
specialists under them. No dependencies, no build step, Node 18+.

This is the small, public first version of a larger private system. It keeps the
part that is worth sharing: the shape of the orchestration and the rule that a
step which fails is reported as failed, never as done.

```
                +-----------+
   goal  --->   |   Nexus   |   routes the goal to the managers that can move it
                +-----+-----+
                      |
      +---------------+---------------+
      |               |               |
 +---------+     +---------+     +---------+
 | research|     |  build  |     | growth  |
 +----+----+     +----+----+     +----+----+
      |               |               |
  scout           builder          planner
  verifier        reviewer         analyst
```

## Run it

```
node aurelius.mjs validate                     # check the team spec
node aurelius.mjs inspect                      # print the roster
node aurelius.mjs run "research and build a small landing page for the launch"
npm test                                       # 24 checks, no network needed
```

The default run uses the offline brain, which is deterministic and needs no API
key. It exercises the whole path: routing, splitting, running agents in
parallel, reporting.

## Use a real model

The brain asks a chat model for JSON and validates what comes back. Two
providers ship with it, both read their key from the environment, never from a
file:

```
export AURELIUS_API_KEY=...        # or OPENAI_API_KEY / ANTHROPIC_API_KEY
export AURELIUS_MODEL=...          # the model name you want to run
node aurelius.mjs run "build the page" --provider anthropic
node aurelius.mjs run "build the page" --provider openai --base-url https://your-endpoint/v1
```

`openai` means any OpenAI-compatible chat completions endpoint, including local
servers, so the same core runs against a hosted model or one on your own machine.
`anthropic` speaks the Messages API. The model name is never guessed: you pass
it, or it is not set.

## Team spec

A team is one JSON file: `nexus`, then managers, then the specialists under each
manager. Ids are lowercase slugs and must be unique across the whole team, so no
two agents can be confused for one another.

```json
{
  "name": "Demo Studio",
  "nexus": { "id": "nexus", "instructions": "Route every goal to the managers that can move it." },
  "managers": [
    {
      "id": "research",
      "title": "Research",
      "keywords": ["research", "compare", "audit"],
      "agents": [
        { "id": "scout", "instructions": "Gather sources and record where each claim came from." },
        { "id": "verifier", "instructions": "Check every claim against its source." }
      ]
    }
  ]
}
```

`validateTeam` rejects a spec with a duplicate id, a missing roster, a bad slug,
or an agent with no instructions, and returns every problem at once instead of
the first one.

## What it guarantees

- **Failures stay visible.** A task that throws is recorded as `failed` with its
  error code and message. A manager with some failed tasks is `partial`. A run
  with nothing done is `failed` and its answer says why. Nothing is described as
  done because it was attempted.
- **Every step is in the event log.** `run.started`, `nexus.routed`,
  `manager.started`, `task.started`, `task.finished`, `manager.finished`,
  `run.finished`, in one increasing sequence. Pass `--log runs/run.jsonl` to
  stream it to disk.
- **Agent circles stay closed.** Each agent gets a scoped view of memory keyed to
  its own id. Two agents never share a namespace by accident.
- **Bounded parallelism.** `concurrency` caps how many agents run at once, both
  across managers and inside a manager.
- **Validated model output.** The LLM brain refuses an unparsable reply, a route
  naming an unknown manager, and a task naming an unknown specialist, with a
  typed error rather than a silent fallback.

## Layout

| File | What it holds |
| --- | --- |
| `aurelius.mjs` | Core: team validation, event log, memory, brains, providers, runtime, CLI |
| `teams.json` | The demo team |
| `aurelius.test.mjs` | 24 checks: validation, routing, failure paths, concurrency, providers, CLI |

## Not in this version

- No persistence of runs beyond a JSON memory store (no database).
- No tool calling. Agents get instructions, a task, and their own notes.
- No retries, budgets, or rate limiting.
- No UI. The event log is the interface.

These belong to the larger system and are deliberately left out of a core this
small.

## Background

Extracted from a private system built around a single orchestrator that
delegates to a fixed team of specialist agents. It was developed with Claude as
the pair-programming model, which is why the Anthropic Messages API is a
first-class provider here.

## License

MIT. See `LICENSE`.
