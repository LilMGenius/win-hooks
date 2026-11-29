// Where a bootstrap server may listen and who may fetch from it: IPv4 only, since the local networks this serves are IPv4 and
// the firewall keyword that limits the new machine's side (LocalSubnet) is the same idea. Nothing here reads the network
// except lanCandidates, which takes the interface table as an argument so a test hands it an invented one.
import os from 'node:os';

export function parseIPv4(text) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(text ?? '').trim());
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

// A client reaching a dual-stack socket over IPv4 arrives as ::ffff:a.b.c.d.
export const clientAddress = (remote) => String(remote ?? '').replace(/^::ffff:/i, '');

// "100.64.0.0/10" as { address, netmask }, or null when it is not an IPv4 network written that way.
export function parseCidr(text) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(String(text ?? '').trim());
  if (!m || parseIPv4(m[1]) === null) return null;
  const bits = Number(m[2]);
  if (bits > 32) return null;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { address: m[1], netmask: [24, 16, 8, 0].map((s) => (mask >>> s) & 255).join('.') };
}

// The network an { address, netmask } sits in, written as a.b.c.d/n with the host bits dropped, or null when either part is not IPv4.
export function toCidr(subnet) {
  const base = parseIPv4(subnet.address);
  const mask = parseIPv4(subnet.netmask);
  if (base === null || mask === null) return null;
  let bits = 0;
  for (let m = mask; m & 0x80000000; m = (m << 1) >>> 0) bits++;
  const network = (base & mask) >>> 0;
  return [24, 16, 8, 0].map((s) => (network >>> s) & 255).join('.') + '/' + bits;
}

export function inSubnet(address, subnet) {
  const a = parseIPv4(address);
  const base = parseIPv4(subnet.address);
  const mask = parseIPv4(subnet.netmask);
  if (a === null || base === null || mask === null) return false;
  return ((a & mask) >>> 0) === ((base & mask) >>> 0);
}

const PRIVATE = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'].map(parseCidr);
// Cards a hypervisor, container engine or VPN adds are not the network a person's other computer is on.
const VIRTUAL = /vethernet|vmnet|virtualbox|docker|wsl|hyper-v|loopback|tailscale|zerotier|vpn/i;

// The private addresses of the real network cards, each with its netmask: the places a bootstrap server can listen.
export function lanCandidates(interfaces = os.networkInterfaces()) {
  const found = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (VIRTUAL.test(name)) continue;
    for (const a of addresses ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (!PRIVATE.some((p) => inSubnet(a.address, p))) continue;
      found.push({ name, address: a.address, netmask: a.netmask });
    }
  }
  return found;
}
