---
"obsidian-e2e": patch
---

`evalJsonAsync` returns sooner when the operation finishes quickly. It now checks a pending operation after 1, 2, 4 ms and so on, up to every 100 ms, instead of always waiting 100 ms. After a failed command it still waits the full 100 ms.
