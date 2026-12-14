## Hand Graft a whole task: `graft run`

**Run `graft tools` once** for every tool's API and guidance.

```sh
graft run "Find the cheapest flight from Delhi to Goa next Friday and give me the link"
graft run --file tasks.txt --parallel 5
graft run "Collect every open role at these 40 startups" --max-steps 60 --max-minutes 15
graft result <chatId>      # the answer again; graft trace <chatId> shows every step
graft chats --unreviewed   # chats whose traces nobody has reviewed yet (or used since)
graft chats --from user --since 2026-10-01 --until 2026-10-24   # the chats the user started
graft search "screen recording" --from user --json   # titles, messages, answers; never runs
graft review <chatId> @findings.md   # mark it reviewed, save what you found
```

Each task is a full chat in a background tab; the command blocks until tasks finish.
Use it for goals; single steps are faster with `graft tool`. `--max-steps/minutes/cost` cap a chat
(`graft_run` takes `budget`); at the limit it answers with what it has. `--from`: `user|cli|mcp|companion|agent|routine|unknown`. Over MCP: `graft_run` returns a run id for
`graft_run_status`/`graft_result`; `graft_search` searches chats.

**Keep talking to a chat.** `graft send <chatId> "<message>"` adds one (`--steer` mid-turn,
`--wait` follows). `graft watch <chatId>` streams `{question}` (id, kind, choices) and steps as
JSON lines; answer with `graft answer <chatId> "<answer>"`. MCP: `graft_send`, `graft_answer`,
`graft_wait` (pass `steps` back as `since`); `graft_run_status` lists chats waiting on a question.
