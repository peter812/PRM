import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import net from "node:net";
import { Agent, buildConnector, setGlobalDispatcher } from "undici";
export function isBlockedMetadataHost(hostname: string): boolean {
  const raw = hostname.trim().replace(/^\[|\]$/g, "").split("%")[0];
  let host: string;
  try {
    host = new URL(`http://${net.isIPv6(raw) ? `[${raw}]` : raw}`).hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  } catch { return false; }
  return host === "metadata" || host === "metadata.google.internal" || host === "fd00:ec2::254"
    || (net.isIPv4(host) && host.startsWith("169.254.")) || /^::(ffff:)?a9fe:[0-9a-f]{1,4}$/.test(host);
}
export function isMetadataUrl(url: string): boolean {
  return URL.canParse(url) && isBlockedMetadataHost(new URL(url).hostname);
}
/** Checks resolved addresses at socket connect for every global fetch, so DNS rebinding can't reach cloud metadata. */
export function installMetadataGuard(): void {
  const connector = buildConnector({ lookup(hostname, options, cb) {
    dnsLookup(hostname, { ...options, all: true }, (err, addrs) => {
      if (err) return cb(err, "", 0);
      if (addrs.length === 0 || addrs.some((a) => isBlockedMetadataHost(a.address))) {
        return cb(new Error(`Blocked connection to cloud metadata address (${hostname})`), "", 0);
      }
      if (options.all) (cb as unknown as (e: null, a: LookupAddress[]) => void)(null, addrs);
      else cb(null, addrs[0].address, addrs[0].family);
    });
  } });
  // IP-literal hosts skip lookup, so check the hostname here too.
  setGlobalDispatcher(new Agent({ connect: (opts, cb) => isBlockedMetadataHost(opts.hostname)
    ? cb(new Error(`Blocked connection to cloud metadata address (${opts.hostname})`), null) : connector(opts, cb) }));
}
export async function assertSafeServiceUrl(raw: string, label = "Service URL"): Promise<URL> {
  if (!URL.canParse(raw.trim())) throw new Error(`${label} must be a valid URL`);
  const url = new URL(raw.trim());
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${label} must start with http:// or https://`);
  if (isBlockedMetadataHost(url.hostname)) throw new Error(`${label} cannot point to a cloud metadata address`);
  return url;
}
