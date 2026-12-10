# Night Watch

Byte City Bank's real-time rule engine for the Byte City AI Hackathon (Mission 01).

- `GET /health` returns `{"status":"ok"}`.
- `POST /decide` takes one event and returns one decision.

The problem statement, the rule language and the practice night are in [`docs/`](docs).

## How it works

**One Durable Object per night.** The Worker (`src/index.ts`) routes every event to the Durable Object named
after its `session_id` (`src/night.ts`). A Durable Object runs single-threaded, so the events of one night can
never race each other, and two nights share nothing.

**Order.** An event whose turn has not come waits inside the object. When a seq is missing, the slot is given
up `gap_timeout_ms` after the earliest waiting event arrived; a late copy then gets `409 STALE_SEQ`. A repeated
seq gets the stored answer, or `409 PAYLOAD_MISMATCH` if the payload differs.

**Money.** `moneyOut` in `src/night.ts` is the seven-step pipeline of the statement: frozen account, funds,
rules, hold capacity per Dhaka hour, freeze, apply, store. Holds reserve money until an analyst verdict
releases or captures them.

**Rules.** Each rule arrives as spoken English. `src/compile.ts` sends each enabled rule to an OpenAI model
through the Vercel AI SDK, with the desk's wording conventions and the whole keyword table in the prompt, and
gets back the exact rule as JSON. Code then checks the shape of that JSON before trusting it. Requests are
hedged (a second one starts if the first is slow) because the grader allows 8 seconds per request. The model
only translates; it never decides anything about an event.

**Facts and features.** `src/features.ts` is the keyword table as data: every feature is one line saying what
is counted, over which key and window, and whether the current event counts. Anything the table does not
define reads as missing. `src/engine.ts` evaluates conditions with the strict operator semantics of the rule
language.

**State.** The night is kept in memory and written to the object's own storage after every event, so it
survives an eviction.

## Run it

```sh
pnpm install
printf 'OPENAI_API_KEY=sk-...\n' > .dev.vars
pnpm dev                                   # http://127.0.0.1:8787
node test/night0.mjs                       # replays docs/Night_Watch_Night_0.json and diffs every graded field
node test/gen-stress.mjs && node test/night0.mjs stress.json   # ledger, ordering, errors and bursts
pnpm run deploy                            # wrangler deploy
```

`BASE_URL=https://... node test/night0.mjs` replays against a deployed service.

## One assumption

The documents do not say how several matched rules combine. This engine takes the strictest decision
(DECLINE over HOLD over APPROVE) and lists the reasons of all matched rules in evaluation order, without
repeats (`combine` in `src/engine.ts`).
