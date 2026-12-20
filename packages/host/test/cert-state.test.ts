// The `service.cert.state` the instance publishes (A§9.4, E23): the plugin blocks Turn on unless it
// is "certified", so the certification test mode publishes it for an OS the manifest does not list,
// and a normal install keeps the gate's own state (preview, Turn on unavailable). L0.
import { describe, expect, it } from "vitest";
import { publishedCertState } from "../src/run/machine.js";

describe("publishedCertState", () => {
  it("certification test mode: an unlisted macOS is published as certified", () => {
    for (const state of ["uncertified", "unavailable", "certified", "something-new"])
      expect(publishedCertState(true, state)).toBe("certified");
  });

  it("certification test mode: a code identity mismatch stays mismatch", () => {
    for (const state of ["mismatch", "withdrawn"])
      expect(publishedCertState(true, state)).toBe(state);
  });

  it("normal mode: the gate's state is published as it is", () => {
    for (const state of [
      "uncertified",
      "unavailable",
      "withdrawn",
      "mismatch",
      "certified",
      "something-new",
    ])
      expect(publishedCertState(false, state)).toBe(state);
  });
});
