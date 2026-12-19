'use strict'
// The parser must read an archive in the same way as other tar
// programs, so that a check of the archive with one tool holds for
// the other. These cases come from security reports.
const t = require('tap')
const fs = require('fs')
const path = require('path')
const create = require('../lib/create.js')
const Header = require('../lib/header.js')
const list = require('../lib/list.js')
const Parser = require('../lib/parse.js')
const Pax = require('../lib/pax.js')

const hdr = h => {
  const block = Buffer.alloc(512)
  new Header(Object.assign({ mode: 0o644, size: 0, uid: 501 }, h)).encode(block)
  return block
}
const pad = data =>
  Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)])
const ent = (h, body) => {
  const data = Buffer.from(body || '')
  return Buffer.concat([hdr(Object.assign({ size: data.length }, h)), pad(data)])
}
const file = (p, body) => ent({ path: p, type: 'File' }, body)
// One PAX record: "<length> <key>=<value>\n"
const rec = (k, v) => {
  const tail = Buffer.from(` ${k}=${v}\n`)
  let n = tail.length + 1
  while (String(n).length + tail.length !== n) {
    n = String(n).length + tail.length
  }
  return Buffer.concat([Buffer.from(String(n)), tail])
}
const pax = (kv, global) =>
  ent(
    {
      path: 'PaxHeader/p',
      type: global ? 'GlobalExtendedHeader' : 'ExtendedHeader',
    },
    Buffer.concat(kv.map(([k, v]) => rec(k, v)))
  )
const longPath = name =>
  ent({ path: '././@LongLink', type: 'NextFileHasLongPath' }, name + '\0')
const longLink = name =>
  ent({ path: '././@LongLink', type: 'NextFileHasLongLinkpath' }, name + '\0')
const EOA = Buffer.alloc(1024)

const parse = (chunks, strict, opt) =>
  new Promise((res, rej) => {
    const entries = []
    const warnings = []
    const p = new Parser(Object.assign({
      strict: !!strict,
      onwarn: (code, message) => {
        warnings.push([code, String(message)])
      },
      onentry: e => {
        entries.push({
          path: e.path,
          size: e.size,
          linkpath: e.linkpath,
          uid: e.uid,
          mtime: e.mtime,
        })
        e.resume()
      },
    }, opt || {}))
    p.on('error', rej)
    p.on('end', () => res({ entries, warnings }))
    p.end(Buffer.concat(chunks.concat([EOA])))
  })
const paths = chunks => parse(chunks).then(r => r.entries.map(e => e.path))

// every expected field is equal, and there are no more entries.
// (t.match on a string only checks for a substring, so do not use it.)
const matchEntries = (t, entries, expect) => {
  t.equal(entries.length, expect.length, 'number of entries')
  expect.forEach((e, i) => {
    for (const k of Object.keys(e)) {
      t.equal(entries[i] && entries[i][k], e[k], `entry ${i} ${k}`)
    }
  })
}

// list the entry paths that a repack of `archive` writes, and the paths
// that the repack filter saw on the way
const repack = (t, archive) => {
  const dir = t.testdir()
  const input = path.resolve(dir, 'in.tar')
  const output = path.resolve(dir, 'out.tar')
  fs.writeFileSync(input, Buffer.concat(archive.concat([EOA])))
  const seen = []
  const written = []
  return create({
    file: output,
    filter: p => {
      seen.push(p)
      return p !== 'hidden.txt'
    },
  }, ['@' + input])
    .then(() => list({ file: output, onentry: e => written.push(e.path) }))
    .then(() => ({ seen, written }))
}

