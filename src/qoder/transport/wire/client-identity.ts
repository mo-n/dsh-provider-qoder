/** Client identity shared by Qoder COSY requests and Open API exchanges. */

export const qoderIdeVersion = '1.2.1'
export const qoderClientType = '5'
export const defaultUserAgent = `qoder/${qoderIdeVersion}`
export const qoderReselectModelPoolHeader = 'X-Qoder-Reselect-Model-Pool'
export type QoderModelPoolReselectReason = 'post_compact'

export function qoderMachineOs(platform: string = process.platform, arch: string = process.arch): string {
  const architecture = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : arch
  return `${architecture}_${platform}`
}
