import { createHash, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import { multipartReader } from '../multipartReader'

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

async function encoded(form: FormData) {
  const r = new Response(form)
  return {
    type: r.headers.get('content-type') as string,
    body: Buffer.from(await r.arrayBuffer()),
  }
}

function read(type: string, body: Buffer, size: number, maxParts = 100) {
  const reader = multipartReader(type, maxParts)
  for (let i = 0; i < body.length; i += size) {
    reader.write(body.subarray(i, i + size))
  }
  return reader.end()
}

describe('multipartReader', () => {
  // Bytes that look like a boundary, cut at every place.
  it('reads the same parts whatever the size of the pieces', async () => {
    const tricky = Buffer.concat([
      Buffer.from('\r\n--\r\n\r\n------'),
      randomBytes(500),
      Buffer.from('\r\n'),
    ])
    const form = new FormData()
    form.append('payload', '{"a":1}')
    form.append('long', 'x'.repeat(201))
    form.append('empty', '')
    form.append('file1', new File([tricky], 'a b.bin'))
    form.append('none', new File([], 'none.bin'))
    const { type, body } = await encoded(form)
    const want = {
      parts: [
        { name: 'payload', value: '{"a":1}' },
        { name: 'long', value: null },
        { name: 'empty', value: '' },
        {
          name: 'file1',
          filename: 'a b.bin',
          bytes: tricky.length,
          sha256: sha(tricky),
        },
        {
          name: 'none',
          filename: 'none.bin',
          bytes: 0,
          sha256: sha(Buffer.alloc(0)),
        },
      ],
    }
    for (const size of [1, 2, 3, 7, 64, 1000, body.length]) {
      expect(read(type, body, size)).toEqual(want)
    }
  })

  it('reads the escapes of a name', () => {
    const body = Buffer.from(
      '--x\r\nContent-Disposition: form-data; name="a%22b"; filename="c%22%0D%0Ad"\r\nContent-Type: text/plain\r\n\r\nhi\r\n--x--\r\n',
    )
    expect(read('multipart/form-data; boundary="x"', body, 5)).toEqual({
      parts: [
        {
          name: 'a"b',
          filename: 'c"\r\nd',
          bytes: 2,
          sha256: sha(Buffer.from('hi')),
        },
      ],
    })
  })

  it('refuses a body it cannot read, and too many parts', async () => {
    const form = new FormData()
    form.append('a', '1')
    form.append('b', '2')
    const { type, body } = await encoded(form)
    expect(read(type, body.subarray(0, -10), 16)).toEqual({
      problem: 'the body ends too early',
    })
    expect(read('multipart/form-data', body, 16)).toEqual({
      problem: 'no boundary',
    })
    expect(read(type, body, 16, 1)).toEqual({ tooMany: true })
    expect(
      read(
        'multipart/form-data; boundary=x',
        Buffer.from('--x\r\nA: b\r\n\r\n1\r\n--x--'),
        4,
      ),
    ).toEqual({ problem: 'a part with no name' })
  })
})
