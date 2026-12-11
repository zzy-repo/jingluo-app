import { parserFail } from '@jingluo/contracts/attachments'

const PAGE_BYTES = 64 * 1024

/** Private, injected sequential source. Only 0 denotes EOF; each read fills at most its caller-provided view. */
export interface PickedByteReader {
  readInto(target: Uint8Array): number | Promise<number>
  close(): void | Promise<void>
}

type ReadInput = {
  readonly name: string
  /** Must be the budget of the route that will consume these bytes, not inferred from the extension here. */
  readonly maxBytes: number
  readonly sizeHint?: number
  readonly open: () => PickedByteReader | Promise<PickedByteReader>
}

/**
 * Collect a complete picked document, never a truncated prefix. Do not adapt whole-buffer APIs to `open`:
 * the source must consume no more than `target.byteLength` before each read completes. Size hints can only
 * reject early; they never allocate buffers, terminate a read, or increase an admitted size.
 * Total source bytes read are at most maxBytes + 1. Packed pages and the final contiguous copy use at most
 * 2 * maxBytes + 1 bytes of JS byte storage here (not a platform, engine, or process RSS bound).
 */
export const readBoundedPickedBytes = async ({ name, maxBytes, sizeHint, open }: ReadInput): Promise<Uint8Array> => {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes >= Number.MAX_SAFE_INTEGER) {
    throw new RangeError('Invalid picked-file byte budget')
  }
  const rejectSize = (byteLength: number): never => parserFail('too-large', { name, byteLength, maxBytes })
  if (sizeHint !== undefined && Number.isSafeInteger(sizeHint) && sizeHint > maxBytes) {
    rejectSize(sizeHint)
  }

  const reader = await open()
  let primaryFailure = false
  try {
    const read = async (target: Uint8Array): Promise<number> => {
      const capacity = target.byteLength
      const n = await reader.readInto(target)
      if (!Number.isInteger(n) || n < 0 || n > capacity) {
        throw new RangeError('Picked-file reader violated the bounded read contract')
      }
      return n
    }

    const pages: Uint8Array[] = []
    let total = 0
    while (total < maxBytes) {
      const page = new Uint8Array(Math.min(PAGE_BYTES, maxBytes - total))
      let used = 0
      while (used < page.byteLength) {
        const n = await read(page.subarray(used))
        if (n === 0) break
        used += n
      }
      if (used !== 0) pages.push(page.subarray(0, used))
      total += used
      if (used < page.byteLength) break
    }
    if (total === maxBytes && await read(new Uint8Array(1)) !== 0) {
      rejectSize(maxBytes + 1)
    }
    const result = new Uint8Array(total)
    let offset = 0
    for (const page of pages) {
      result.set(page, offset)
      offset += page.byteLength
    }
    return result
  } catch (error) {
    primaryFailure = true
    throw error
  } finally {
    try {
      await reader.close()
    } catch (error) {
      if (!primaryFailure) throw error
    }
  }
}
