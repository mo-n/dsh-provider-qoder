/** Preserve generated video bytes in the host's verbatim attachment store via streaming. */
import { randomUUID } from 'node:crypto'
import { isAbsolute, win32 } from 'node:path'
import type { AttachmentStore, FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { QoderVideoDownloadResult } from '../qoder/videos.ts'
import { maxVideoBytes } from '../qoder/transport/video-tools.ts'

export interface VideoArtifactFileSystem {
  processPathFromHostPath(hostPath: string): string | undefined
}

export type VideoArtifactAttachmentStore = Pick<AttachmentStore, 'fileHostPath'>
  & Partial<Pick<AttachmentStore, 'saveFileStream' | 'saveFile'>>

export function videoArtifactName(name: string, mediaType: string): string {
  const extension = {
    'video/mp4': 'mp4',
    'video/quicktime': 'mov',
    'video/webm': 'webm',
    'video/x-msvideo': 'avi',
    'video/ogg': 'ogv',
  }[mediaType]
  if (!extension) throw new Error(`Unsupported generated video media type: ${mediaType}`)
  const stem = name.normalize('NFKC').replace(/\.[^.]*$/, '').replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 80).replace(/^_+|_+$/g, '') || 'video'
  return `${stem}-${randomUUID()}.${extension}`
}

async function collectBounded(stream: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let length = 0
  for await (const chunk of stream) {
    signal.throwIfAborted()
    if (chunk.byteLength === 0) continue
    length += chunk.byteLength
    if (length > maxVideoBytes) throw new Error('Generated video exceeds 256 MiB limit')
    chunks.push(chunk)
  }
  if (length === 0) throw new Error('Generated video is empty')
  return new Uint8Array(Buffer.concat(chunks, length))
}

export async function saveVideoArtifact(
  attachments: VideoArtifactAttachmentStore,
  fs: VideoArtifactFileSystem,
  name: string,
  video: QoderVideoDownloadResult,
  signal: AbortSignal,
): Promise<{ path: string; attachment: FileAttachmentRef }> {
  try {
    signal.throwIfAborted()
    const fileName = videoArtifactName(name, video.mediaType)
    let attachment: FileAttachmentRef
    if (typeof attachments.saveFileStream === 'function') {
      attachment = await attachments.saveFileStream({ data: video.stream, name: fileName, signal })
    } else if (typeof attachments.saveFile === 'function') {
      const data = await collectBounded(video.stream, signal)
      attachment = await attachments.saveFile({ data, name: fileName })
    } else {
      throw new Error('Host attachment store does not support saving video files.')
    }
    const hostPath = attachments.fileHostPath(attachment)
    const path = hostPath === undefined ? undefined : fs.processPathFromHostPath(hostPath)
    if (!path || (!isAbsolute(path) && !win32.isAbsolute(path))) {
      throw new Error(`Generated video was saved as attachment ${attachment.attachmentId} (${attachment.name}), but the host cannot expose a readable absolute path.`)
    }
    return { path, attachment }
  } finally {
    await video.close?.()
  }
}
