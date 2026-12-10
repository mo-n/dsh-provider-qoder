import { BlockList, isIP } from 'node:net'

const privateNetworks = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) privateNetworks.addSubnet(address, prefix, 'ipv4')
privateNetworks.addSubnet('2001::', 23, 'ipv6')
privateNetworks.addSubnet('2002::', 16, 'ipv6')
privateNetworks.addSubnet('2001:db8::', 32, 'ipv6')
privateNetworks.addSubnet('3fff::', 20, 'ipv6')

export function isPublicIpAddress(address: string): boolean {
  if (isIP(address) === 4) return !privateNetworks.check(address, 'ipv4')
  return isIP(address) === 6 && /^[23]/u.test(address) && !privateNetworks.check(address, 'ipv6')
}
