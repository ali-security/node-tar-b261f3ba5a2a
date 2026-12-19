'use strict'
const Header = require('./header.js')
const path = require('path')

const SIMPLE_NUMBER = /^\d+$/

class Pax {
  constructor (obj, global) {
    this.atime = obj.atime || null
    this.charset = obj.charset || null
    this.comment = obj.comment || null
    this.ctime = obj.ctime || null
    this.gid = obj.gid || null
    this.gname = obj.gname || null
    this.linkpath = obj.linkpath || null
    this.mtime = obj.mtime || null
    this.path = obj.path || null
    this.size = obj.size || null
    this.uid = obj.uid || null
    this.uname = obj.uname || null
    this.dev = obj.dev || null
    this.ino = obj.ino || null
    this.nlink = obj.nlink || null
    this.global = global || false
  }

  encode () {
    const body = this.encodeBody()
    if (body === '') {
      return null
    }

    const bodyLen = Buffer.byteLength(body)
    // round up to 512 bytes
    // add 512 for header
    const bufLen = 512 * Math.ceil(1 + bodyLen / 512)
    const buf = Buffer.allocUnsafe(bufLen)

    // 0-fill the header section, it might not hit every field
    for (let i = 0; i < 512; i++) {
      buf[i] = 0
    }

    new Header({
      // XXX split the path
      // then the path should be PaxHeader + basename, but less than 99,
      // prepend with the dirname
      path: ('PaxHeader/' + path.basename(this.path)).slice(0, 99),
      mode: this.mode || 0o644,
      uid: this.uid || null,
      gid: this.gid || null,
      size: bodyLen,
      mtime: this.mtime || null,
      type: this.global ? 'GlobalExtendedHeader' : 'ExtendedHeader',
      linkpath: '',
      uname: this.uname || '',
      gname: this.gname || '',
      devmaj: 0,
      devmin: 0,
      atime: this.atime || null,
      ctime: this.ctime || null,
    }).encode(buf)

    buf.write(body, 512, bodyLen, 'utf8')

    // null pad after the body
    for (let i = bodyLen + 512; i < buf.length; i++) {
      buf[i] = 0
    }

    return buf
  }

  encodeBody () {
    return (
      this.encodeField('path') +
      this.encodeField('ctime') +
      this.encodeField('atime') +
      this.encodeField('dev') +
      this.encodeField('ino') +
      this.encodeField('nlink') +
      this.encodeField('charset') +
      this.encodeField('comment') +
      this.encodeField('gid') +
      this.encodeField('gname') +
      this.encodeField('linkpath') +
      this.encodeField('mtime') +
      this.encodeField('size') +
      this.encodeField('uid') +
      this.encodeField('uname')
    )
  }

  encodeField (field) {
    if (this[field] === null || this[field] === undefined) {
      return ''
    }
    const v = this[field] instanceof Date ? this[field].getTime() / 1000
      : this[field]
    const s = ' ' +
      (field === 'dev' || field === 'ino' || field === 'nlink'
        ? 'SCHILY.' : '') +
      field + '=' + v + '\n'
    const byteLen = Buffer.byteLength(s)
    // the digits includes the length of the digits in ascii base-10
    // so if it's 9 characters, then adding 1 for the 9 makes it 10
    // which makes it 11 chars.
    let digits = Math.floor(Math.log(byteLen) / Math.log(10)) + 1
    if (byteLen + digits >= Math.pow(10, digits)) {
      digits += 1
    }
    const len = digits + byteLen
    return len + s
  }
}

Pax.parse = (string, ex, g) => new Pax(merge(parseKV(string), ex), g)

const merge = (a, b) =>
  b ? Object.keys(a).reduce((s, k) => (s[k] = a[k], s), b) : a

// Each record is "<len> <key>=<value>\n". <len> is the byte length of
// the whole record. A value can contain a newline, so use the length
// to find the end of the record. Stop at the first malformed record.
const parseKV = string => {
  const set = Object.create(null)
  const buf = Buffer.from(string)
  let pos = 0
  while (pos < buf.length) {
    let sp = pos
    while (sp < buf.length && buf[sp] >= 0x30 && buf[sp] <= 0x39) {
      sp++
    }
    if (sp === pos || buf[sp] !== 0x20) {
      break
    }
    const n = Number(buf.toString('ascii', pos, sp))
    const end = pos + n
    if (end <= sp + 1 || end > buf.length || buf[end - 1] !== 0x0a) {
      break
    }
    parseKVLine(set, buf.toString('utf8', sp + 1, end - 1))
    pos = end
  }
  return set
}

const parseKVLine = (set, line) => {
  const kv = line.split('=')
  const k = kv.shift().replace(/^SCHILY\.(dev|ino|nlink)/, '$1')
  if (!k) {
    return set
  }

  const v = kv.join('=').replace(/\0.*/s, '')
  switch (k) {
    case 'path':
    case 'linkpath':
    case 'type':
    case 'charset':
    case 'comment':
    case 'gname':
    case 'uname':
      set[k] = v
      break
    case 'atime':
    case 'mtime':
    case 'ctime': {
      const d = new Date(Number(v) * 1000)
      if (!isNaN(d.getTime())) {
        set[k] = d
      }
      break
    }
    case 'size':
    case 'gid':
    case 'uid':
    case 'dev':
    case 'ino':
    case 'nlink':
    case 'mode': {
      // value must be a string of decimal digits, so no negative
      // sizes (CVE-2026-59874), and no Infinity, exponent or hex
      if (!SIMPLE_NUMBER.test(v.trim())) {
        break
      }
      const s = +v
      if (Number.isSafeInteger(s)) {
        set[k] = s
      }
      break
    }
  }
  return set
}

module.exports = Pax
