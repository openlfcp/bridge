// Types of scripts/app/appcast.mjs for the tests.

export function publicKeyOf(key: string | Buffer | import("node:crypto").KeyObject): string;
export function edSignature(bytes: Buffer | Uint8Array, privateKeyPem: string | Buffer): string;
export function appcast(item: {
  url: string;
  length: number;
  signature: string;
  version: string;
  short: string;
  manifest?: string;
  minimumSystem?: string;
  date?: Date;
}): string;
export function xmlEscape(text: string): string;
