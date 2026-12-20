// A Sparkle appcast with EdDSA (Ed25519) signatures (A§2.3, PLAN §E-056), by Node's crypto: no
// Sparkle tools, no keychain, so CI can sign. SUPublicEDKey is the raw 32-byte public key in
// base64; sparkle:edSignature is the signature of the whole archive in base64 (Sparkle 2 verifies
// exactly that).
//
//   node scripts/app/appcast.mjs keygen <private-key.pem>      writes the key, prints SUPublicEDKey
//   node scripts/app/appcast.mjs item <archive> <url> <version> <short-version> <private-key.pem>
//                                     [artifact-manifest.json]  prints appcast.xml (one item)
//
// <version> is CFBundleVersion (what Sparkle compares), <short-version> the displayed one. The
// signed artifact manifest of the build (A§9.1) rides in the item as lfcp:artifactManifest: the
// app keeps it and compares the installed build with it before it turns writes on (A§2.3).

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** SUPublicEDKey of a private key (PEM text or a KeyObject). */
export function publicKeyOf(key) {
  return createPublicKey(key)
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64");
}

/** sparkle:edSignature of an archive's bytes. */
export function edSignature(bytes, privateKeyPem) {
  return sign(null, bytes, createPrivateKey(privateKeyPem)).toString("base64");
}

/** Text for an XML element or a double-quoted attribute. */
export function xmlEscape(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** An appcast with one item. `manifest` is the text of the build's artifact-manifest.json. */
export function appcast({
  url,
  length,
  signature,
  version,
  short,
  manifest,
  minimumSystem = "15.0",
  date,
}) {
  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle"
     xmlns:lfcp="https://openlfcp.org/xml-namespaces/lfcp">
  <channel>
    <title>LFCP Bridge</title>
    <item>
      <title>${xmlEscape(short)}</title>
      <pubDate>${(date ?? new Date()).toUTCString()}</pubDate>
      <sparkle:version>${xmlEscape(version)}</sparkle:version>
      <sparkle:shortVersionString>${xmlEscape(short)}</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>${xmlEscape(minimumSystem)}</sparkle:minimumSystemVersion>
      <enclosure url="${xmlEscape(url)}" length="${length}" type="application/octet-stream"
        sparkle:edSignature="${xmlEscape(signature)}"/>
${manifest === undefined ? "" : `      <lfcp:artifactManifest>${xmlEscape(manifest)}</lfcp:artifactManifest>\n`}    </item>
  </channel>
</rss>
`;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...a] = process.argv.slice(2);
  if (cmd === "keygen" && a.length === 1) {
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(a[0], privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
    console.log(publicKeyOf(privateKey));
  } else if (cmd === "item" && (a.length === 5 || a.length === 6)) {
    const [archive, url, version, short, keyFile, manifestFile] = a;
    const bytes = readFileSync(archive);
    process.stdout.write(
      appcast({
        url,
        length: statSync(archive).size,
        signature: edSignature(bytes, readFileSync(keyFile)),
        version,
        short,
        ...(manifestFile === undefined ? {} : { manifest: readFileSync(manifestFile, "utf8") }),
      }),
    );
  } else {
    console.error(
      "usage: appcast.mjs keygen <key.pem> | item <archive> <url> <version> <short> <key.pem> [manifest.json]",
    );
    process.exit(2);
  }
}
