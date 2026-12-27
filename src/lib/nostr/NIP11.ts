// https://github.com/nostr-protocol/nips/blob/master/11.md

import { NIP11File, relay_supported_nips } from "../../interfaces/nostr.js";
import { getConfig, toConfigList } from "../config/core.js";
import { getHostInfo } from "../utils.js";

/**
 * The version other relays and directories see: this one, or relay.announcedVersion when it is set.
 * Directories list every change once per domain, too much for a server that updates every day.
 */
const announcedVersion = (): string => {
  const own = String(getConfig(null, ["version"]));
  const set = String(getConfig(null, ["relay", "announcedVersion"]) ?? "");
  return /^\d+(\.\d+){1,3}$/.test(set) ? set : own;
};

const getNIP11file = (hostname: string): NIP11File => {
  const nip11file: NIP11File = {
    name: `${getConfig(hostname, ["server", "host"])}`,
    description: getConfig(hostname, ["relay", "description"]) || `${getConfig(hostname, ["server", "host"])} nostr relay`,
    icon: `${getHostInfo(hostname).url}/static/resources/relay-icon.png`,
    pubkey: getConfig(hostname, ["server", "pubkey"]),
    self: getConfig(hostname, ["server", "pubkey"]),
    contact: getConfig(hostname, ["relay", "contact"]),
    supported_nips: relay_supported_nips,
    software: "https://github.com/quentintaranpino/nostrcheck-server",
    version: announcedVersion(),
    limitation: {
      max_message_length: Number(getConfig(hostname, ["relay", "limitation", "max_message_length"])),
      max_subscriptions: Number(getConfig(hostname, ["relay", "limitation", "max_subscriptions"])),
      max_filters: Number(getConfig(hostname, ["relay", "limitation", "max_filters"])),
      max_limit: Number(getConfig(hostname, ["relay", "limitation", "max_limit"])),
      max_subid_length: Number(getConfig(hostname, ["relay", "limitation", "max_subid_length"])),
      max_event_tags: Number(getConfig(hostname, ["relay", "limitation", "max_event_tags"])),
      max_content_length: Number(getConfig(hostname, ["relay", "limitation", "max_content_length"])),
      min_pow_difficulty: Number(getConfig(hostname, ["relay", "limitation", "min_pow_difficulty"])),
      auth_required: getConfig(hostname, ["relay", "limitation", "auth_required"]),
      // NIP-11: any condition to write counts, min_pow_difficulty included.
      restricted_writes: getConfig(hostname, ["relay", "limitation", "restricted_writes"]) == true || getConfig(hostname, ["relay", "limitation", "auth_required"]) == true ||
        Number(getConfig(hostname, ["relay", "limitation", "min_pow_difficulty"])) > 0,

      created_at_lower_limit: Number(getConfig(hostname, ["relay", "limitation", "created_at_lower_limit"])),
      created_at_upper_limit: Number(getConfig(hostname, ["relay", "limitation", "created_at_upper_limit"]))

    },
    language_tags: toConfigList(getConfig(hostname, ["relay", "language_tags"])),
    tags: toConfigList(getConfig(hostname, ["relay", "tags"])),
    terms_of_service: `${getHostInfo(hostname).url}/tos/`,
    privacy_policy: `${getHostInfo(hostname).url}/privacy/`,
  };

  return nip11file;
};

export { getNIP11file };