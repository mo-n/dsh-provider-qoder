import { createHmac, randomBytes } from 'node:crypto'

/** Derive opaque UUIDs for the lifetime of this key without retaining session inputs. */
export function createSessionIdDeriver() {
  const secret = randomBytes(32)
  return (...scope: string[]): string => {
    const bytes = createHmac('sha256', secret).update(JSON.stringify(scope)).digest()
    // Preserve the UUIDv4 wire format used by Qoder model and image requests.
    bytes[6] = (bytes.readUInt8(6) & 0x0f) | 0x40
    bytes[8] = (bytes.readUInt8(8) & 0x3f) | 0x80
    const hex = bytes.toString('hex', 0, 16)
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
  }
}