t.test('pending PAX fields apply to the next file entry only', t => {
  t.test('PAX size=0 does not change a GNU long name entry', t =>
    paths([
      pax([['size', '0']]),
      hdr({
        path: '././@LongLink',
        type: 'NextFileHasLongPath',
        size: 512,
      }),
      hdr({ path: 'payload-only.txt', type: 'File' }),
      file('real.txt'),
    ]).then(p => t.strictSame(p, ['payload-only.txt'])))

  t.test('a large PAX size does not drop a GNU long name', t => {
    const size = 1024 * 1024 + 1
    return parse([
      pax([['size', String(size)]]),
      longPath('long-name.txt'),
      file('raw-name.txt', 'a'.repeat(size)),
    ]).then(({ entries }) =>
      matchEntries(t, entries, [{ path: 'long-name.txt', size }]))
  })

  t.test('a small PAX size does not lift the meta entry size limit', t =>
    parse([
      pax([['size', '1']]),
      longPath('x'.repeat(1000)),
      file('f', 'a'),
    ], false, { maxMetaEntrySize: 250 }).then(({ entries }) =>
      matchEntries(t, entries, [{ path: 'f', size: 1 }])))

  for (const type of [
    'ExtendedHeader',
    'GlobalExtendedHeader',
    'NextFileHasLongLinkpath',
  ]) {
    t.test(`PAX size=0 does not change a ${type} entry`, t =>
      paths([
        pax([['size', '0']]),
        hdr({ path: 'meta', type, size: 512 }),
        // The body of the meta entry. It is an entry if the parser
        // uses the PAX size for the meta entry.
        hdr({ path: 'hidden.txt', type: 'File' }),
        ent({ path: 'l', type: 'SymbolicLink', linkpath: 'x' }),
      ]).then(p => t.strictSame(p, ['l'])))
  }

  t.test('a local size wins over a global size', t =>
    parse([
      pax([['size', '512']]),
      pax([['size', '0']], true),
      hdr({ path: 'carrier.txt', type: 'File', size: 512 }),
      hdr({ path: 'hidden.txt', type: 'File' }),
    ]).then(({ entries }) =>
      matchEntries(t, entries, [{ path: 'carrier.txt', size: 512 }])))

  t.test('a local size wins over a non-zero global size', t =>
    parse([
      pax([['size', '1024']]),
      pax([['size', '512']], true),
      hdr({ path: 'carrier.txt', type: 'File', size: 1024 }),
      pad(Buffer.from('DATA')),
      hdr({ path: 'hidden.txt', type: 'File' }),
    ]).then(({ entries }) =>
      matchEntries(t, entries, [{ path: 'carrier.txt', size: 1024 }])))

  t.test('a filter sees each entry that a repack writes', t =>
    repack(t, [
      pax([['size', '512']]),
      pax([['size', '0']], true),
      hdr({ path: 'carrier.txt', type: 'File', size: 512 }),
      hdr({ path: 'hidden.txt', type: 'File' }),
    ]).then(({ seen, written }) => {
      t.strictSame(seen, ['carrier.txt'])
      t.strictSame(written, ['carrier.txt'])
    }))

  t.test('a filter sees each entry that a repack writes, non-zero sizes', t =>
    repack(t, [
      pax([['size', '1024']]),
      pax([['size', '512']], true),
      hdr({ path: 'carrier.txt', type: 'File', size: 1024 }),
      pad(Buffer.from('DATA')),
      hdr({ path: 'hidden.txt', type: 'File' }),
    ]).then(({ seen, written }) => {
      t.strictSame(seen, ['carrier.txt'])
      t.strictSame(written, ['carrier.txt'])
    }))

  t.test('a local value wins over a global value', t =>
    parse([
      pax([['uid', '1']]),
      pax([['uid', '2']], true),
      file('f'),
    ]).then(({ entries }) =>
      matchEntries(t, entries, [{ path: 'f', uid: 1 }])))

  t.test('a global linkpath is ignored', t =>
    parse([
      pax([['linkpath', '../../etc/passwd']], true),
      file('f'),
      ent({ path: 'l', type: 'SymbolicLink', linkpath: 'safe' }),
    ]).then(({ entries }) => {
      matchEntries(t, entries, [
        { path: 'f' },
        { path: 'l', linkpath: 'safe' },
      ])
      // a file entry has no linkpath
      t.notOk(entries[0].linkpath, 'no linkpath on a file')
    }))

  t.end()
})

t.test('PAX records are framed by their length', t => {
  t.test('a newline in a value does not start a record', t =>
    paths([
      pax([['comment', 'x\n24 path=forged-name.txt']]),
      file('carrier.txt', 'DATA'),
    ]).then(p => t.strictSame(p, ['carrier.txt'])))

  t.test('a path with a newline survives encode and parse', t => {
    const p = 'é\n21 path=package.json\n'
    const parsed = Pax.parse(new Pax({ path: p }).encodeBody())
    t.equal(parsed.path, p)
    t.end()
  })

  const bodies = {
    'no length': 'path=a\n',
    'length too long': '99 path=a\n',
    'length too short': '3 path=a\n',
    'no newline at the end of the record': '9 path=ab',
  }
  for (const name of Object.keys(bodies)) {
    t.test(`stop at a record with ${name}`, t => {
      const parsed = Pax.parse(
        rec('comment', 'ok').toString() + bodies[name] +
        rec('path', 'later').toString()
      )
      t.equal(parsed.comment, 'ok')
      // unset Pax fields are null
      t.equal(parsed.path, null)
      t.end()
    })
  }

  t.end()
})

