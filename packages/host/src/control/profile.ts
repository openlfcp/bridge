// A§3.5a: a `C` whose profile is newer than the one this bridge knows. The bridge does not
// interpret it, does not run its requests, and the menu says "Update LFCP Bridge".

import { SERVICE_CONTROL_PROFILE_ID } from "@openlfcp/shared-objects/service-control";

const FAMILY = /^org\.openlfcp\.service-control\.v(\d+)$/;
const KNOWN = FAMILY.exec(SERVICE_CONTROL_PROFILE_ID);
const KNOWN_VERSION = KNOWN === null ? 1 : Number(KNOWN[1]);

/** True for `org.openlfcp.service-control.vN` with N above the version this bridge speaks. */
export function isNewerControlProfile(profile: string): boolean {
  const m = FAMILY.exec(profile);
  return m !== null && Number(m[1]) > KNOWN_VERSION;
}

/** What `pairedResources` says of a paired resource, as far as picking `C` needs. */
export interface PairedEntry<R> {
  readonly resource: R;
  readonly profile?: string;
  readonly ready?: boolean;
  readonly url?: string;
  /** The roster name; shown by the plugin, never read here (A§3.5a: "… (needs Shared Tasks 0.8)"). */
  readonly name?: string;
}

/**
 * The `C` this bridge opens among the paired resources of its coordinator: a ready one with the
 * known profile. `newer`: a `C` with a newer profile is paired too; it is not opened (its requests
 * never run) and the shell says "Update LFCP Bridge" (A§3.5a). A roster name does not matter.
 */
export function pickControl<R>(
  paired: readonly PairedEntry<R>[],
  url: string,
): { readonly resource?: R; readonly newer: boolean } {
  const here = paired.filter((p) => p.url === url);
  const known = here.find((p) => p.profile === SERVICE_CONTROL_PROFILE_ID && p.ready === true);
  return {
    ...(known === undefined ? {} : { resource: known.resource }),
    newer: here.some((p) => p.profile !== undefined && isNewerControlProfile(p.profile)),
  };
}

/** The host status `reason` that makes the shell show "Update LFCP Bridge". */
export const UPDATE_BRIDGE_REASON = "update_bridge";
