'use strict'

// The decompression ratio limit stops the decompression after about the
// bytes that it allows, and the parser decompresses and parses only while
// the entries that it made are read. CVE-2026-140229 (GHSA-9239-v992-p74f),
// CVE-2026-140231 (GHSA-9hmx-4f52-v64x).
const t = require('tap')
const zlib = require('zlib')
const crypto = require('crypto')
const minizlib = require('minizlib')
const Header = require('../lib/header.js')
const ReadEntry = require('../lib/read-entry.js')

const ent = (h, body = '') => {
  const data = Buffer.from(body)
  const block = Buffer.alloc(512)
  new Header({ mode: 0o644, ...h, size: data.length }).encode(block, 0)
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512)
  return Buffer.concat([block, data, pad])
}
const EOA = Buffer.alloc(1024)

const brotliOpt = {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
}

// Node.js 10 has no maxOutputLength option, so there only the slices of
// the input limit what one write to zlib makes.
const limited = (() => {
  try {
    zlib.gunzipSync(zlib.gzipSync(Buffer.alloc(2)), { maxOutputLength: 1 })
    return false
  } catch (er) {
    return true
  }
})()

// A parser with decompressors that count the bytes that zlib makes, also
// those of a write that zlib stops at its output limit.
const countingParser = t => {
  const count = { produced: 0 }
  const counted = Base => class extends Base {
    constructor (opt) {
      super(opt)
      const z = Object.getOwnPropertySymbols(this)
        .map(s => this[s])
        .find(v => v && v._writeState)
      const handle = z._handle
      const writeSync = handle.writeSync
      handle.writeSync = function (...args) {
        const ret = writeSync.apply(this, args)
        // the 7th argument is the room for output, and _writeState[0]
        // is the room that is left
        count.produced += args[6] - z._writeState[0]
        return ret
      }
    }
  }
  const Parser = t.mock('../lib/parse.js', {
    minizlib: {
      ...minizlib,
      Unzip: counted(minizlib.Unzip),
      BrotliDecompress: counted(minizlib.BrotliDecompress),
    },
  })
  return { count, Parser }
}

t.test('the ratio limit stops the decompression early', t => {
  const size = 8 * 1024 * 1024
  const bomb = Buffer.concat([
    ent({ path: 'bomb', type: 'File' }, Buffer.alloc(size)),
    EOA,
  ])
  const max = 10
  // zlib can make one buffer of output past the limit
  const slack = 4 * 64 * 1024
  const exceeded = {
    tarCode: 'TAR_ABORT',
    message: /^max decompression ratio exceeded: \d+\.\d\d > 10$/,
  }

  const consume = (Parser, data, opt) => new Promise((res, rej) => {
    let seen = 0
    const p = new Parser({
      ...opt,
      onentry: entry => entry.on('data', c => {
        seen += c.length
      }),
    })
    p.on('error', rej)
    p.on('end', () => res(seen))
    p.end(data)
  })

  const cases = [
    ['gzip', zlib.gzipSync(bomb), {}],
    ['brotli', zlib.brotliCompressSync(bomb, brotliOpt), { brotli: true }],
  ]
  for (const [name, data, opt] of cases) {
    const allowed = data.length * max
    const bounded = (t, count) => {
      if (!limited) {
        return
      }
      t.ok(count.produced > allowed, 'the allowed bytes are decompressed')
      t.ok(count.produced <= allowed + slack,
        `${count.produced} <= ${allowed} + ${slack}`)
      t.ok(count.produced < size / 20, 'it stops early')
    }

    t.test(name, async t => {
      t.ok(allowed < size / 20)
      const { count, Parser } = countingParser(t)
      await t.rejects(consume(Parser, data, {
        ...opt,
        maxDecompressionRatio: max,
      }), exceeded)
      bounded(t, count)

      // with no error listener, the write throws
      count.produced = 0
      t.throws(() => new Parser({ ...opt, maxDecompressionRatio: max })
        .end(data), exceeded)
      bounded(t, count)

      // with no limit, all of it is decompressed
      count.produced = 0
      t.equal(await consume(Parser, data, {
        ...opt,
        maxDecompressionRatio: Infinity,
      }), size)
      t.equal(count.produced, bomb.length)
    })

    t.test(`${name}: damaged data is the error of zlib`, async t => {
      const Parser = require('../lib/parse.js')
      const plain = Buffer.concat([
        ent({ path: 'a.txt', type: 'File' },
          crypto.randomBytes(4096).toString('hex')),
        EOA,
      ])
      const bad = name === 'gzip' ? zlib.gzipSync(plain)
        : zlib.brotliCompressSync(plain, brotliOpt)
      bad.fill(0xff, 8, 30)
      const er = await consume(Parser, bad, opt).then(() => null, er => er)
      t.match(er, { tarCode: 'TAR_ABORT' })
      t.notMatch(er.message, /ratio/)
    })
  }
  t.end()
})

t.test('decompression waits while an entry is not read', t => {
  const body = Buffer.from(crypto.randomBytes(2 * 1024 * 1024).toString('hex'))
  const tar = Buffer.concat([ent({ path: 'big', type: 'File' }, body), EOA])
  const cases = [
    ['gzip', zlib.gzipSync(tar), {}],
    ['brotli', zlib.brotliCompressSync(tar, brotliOpt), { brotli: true }],
  ]
  for (const [name, data, opt] of cases) {
    t.test(name, t => {
      const { count, Parser } = countingParser(t)
      const p = new Parser(opt)
      let entry
      p.on('entry', e => {
        entry = e
      })
      p.end(data)
      // Only a slice of the input is decompressed, and held in the entry.
      t.ok(count.produced < 1024 * 1024, `${count.produced} bytes made`)
      t.ok(entry.bufferLength < 1024 * 1024,
        `${entry.bufferLength} bytes held`)
      const chunks = []
      p.on('end', () => {
        t.ok(Buffer.concat(chunks).equals(body), 'all of the body is read')
        t.equal(count.produced, tar.length)
        t.end()
      })
      // when the entry is read, the rest is decompressed
      entry.on('data', c => chunks.push(c))
    })
  }
  t.end()
})

t.test('entries are not made while the entries before them are not read',
  t => {
    let made = 0
    class CountedEntry extends ReadEntry {
      constructor (...args) {
        super(...args)
        made++
      }
    }
    const Parser = t.mock('../lib/parse.js', {
      '../lib/read-entry.js': CountedEntry,
    })
    const n = 2000
    const empty = []
    for (let i = 0; i < n; i++) {
      empty.push(ent({ path: `d${i}/`, type: 'Directory' }))
    }
    const tar = Buffer.concat([
      ent({ path: 'first', type: 'File' }, 'hello'),
      ...empty,
      EOA,
    ])
    const cases = [
      ['uncompressed', tar],
      ['gzip', zlib.gzipSync(tar)],
    ]
    for (const [name, data] of cases) {
      t.test(name, t => {
        made = 0
        const p = new Parser()
        const seen = []
        let first = null
        p.on('entry', e => {
          seen.push(e.path)
          if (!first) {
            // the first entry is not read for now
            first = e
          } else {
            e.resume()
          }
        })
        p.on('end', () => {
          t.equal(seen.length, n + 1, 'all of the entries')
          t.equal(made, n + 1)
          t.end()
        })
        p.end(data)
        t.ok(made <= 3, `${made} entries made`)
        first.resume()
      })
    }
    t.end()
  })
