---
"obsidian-e2e": patch
---

An evaluation no longer fails because Obsidian logged another command while it ran. Obsidian logs every CLI command it receives (`Received CLI command ...`), and an `eval` that is still running returns those lines as part of its output. An async evaluation that overlapped with another command came back with that line in front of its value, or with only that line if the code returned `undefined`.

- Commands no longer log that line into the output of a running `eval`, so `exec("eval")`, `dev.evalRaw` and `obsidian-e2e run -- eval` return clean output. What the evaluated code and plugins log is still included.
- Commands also work when the CLI prints extra lines around its replies, for example the notice that the Obsidian installer is out of date.
- If no result arrives, the error says so and includes the start of the raw output. The code is never evaluated a second time.

`dev.eval` returns something different in three cases:

- When a plugin logs before the value, `dev.eval` returns only the value. Before, it returned the log and the value together as one string.
- Evaluating an empty string returns `""` instead of `"=>"`.
- When the code returns `undefined` and another command logs its line anyway, because it was sent without the in-app shim that hides it, `dev.eval` throws. Before, it returned the log line.

A log line that itself starts with `=> ` is still read as the result; use `dev.evalJson` when that can happen.
