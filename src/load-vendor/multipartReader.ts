import { createHash } from 'node:crypto'

// Reads a multipart/form-data body as it arrives. A file part is hashed and
// counted, never kept: Response.formData() of a 20 MB file took this server
// past its memory (23 Dec 2026). A text part is kept up to MAX_VALUE_BYTES.

export const MAX_VALUE_BYTES = 200
const MAX_HEADER_BYTES = 16 * 1024

export type MultipartFile = {
  name: string
  filename: string
  bytes: number
  sha256: string
}
export type MultipartPart =
  | { name: string; value: string | null } // null: over MAX_VALUE_BYTES
  | MultipartFile

const CRLF = Buffer.from('\r\n')
const HEADERS_END = Buffer.from('\r\n\r\n')

function boundaryOf(contentType: string): string | null {
  const m = /;\s*boundary=(?:"([^"]{1,200})"|([^\s;"]{1,200}))/i.exec(
    contentType,
  )
  return m ? (m[1] ?? m[2]) : null
}

// The three escapes the form encoding uses in a name.
const unescapeName = (s: string) =>
  s.replace(/%0A/gi, '\n').replace(/%0D/gi, '\r').replace(/%22/g, '"')

function parameter(headers: string, name: string): string | undefined {
  const line = headers
    .split('\r\n')
    .find((h) => /^content-disposition:/i.test(h))
  const m = line && new RegExp(`;\\s*${name}="([^"]*)"`, 'i').exec(line)
  return m ? unescapeName(m[1]) : undefined
}

export function multipartReader(contentType: string, maxParts: number) {
  const boundary = boundaryOf(contentType)
  const delimiter = Buffer.from(`\r\n--${boundary}`)
  const parts: MultipartPart[] = []
  let state: 'preamble' | 'headers' | 'data' | 'end' = 'preamble'
  let problem: string | null = boundary ? null : 'no boundary'
  let tooMany = false
  // Starts with a line end, so the first boundary looks like the others.
  let rest: Buffer = CRLF
  let open: {
    name: string
    filename?: string
    bytes: number
    sha: ReturnType<typeof createHash>
    text: Buffer
  } | null = null

  const take = (data: Buffer) => {
    if (!open || !data.length) return
    open.bytes += data.length
    if (open.filename !== undefined) open.sha.update(data)
    else if (open.bytes <= MAX_VALUE_BYTES) {
      open.text = Buffer.concat([open.text, data])
    }
  }
  const close = () => {
    if (!open) return
    const { name, filename, bytes, sha, text } = open
    open = null
    if (parts.length >= maxParts) {
      tooMany = true
      return
    }
    parts.push(
      filename === undefined
        ? { name, value: bytes > MAX_VALUE_BYTES ? null : text.toString() }
        : { name, filename, bytes, sha256: sha.digest('hex') },
    )
  }

  // Uses what it can of `rest`; true when it needs more bytes.
  const step = (): boolean => {
    if (state === 'end') {
      rest = Buffer.alloc(0)
      return true
    }
    if (state === 'headers') {
      if (rest.length < 2) return true
      if (rest[0] === 45 && rest[1] === 45) {
        state = 'end' // "--" closes the body
        return false
      }
      const end = rest.indexOf(HEADERS_END)
      if (end < 0) {
        if (rest.length > MAX_HEADER_BYTES) problem = 'part headers too long'
        return true
      }
      const headers = rest.subarray(0, end).toString()
      const name = parameter(headers, 'name')
      if (name === undefined) {
        problem = 'a part with no name'
        return true
      }
      open = {
        name,
        filename: parameter(headers, 'filename'),
        bytes: 0,
        sha: createHash('sha256'),
        text: Buffer.alloc(0),
      }
      rest = rest.subarray(end + HEADERS_END.length)
      state = 'data'
      return false
    }
    const at = rest.indexOf(delimiter)
    if (at < 0) {
      // The end may hold the start of a boundary.
      const keep = Math.min(rest.length, delimiter.length - 1)
      take(rest.subarray(0, rest.length - keep))
      rest = rest.subarray(rest.length - keep)
      return true
    }
    take(rest.subarray(0, at))
    close()
    rest = rest.subarray(at + delimiter.length)
    state = 'headers'
    return false
  }

  return {
    write(part: Uint8Array) {
      if (problem || tooMany) return
      // A copy: `rest` must not hold on to the sender's larger buffer.
      rest = Buffer.concat([rest, part])
      while (!problem && !tooMany && !step());
    },
    // The parts, or why the body cannot be read.
    end():
      | { parts: MultipartPart[] }
      | { problem: string }
      | { tooMany: true } {
      if (tooMany) return { tooMany: true }
      if (!problem && state !== 'end') problem = 'the body ends too early'
      return problem ? { problem } : { parts }
    },
  }
}
