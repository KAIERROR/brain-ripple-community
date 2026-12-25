// The Agent browser opens the public network only. The vault helper decides that for every request and for the address a
// name really has (AgentAddress.swift); this is the same list for what an address says by itself, so that a tool call
// gets its reason before a tab is opened.
import { BlockList, isIPv4 } from 'node:net';

const given = new BlockList();
given.addSubnet('2000::', 3, 'ipv6');
const reserved = new BlockList();
for (const [network, length] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) reserved.addSubnet(network, length, 'ipv4');
for (const [network, length] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) reserved.addSubnet(network, length, 'ipv6');
const nearName = /(^|\.)(localhost|local|internal|home\.arpa)$/;

/** Does this address say by itself that it is this Mac or something near it? Every spelling the URL parser accepts. */
export function isNear(url: string) {
  const host = URL.canParse(url) ? new URL(url).hostname.toLowerCase().replace(/\.$/, '') : '';
  if (host === '') return false; // No host (about:), or not an address: others decide.
  if (host.startsWith('[')) return !given.check(host.slice(1, -1), 'ipv6') || reserved.check(host.slice(1, -1), 'ipv6');
  if (isIPv4(host)) return reserved.check(host, 'ipv4');
  return !host.includes('.') || nearName.test(host);
}
