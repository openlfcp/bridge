// A fake host for the L5 AX test (scripts/app/ax-test.sh), speaking docs/reference/app-ipc-v1.md:
// two sections (one partly synced, one with an import question), every command logged to
// commands.jsonl next to this file and answered ok; an answer resolves its question; a disconnect
// (`depart` op disconnect) goes through removing → lifecycle → done.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = new URL("commands.jsonl", import.meta.url);
const emit = (o) => process.stdout.write(`${JSON.stringify({ v: 1, ...o })}\n`);
const question = {
  type: "question",
  questionId: "q1",
  bindingId: "home",
  kind: "import",
  counts: { new: 2 },
  items: ["Milk", "Eggs"],
  options: ["accept", "suppress"],
};

emit({ type: "hello", version: "0.0.0-fake", pid: process.pid });
emit({
  type: "status",
  state: "running",
  sections: [
    { bindingId: "work", title: "LFCP · Work", state: "partly_synced" },
    { bindingId: "home", title: "LFCP · Home", state: "active" },
  ],
});
emit(question);

for await (const line of createInterface({ input: process.stdin })) {
  let c;
  try {
    c = JSON.parse(line);
  } catch {
    continue;
  }
  appendFileSync(log, `${JSON.stringify(c)}\n`);
  emit({ type: "reply", id: c.id, ok: true });
  if (c.cmd === "answer" && c.questionId === "q1") emit({ ...question, resolved: true });
  if (c.cmd === "depart" && c.op === "disconnect") {
    for (const [i, state] of ["removing", "lifecycle", "done"].entries()) {
      setTimeout(() => emit({ type: "departure", op: "disconnect", state }), 300 * (i + 1));
    }
  }
  if (c.cmd === "shutdown") process.exit(0);
}
