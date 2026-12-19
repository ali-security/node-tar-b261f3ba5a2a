'use strict'

// A symlink in the archive must not resolve outside of the extraction
// directory. GHSA-3wwj-8j6r-q339, GHSA-jmj2-9c5q-vw73,
// GHSA-hqgx-p3r3-2cfg, GHSA-4fq2-59rh-c7cw, and their duplicates.
const t = require('tap')
const fs = require('fs')
const { resolve } = require('path')
const extract = require('../lib/extract.js')
const Header = require('../lib/header.js')
const normPath = require('../lib/normalize-windows-path.js')

const isWindows = process.platform === 'win32'

const archive = entries => Buffer.concat([
  ...entries.map(e => {
    const block = Buffer.alloc(512)
    new Header({ mode: 0o755, size: 0, ...e }).encode(block, 0)
    return block
  }),
  Buffer.alloc(1024),
])

const link = (path, linkpath) => ({
  path,
  linkpath,
  type: 'SymbolicLink',
})
const dir = path => ({ path, type: 'Directory' })

const unpack = async (t, entries, sync) => {
  const root = t.testdir({ 'outside.txt': 'outside', cwd: {} })
  const file = resolve(root, 'in.tar')
  const cwd = resolve(root, 'cwd')
  fs.writeFileSync(file, archive(entries))
  const warnings = []
  const opt = {
    file,
    cwd,
    onwarn: (code, message) => {
      warnings.push([code, message])
    },
  }
  if (sync) {
    extract({ ...opt, sync: true })
  } else {
    await extract(opt)
  }
  return { cwd, warnings }
}

const escapes = {
  "'..' after an earlier symlink": [
    [link('s1', '.'), link('esc', 's1/../outside.txt')],
    "linkpath contains '..' after a path portion",
    'esc',
  ],
  "'..' after a later symlink": [
    [link('esc', 'x/y/../outside.txt'), dir('x'), link('x/y', '..')],
    "linkpath contains '..' after a path portion",
    'esc',
  ],
  "'..' after a nested symlink": [
    [dir('a'), link('a/b', '../x'), link('a/esc', 'b/../../outside.txt')],
    "linkpath contains '..' after a path portion",
    'a/esc',
  ],
  "entry path that ends in '/.'": [
    [link('esc/.', '../outside.txt')],
    'linkpath escapes extraction directory',
    'esc',
  ],
  "entry path that ends in '/./'": [
    [link('esc/./', '../outside.txt')],
    'linkpath escapes extraction directory',
    'esc',
  ],
  "nested entry path that ends in '/.'": [
    [dir('a'), link('a/esc/.', '../../outside.txt')],
    'linkpath escapes extraction directory',
    'a/esc',
  ],
  'backslash in a directory name': [
    [dir('A\\B'), link('esc', 'A\\B/../../outside.txt')],
    "linkpath contains '..' after a path portion",
    'esc',
  ],
}

// GHSA-4fq2-59rh-c7cw. On POSIX, each first part is one name. On
// Windows, these targets stay in the directory.
if (!isWindows) {
  Object.assign(escapes, {
    'a name of only dots and backslashes': [
      [dir('a'), link('a/esc', '.\\./../outside.txt')],
      "linkpath contains '..' after a path portion",
      'a/esc',
    ],
    'a name of .. parts and backslashes': [
      [dir('a/b/c'), link('a/b/c/esc', '..\\../../outside.txt')],
      "linkpath contains '..' after a path portion",
      'a/b/c/esc',
    ],
  })
}

for (const sync of [false, true]) {
  t.test(sync ? 'sync' : 'async', t => {
    for (const [name, [entries, message, esc]] of Object.entries(escapes)) {
      t.test(`reject ${name}`, async t => {
        const { cwd, warnings } = await unpack(t, entries, sync)
        t.strictSame(warnings, [['TAR_ENTRY_ERROR', message]])
        t.throws(() => fs.lstatSync(resolve(cwd, esc)), { code: 'ENOENT' },
          'the escaping symlink is not created')
      })
    }

    t.test('allow leading .. that stays in the directory', async t => {
      const { cwd, warnings } = await unpack(t, [
        dir('a'),
        dir('a/b'),
        { path: 'f', type: 'File' },
        link('a/b/l', '../../f'),
        link('a/m', './b/./'),
        link('a/b/n', '../b'),
      ], sync)
      t.strictSame(warnings, [])
      t.equal(normPath(fs.readlinkSync(resolve(cwd, 'a/b/l'))), '../../f')
      t.equal(normPath(fs.readlinkSync(resolve(cwd, 'a/m'))), './b/./')
      t.equal(normPath(fs.readlinkSync(resolve(cwd, 'a/b/n'))), '../b')
      t.equal(
        fs.realpathSync(resolve(cwd, 'a/b/l')),
        fs.realpathSync(resolve(cwd, 'f'))
      )
    })

    t.end()
  })
}
