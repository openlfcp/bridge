// A fake `C` for the ControlClient suites: it applies the intents the client writes, as the
// profile would (control-client.test.ts, mixed-versions.test.ts).

import type { PrincipalId } from "@openlfcp/core";
import type {
  ServiceControlIntent,
  ServiceControlValidation,
} from "@openlfcp/shared-objects/service-control";
import type { ControlPort } from "../../src/index.js";

export const root = new Uint8Array(32).fill(7) as unknown as PrincipalId;

export type Rec = Record<string, Record<string, unknown>>;
export interface FakeState {
  requests: Rec;
  answers: Rec;
  cancels: Rec;
  events: Rec;
  questions: Rec;
  bindings: Rec;
  approvals: Rec;
  pairing: Rec;
  service?: Record<string, unknown>;
  status?: Record<string, unknown>;
}
const merge = (a: object | undefined, b: object) =>
  Object.fromEntries(Object.entries({ ...a, ...b }).filter(([, v]) => v !== null));
/** A `C` that applies the intents the client writes, as the profile would. */
export function fakeC() {
  const s: FakeState = {
    requests: {},
    answers: {},
    cancels: {},
    events: {},
    questions: {},
    bindings: {},
    approvals: {},
    pairing: {},
  };
  const commits: ServiceControlIntent[][] = [];
  const port: ControlPort = {
    state: () => s as unknown as ServiceControlValidation,
    authorOf: (c, k) => (s[c][k] === undefined ? undefined : root),
    commit: async (intents) => {
      commits.push([...intents]);
      for (const i of intents)
        if (i.intent === "service.put") s.service = merge(s.service, i.fields);
        else if (i.intent === "status.put") s.status = merge(s.status, i.fields);
        else if (i.intent === "binding.put")
          s.bindings[i.binding] = merge(s.bindings[i.binding], i.fields);
        else if (i.intent === "event.put") {
          const { intent: _, id, ...e } = i;
          s.events[id] = e;
        } else if (i.intent === "question.resolve")
          (s.questions[i.qid] as Record<string, unknown>).resolved = i.resolved;
        else if (i.intent === "delete")
          delete (s as unknown as Record<string, Rec>)[i.container]?.[i.key];
      return { kind: "acknowledged" };
    },
  };
  return { s, port, commits };
}
