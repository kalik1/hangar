/*
 * The cluster a console talks to.
 */

import { Utils } from '@kinvolk/headlamp-plugin/lib';

/** The given cluster, or the one of the current route. */
export function resolveCluster(cluster?: string): string {
  return cluster || (Utils.getCluster?.() as string | null) || '';
}
