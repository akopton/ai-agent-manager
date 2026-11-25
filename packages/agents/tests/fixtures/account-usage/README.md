# C5.2c account-usage fixtures

Recorded on November 25, 2026 with the operator's existing local logins. These are native
quota fields selected from successful responses, not complete CLI transcripts. Account IDs,
identities, auth material, session IDs, session totals, assistant text and unrelated fields were
removed before writing these files. No provider account or session files were read by the harness.

Codex CLI 0.166.0 invocation (argument array, empty temporary cwd):

```text
codex app-server --stdio
```

Stdio JSON requests, in order (wait for id 1 before the next two messages):

```json
{"id":1,"method":"initialize","params":{"clientInfo":{"name":"aam-usage-shape","version":"1.0.0"}}}
{"method":"initialized","params":{}}
{"id":2,"method":"account/rateLimits/read","params":{}}
```

Only the `rateLimits` quota fields in response id 2 were retained. No thread or turn methods,
login methods, credit consumption, billing or repository operations were requested.

Claude Code 2.1.317 invocation (argument array, empty temporary cwd):

```text
claude --print --restricted --strict-mcp-config --permission-prompts none --tools '' --no-session-persistence --safe-mode --output-format stream-json --verbose
```

Stdin was exactly `/usage\n`. Only `assistant.usage_report.rate_limits` fields were retained.
The final result reported `local_command: "usage"`, `duration_api_ms: 0` and `total_cost_usd: 0`.
The launch retained the conversation profile except `--disable-slash-commands`: that option
prevents the built-in `/usage` report. The ordinary conversation profile was not changed.
The launch disables tools and external MCP configuration. This is CLI configuration, not OS isolation.

The older C5.2b report did not retain its complete invocation or raw fixtures. These fixtures
are independent C5.2c reproductions. The adapter fails closed for other Claude versions until
this local command and response contract are independently verified there. Codex's protocol
matches the [official App Server documentation](https://learn.chatgpt.com/docs/app-server).