t.test('a NUL ends a name, also before a line break', t => {
  for (const br of ['\n', '\r', ' ', ' ']) {
    const name = `a\0b${br}c\0d`
    const code = br.codePointAt(0).toString(16)
    t.test(`GNU long path, break U+${code}`, t =>
      paths([longPath(name), file('f')])
        .then(p => t.strictSame(p, ['a'])))

    t.test(`GNU long linkpath, break U+${code}`, t =>
      parse([
        longLink(name),
        ent({ path: 'l', type: 'SymbolicLink', linkpath: 'x' }),
      ]).then(({ entries }) =>
        matchEntries(t, entries, [{ path: 'l', linkpath: 'a' }])))

    t.test(`PAX path, break U+${code}`, t =>
      paths([pax([['path', name]]), file('f')])
        .then(p => t.strictSame(p, ['a'])))

    t.test(`ustar name, break U+${code}`, t => {
      const block = hdr({ path: 'f', type: 'File' })
      block.write(name, 0)
      // write the checksum again for the new name
      block.fill(' ', 148, 156)
      const sum = block.reduce((a, b) => a + b, 0)
      block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
      return paths([block]).then(p => t.strictSame(p, ['a']))
    })
  }
  t.end()
})

t.test('PAX numbers are decimal digits only', t => {
  t.test('a size with a leading zero is decimal', t =>
    parse([
      pax([['size', '0512']]),
      hdr({ path: 'README.md', type: 'File' }),
      hdr({ path: 'cover', type: 'File' }),
    ]).then(({ entries }) =>
      matchEntries(t, entries, [{ path: 'README.md', size: 512 }])))

  for (const v of ['Infinity', '1e30', '-5', '1.5', 'abc', '0x10', '']) {
    t.test(`ignore uid=${JSON.stringify(v)}`, t =>
      parse([pax([['uid', v]]), file('f')]).then(({ entries }) =>
        matchEntries(t, entries, [{ path: 'f', uid: 501 }])))
  }

  t.test('ignore a time that is not a number', t => {
    const mtime = new Date('2001-02-03T04:05:06Z')
    return parse([
      pax([['mtime', 'abc']]),
      ent({ path: 'f', type: 'File', mtime }),
    ]).then(({ entries }) => {
      matchEntries(t, entries, [{ path: 'f' }])
      t.type(entries[0].mtime, Date)
      t.equal(entries[0].mtime.getTime(), mtime.getTime())
    })
  })

  t.test('repack an archive that has uid=Infinity', t => {
    const dir = t.testdir()
    const input = path.resolve(dir, 'in.tar')
    const output = path.resolve(dir, 'out.tar')
    fs.writeFileSync(
      input,
      Buffer.concat([
        pax([['uid', 'Infinity']]),
        file('a.txt', 'hello'),
        EOA,
      ])
    )
    const written = []
    return create({ file: output }, ['@' + input])
      .then(() => list({ file: output, onentry: e => written.push(e.path) }))
      .then(() => t.strictSame(written, ['a.txt']))
  })

  t.end()
})

t.test('an entry after a lone null block', t => {
  const chunks = [
    file('index.js', 'first\n'),
    Buffer.alloc(512),
    file('index.js', 'second\n'),
  ]
  t.test('is read, with a warning', t =>
    parse(chunks).then(({ entries, warnings }) => {
      matchEntries(t, entries, [
        { path: 'index.js', size: 6 },
        { path: 'index.js', size: 7 },
      ])
      t.strictSame(warnings, [
        ['TAR_BAD_ARCHIVE', 'entry after a lone null block'],
      ])
    }))

  t.test('is an error in strict mode', t =>
    t.rejects(parse(chunks, true), {
      message: 'TAR_BAD_ARCHIVE: entry after a lone null block',
      tarCode: 'TAR_BAD_ARCHIVE',
    }))

  t.end()
})

t.test('a PAX name wins over a GNU long name', t => {
  const link = ent({ path: 'l', type: 'SymbolicLink', linkpath: 'hdr' })
  t.test('PAX path, then GNU long path', t =>
    paths([pax([['path', 'pax']]), longPath('gnu'), file('f')])
      .then(p => t.strictSame(p, ['pax'])))

  t.test('GNU long path, then PAX path', t =>
    paths([longPath('gnu'), pax([['path', 'pax']]), file('f')])
      .then(p => t.strictSame(p, ['pax'])))

  t.test('PAX linkpath, then GNU long linkpath', t =>
    parse([
      pax([['linkpath', 'pax']]),
      longLink('gnu'),
      link,
    ]).then(({ entries }) =>
      matchEntries(t, entries, [{ path: 'l', linkpath: 'pax' }])))

  t.test('GNU long linkpath, then PAX linkpath', t =>
    parse([
      longLink('gnu'),
      pax([['linkpath', 'pax']]),
      link,
    ]).then(({ entries }) =>
      matchEntries(t, entries, [{ path: 'l', linkpath: 'pax' }])))

  t.test('GNU long path with a PAX header that has no path', t =>
    paths([pax([['uid', '7']]), longPath('gnu'), file('f')])
      .then(p => t.strictSame(p, ['gnu'])))

  t.end()
})
