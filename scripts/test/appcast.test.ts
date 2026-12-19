// The appcast of the update test (scripts/app/appcast.mjs): Sparkle's EdDSA format, checked with
// Node's own verifier, and the CLI end to end.

import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appcast, edSignature, publicKeyOf } from "../app/appcast.mjs";

const cli = resolve(import.meta.dirname, "../app/appcast.mjs");
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "appcast-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// The DER prefix of a raw Ed25519 public key (SubjectPublicKeyInfo), to rebuild a key from
// SUPublicEDKey the way Sparkle reads it.
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

describe("appcast", () => {
  it("publishes the raw 32-byte public key and signs the archive bytes", () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ format: "pem", type: "pkcs8" });
    const pub = Buffer.from(publicKeyOf(pem), "base64");
    expect(pub).toHaveLength(32);
    const bytes = Buffer.from("an archive");
    const signature = Buffer.from(edSignature(bytes, pem), "base64");
    const key = createPublicKey({
      key: Buffer.concat([SPKI_ED25519, pub]),
      format: "der",
      type: "spki",
    });
    expect(verify(null, bytes, key, signature)).toBe(true);
    expect(verify(null, Buffer.from("another archive"), key, signature)).toBe(false);
  });

  it("carries what Sparkle compares and needs", () => {
    const xml = appcast({
      url: "http://127.0.0.1:8765/a.zip",
      length: 10,
      signature: "c2ln",
      version: "2",
      short: "0.0.2",
      date: new Date(0),
    });
    expect(xml).toContain("<sparkle:version>2</sparkle:version>");
    expect(xml).toContain("<sparkle:shortVersionString>0.0.2</sparkle:shortVersionString>");
    expect(xml).toContain("<sparkle:minimumSystemVersion>15.0</sparkle:minimumSystemVersion>");
    expect(xml).toContain('url="http://127.0.0.1:8765/a.zip"');
    expect(xml).toContain('length="10"');
    expect(xml).toContain('sparkle:edSignature="c2ln"');
  });

  it("escapes the URL and the manifest: parsing the feed recovers both", () => {
    const url = "http://h/a.zip?a=1&b=2&c=<x>";
    const manifest = '{"manifest":{"app":"a&b","note":"<\\"q\\">"}}';
    const xml = appcast({
      url,
      length: 1,
      signature: "c2ln",
      version: "2",
      short: "0.0.2",
      manifest,
      date: new Date(0),
    });
    const fromXml = (t: string) =>
      t
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&quot;", '"')
        .replaceAll("&amp;", "&");
    // Every & in the document starts one of the five entities: the feed is well formed.
    expect(xml.match(/&(?!(amp|lt|gt|quot);)/g)).toBeNull();
    expect(fromXml(/<enclosure url="([^"]*)"/.exec(xml)?.[1] ?? "")).toBe(url);
    expect(
      fromXml(/<lfcp:artifactManifest>([\s\S]*?)<\/lfcp:artifactManifest>/.exec(xml)?.[1] ?? ""),
    ).toBe(manifest);
  });

  it("keygen and item agree on the key (CLI)", () => {
    const d = tmp();
    const pub = execFileSync("node", [cli, "keygen", join(d, "k.pem")], {
      encoding: "utf8",
    }).trim();
    writeFileSync(join(d, "a.zip"), "zip bytes");
    const xml = execFileSync(
      "node",
      [cli, "item", join(d, "a.zip"), "http://h/a.zip", "7", "1.2.3", join(d, "k.pem")],
      { encoding: "utf8" },
    );
    const sig = /sparkle:edSignature="([^"]+)"/.exec(xml)?.[1] ?? "";
    const key = createPublicKey({
      key: Buffer.concat([SPKI_ED25519, Buffer.from(pub, "base64")]),
      format: "der",
      type: "spki",
    });
    expect(verify(null, readFileSync(join(d, "a.zip")), key, Buffer.from(sig, "base64"))).toBe(
      true,
    );
    expect(xml).toContain('length="9"');
  });
});
