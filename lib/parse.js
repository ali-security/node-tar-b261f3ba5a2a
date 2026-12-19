'use strict'

// this[BUFFER] is the remainder of a chunk if we're waiting for
// the full 512 bytes of a header to come in.  We will Buffer.concat()
// it to the next write(), which is a mem copy, but a small one.
//
// this[QUEUE] is a Yallist of entries that haven't been emitted
// yet this can only get filled up if the user keeps write()ing after
// a write() returns false, or does a write() with more than one entry
//
// We don't buffer chunks, we always parse them and either create an
// entry, or push it into the active entry.  The ReadEntry class knows
// to throw data away if .ignore=true
//
// Shift entry off the buffer when it emits 'end', and emit 'entry' for
// the next one in the list.
//
// At any time, we're pushing body chunks into the entry at WRITEENTRY,
// and waiting for 'end' on the entry at READENTRY
//
// ignored entries get .resume() called on them straight away

const warner = require('./warn-mixin.js')
const Header = require('./header.js')
const EE = require('events')
const Yallist = require('yallist')
const maxMetaEntrySize = 1024 * 1024
const Entry = require('./read-entry.js')
const Pax = require('./pax.js')
const zlib = require('minizlib')
const { kMaxLength } = require('buffer')
const { nextTick } = require('process')

const gzipHeader = Buffer.from([0x1f, 0x8b])
const STATE = Symbol('state')
const WRITEENTRY = Symbol('writeEntry')
const READENTRY = Symbol('readEntry')
const NEXTENTRY = Symbol('nextEntry')
const PROCESSENTRY = Symbol('processEntry')
const EX = Symbol('extendedHeader')
const GEX = Symbol('globalExtendedHeader')
const META = Symbol('meta')
const EMITMETA = Symbol('emitMeta')
const BUFFER = Symbol('buffer')
const QUEUE = Symbol('queue')
const ENDED = Symbol('ended')
const EMITTEDEND = Symbol('emittedEnd')
const EMIT = Symbol('emit')
const UNZIP = Symbol('unzip')
const CONSUMECHUNK = Symbol('consumeChunk')
const CONSUMECHUNKSUB = Symbol('consumeChunkSub')
const CONSUMEBODY = Symbol('consumeBody')
const CONSUMEMETA = Symbol('consumeMeta')
const CONSUMEHEADER = Symbol('consumeHeader')
const CONSUMING = Symbol('consuming')
const BUFFERCONCAT = Symbol('bufferConcat')
const MAYBEEND = Symbol('maybeEnd')
const WRITING = Symbol('writing')
const ABORTED = Symbol('aborted')
const DONE = Symbol('onDone')
const SAW_VALID_ENTRY = Symbol('sawValidEntry')
const SAW_NULL_BLOCK = Symbol('sawNullBlock')
const SAW_EOF = Symbol('sawEOF')
const CLOSESTREAM = Symbol('closeStream')
const MAX_DECOMPRESSION_RATIO = 1000
const COMPRESSEDBYTESREAD = Symbol('compressedBytesRead')
const DECOMPRESSEDBYTESREAD = Symbol('decompressedBytesRead')
const CHECKDECOMPRESSIONRATIO = Symbol('checkDecompressionRatio')
const UNZIPINPUT = Symbol('unzipInput')
const UNZIPEND = Symbol('unzipEnd')
const FEED = Symbol('feed')
const FEEDING = Symbol('feeding')
const ZLIB = Symbol('zlib')
const LIMITOUTPUT = Symbol('limitOutput')
const OUTPUTLIMIT = Symbol('outputLimit')
const CLOGGED = Symbol('clogged')
const STALLED = Symbol('stalled')
const WAITING = Symbol('waiting')
const STASH = Symbol('stash')
const PARSECHUNK = Symbol('parseChunk')
const RESUME = Symbol('resume')
const AWAITING = Symbol('awaiting')

// Compressed input goes to zlib in slices of this size at most. Each write
// to minizlib inflates all of its input at once, before any of the output
// is seen, so a large chunk was inflated in full before the decompression
// ratio was checked. (CVE-2026-140229, CVE-2026-140231)
const UNZIP_SLICE = 16 * 1024

// minizlib keeps the zlib object of Node.js in a private field. Its
// _maxOutputLength (the maxOutputLength option, in Node.js >= 12.19) stops
// one write as soon as it makes more output than that.
const zlibOf = unzip => Object.getOwnPropertySymbols(unzip)
  .map(s => unzip[s])
  .find(v => v && typeof v._maxOutputLength === 'number')

const noop = _ => true

module.exports = warner(class Parser extends EE {
  constructor (opt) {
    opt = opt || {}
    super(opt)

    this.file = opt.file || ''

    // set to boolean false when an entry starts.  1024 bytes of \0
    // is technically a valid tarball, albeit a boring one.
    this[SAW_VALID_ENTRY] = null

    // these BADARCHIVE errors can't be detected early. listen on DONE.
    this.on(DONE, _ => {
      if (this[STATE] === 'begin' || this[SAW_VALID_ENTRY] === false) {
        // either less than 1 block of data, or all entries were invalid.
        // Either way, probably not even a tarball.
        this.warn('TAR_BAD_ARCHIVE', 'Unrecognized archive format')
      }
    })

    if (opt.ondone) {
      this.on(DONE, opt.ondone)
    } else {
      this.on(DONE, _ => {
        this.emit('prefinish')
        this.emit('finish')
        this.emit('end')
      })
    }

    this.strict = !!opt.strict
    this.maxDecompressionRatio = typeof opt.maxDecompressionRatio === 'number'
      ? opt.maxDecompressionRatio
      : MAX_DECOMPRESSION_RATIO
    this.maxMetaEntrySize = opt.maxMetaEntrySize || maxMetaEntrySize
    this.filter = typeof opt.filter === 'function' ? opt.filter : noop
    // Unlike gzip, brotli doesn't have any magic bytes to identify it
    // Users need to explicitly tell us they're extracting a brotli file
    // Or we infer from the file extension
    const isTBR = (opt.file && (
        opt.file.endsWith('.tar.br') || opt.file.endsWith('.tbr')))
    // if it's a tbr file it MIGHT be brotli, but we don't know until
    // we look at it and verify it's not a valid tar file.
    this.brotli = !opt.gzip && opt.brotli !== undefined ? opt.brotli
      : isTBR ? undefined
      : false

    // have to set this so that streams are ok piping into it
    this.writable = true
    this.readable = false

    this[QUEUE] = new Yallist()
    this[BUFFER] = null
    this[READENTRY] = null
    this[WRITEENTRY] = null
    this[STATE] = 'begin'
    this[META] = ''
    this[EX] = null
    this[GEX] = null
    this[ENDED] = false
    this[UNZIP] = null
    this[ABORTED] = false
    this[SAW_NULL_BLOCK] = false
    this[SAW_EOF] = false
    this[COMPRESSEDBYTESREAD] = 0
    this[DECOMPRESSEDBYTESREAD] = 0
    // compressed input that zlib has not read yet
    this[UNZIPINPUT] = []
    this[UNZIPEND] = false
    this[OUTPUTLIMIT] = kMaxLength
    // data that came in while the parser waited for its entries to be read
    this[STASH] = []

    this.on('end', () => this[CLOSESTREAM]())

    if (typeof opt.onwarn === 'function') {
      this.on('warn', opt.onwarn)
    }
    if (typeof opt.onentry === 'function') {
      this.on('entry', opt.onentry)
    }
  }

  [CONSUMEHEADER] (chunk, position) {
    if (this[SAW_VALID_ENTRY] === null) {
      this[SAW_VALID_ENTRY] = false
    }
    let header
    try {
      header = new Header(chunk, position, this[EX], this[GEX])
    } catch (er) {
      return this.warn('TAR_ENTRY_INVALID', er)
    }

    if (header.nullBlock) {
      if (this[SAW_NULL_BLOCK]) {
        this[SAW_EOF] = true
        // ending an archive with no entries.  pointless, but legal.
        if (this[STATE] === 'begin') {
          this[STATE] = 'header'
        }
        this[EMIT]('eof')
      } else {
        this[SAW_NULL_BLOCK] = true
        this[EMIT]('nullBlock')
      }
    } else {
      if (this[SAW_NULL_BLOCK] && header.cksumValid) {
        // Other tar programs stop reading at a lone null block.
        this.warn('TAR_BAD_ARCHIVE', 'entry after a lone null block', {
          header,
        })
      }
      this[SAW_NULL_BLOCK] = false
      if (!header.cksumValid) {
        this.warn('TAR_ENTRY_INVALID', 'checksum failure', { header })
      } else if (!header.path) {
        this.warn('TAR_ENTRY_INVALID', 'path is required', { header })
      } else {
        const type = header.type
        if (/^(Symbolic)?Link$/.test(type) && !header.linkpath) {
          this.warn('TAR_ENTRY_INVALID', 'linkpath required', { header })
        } else if (!/^(Symbolic)?Link$/.test(type) && header.linkpath) {
          this.warn('TAR_ENTRY_INVALID', 'linkpath forbidden', { header })
        } else {
          const entry = this[WRITEENTRY] = new Entry(header, this[EX], this[GEX])

          // we do this for meta & ignored entries as well, because they
          // are still valid tar, or else we wouldn't know to ignore them
          if (!this[SAW_VALID_ENTRY]) {
            if (entry.remain) {
              // this might be the one!
              const onend = () => {
                if (!entry.invalid) {
                  this[SAW_VALID_ENTRY] = true
                }
              }
              entry.on('end', onend)
            } else {
              this[SAW_VALID_ENTRY] = true
            }
          }

          if (entry.meta) {
            if (entry.size > this.maxMetaEntrySize) {
              entry.ignore = true
              this[EMIT]('ignoredEntry', entry)
              this[STATE] = 'ignore'
              entry.resume()
            } else if (entry.size > 0) {
              this[META] = ''
              entry.on('data', c => this[META] += c)
              this[STATE] = 'meta'
            }
          } else {
            this[EX] = null
            entry.ignore = entry.ignore || !this.filter(entry.path, entry)

            if (entry.ignore) {
              // probably valid, just not something we care about
              this[EMIT]('ignoredEntry', entry)
              this[STATE] = entry.remain ? 'ignore' : 'header'
              entry.resume()
            } else {
              if (entry.remain) {
                this[STATE] = 'body'
              } else {
                this[STATE] = 'header'
                entry.end()
              }

              if (!this[READENTRY]) {
                this[QUEUE].push(entry)
                this[NEXTENTRY]()
              } else {
                this[QUEUE].push(entry)
              }
            }
          }
        }
      }
    }
  }

  [CLOSESTREAM] () {
    nextTick(() => this.emit('close'))
  }

  [PROCESSENTRY] (entry) {
    let go = true

    if (!entry) {
      this[READENTRY] = null
      go = false
    } else if (Array.isArray(entry)) {
      this.emit.apply(this, entry)
    } else {
      this[READENTRY] = entry
      this.emit('entry', entry)
      if (!entry.emittedEnd) {
        entry.on('end', _ => this[NEXTENTRY]())
        go = false
      }
    }

    return go
  }

  [NEXTENTRY] () {
    do {} while (this[PROCESSENTRY](this[QUEUE].shift()))

    // read the data that waited for these entries to be read
    this[RESUME]()

    if (!this[QUEUE].length) {
      // At this point, there's nothing in the queue, but we may have an
      // entry which is being consumed (readEntry).
      // If we don't, then we definitely can handle more data.
      // If we do, and either it's flowing, or it has never had any data
      // written to it, then it needs more.
      // The only other possibility is that it has returned false from a
      // write() call, so we wait for the next drain to continue.
      const re = this[READENTRY]
      const drainNow = !re || re.flowing || re.size === re.remain
      if (drainNow) {
        if (!this[WRITING]) {
          this.emit('drain')
        }
      } else {
        re.once('drain', _ => this.emit('drain'))
      }
    }
  }

  [CONSUMEBODY] (chunk, position) {
    // write up to but no  more than writeEntry.blockRemain
    const entry = this[WRITEENTRY]
    const br = entry.blockRemain
    const c = (br >= chunk.length && position === 0) ? chunk
      : chunk.slice(position, position + br)

    entry.write(c)

    if (!entry.blockRemain) {
      this[STATE] = 'header'
      this[WRITEENTRY] = null
      entry.end()
    }

    return c.length
  }

  [CONSUMEMETA] (chunk, position) {
    const entry = this[WRITEENTRY]
    const ret = this[CONSUMEBODY](chunk, position)

    // if we finished, then the entry is reset
    if (!this[WRITEENTRY]) {
      this[EMITMETA](entry)
    }

    return ret
  }

  [EMIT] (ev, data, extra) {
    if (!this[QUEUE].length && !this[READENTRY]) {
      this.emit(ev, data, extra)
    } else {
      this[QUEUE].push([ev, data, extra])
    }
  }

  [EMITMETA] (entry) {
    this[EMIT]('meta', this[META])
    switch (entry.type) {
      case 'ExtendedHeader':
      case 'OldExtendedHeader':
        this[EX] = Pax.parse(this[META], this[EX], false)
        break

      case 'GlobalExtendedHeader':
        this[GEX] = Pax.parse(this[META], this[GEX], true)
        break

      case 'NextFileHasLongPath':
      case 'OldGnuLongPath': {
        const ex = this[EX] || Object.create(null)
        this[EX] = ex
        // a PAX path wins over a GNU long path
        if (ex.path === null || ex.path === undefined) {
          ex.path = this[META].replace(/\0.*/s, '')
        }
        break
      }

      case 'NextFileHasLongLinkpath': {
        const ex = this[EX] || Object.create(null)
        this[EX] = ex
        // a PAX linkpath wins over a GNU long linkpath
        if (ex.linkpath === null || ex.linkpath === undefined) {
          ex.linkpath = this[META].replace(/\0.*/s, '')
        }
        break
      }

      /* istanbul ignore next */
      default: throw new Error('unknown meta: ' + entry.type)
    }
  }

  abort (error) {
    if (this[ABORTED]) {
      return
    }
    if (this[UNZIP]) {
      // fully nerf the decompressor and dispose its underlying binding, so it
      // stops expanding input already handed to it. abort() alone does not
      // stop zlib from finishing decompression of a bomb written in one shot
      // (CVE-2026-59873, backported from node-tar v7.5.20).
      const u = this[UNZIP]
      /* c8 ignore start */
      u.write = () => true
      u.end = () => u
      u.emit = () => false
      /* c8 ignore stop */
      if (u.destroy) {
        u.destroy()
      }
    }
    this[ABORTED] = true
    this.emit('abort', error)
    // always throws, even in non-strict mode
    this.warn('TAR_ABORT', error, { recoverable: false })
  }

  [CHECKDECOMPRESSIONRATIO] (length) {
    this[DECOMPRESSEDBYTESREAD] += length
    const ratio = this[DECOMPRESSEDBYTESREAD] / this[COMPRESSEDBYTESREAD]
    if (ratio > this.maxDecompressionRatio) {
      this.abort(new Error(
        `max decompression ratio exceeded: ${ratio.toFixed(2)} > ${this.maxDecompressionRatio}`,
      ))
      return false
    }
    return true
  }

  // The most output that the next write to zlib can make before the
  // decompression ratio is exceeded.
  [LIMITOUTPUT] () {
    const allowed = Math.floor(this.maxDecompressionRatio *
      this[COMPRESSEDBYTESREAD] - this[DECOMPRESSEDBYTESREAD])
    this[OUTPUTLIMIT] = allowed >= kMaxLength ? kMaxLength
      : Math.max(1, allowed)
    if (this[ZLIB]) {
      this[ZLIB]._maxOutputLength = this[OUTPUTLIMIT]
    }
  }

  // True when entries wait to be read, so no more data is decompressed.
  [CLOGGED] () {
    const re = this[READENTRY]
    return this[QUEUE].length > 0 || this[WAITING]() ||
      !!re && !re.flowing && re.bufferLength > 0
  }

  // True when the parser stops at a header because entries that it made
  // are not read yet. Otherwise one write can make any number of entries,
  // all of them kept in memory until they are read.
  [STALLED] () {
    return this[QUEUE].length > 0 &&
      (this[STATE] === 'begin' || this[STATE] === 'header')
  }

  // True when there is data that waits to be parsed.
  [WAITING] () {
    return !this[SAW_EOF] && (this[STASH].length > 0 ||
      !!this[BUFFER] && this[BUFFER].length >= 512)
  }

  // Give the compressed input to zlib a slice at a time, and only while
  // the entries that it makes are read.
  [FEED] () {
    if (this[FEEDING] || this[CONSUMING]) {
      return
    }
    this[FEEDING] = true
    const input = this[UNZIPINPUT]
    while (!this[ABORTED] && input.length && !this[CLOGGED]()) {
      const chunk = input[0]
      const slice = chunk.length > UNZIP_SLICE ? chunk.slice(0, UNZIP_SLICE)
        : chunk
      if (slice === chunk) {
        input.shift()
      } else {
        input[0] = chunk.slice(UNZIP_SLICE)
      }
      this[COMPRESSEDBYTESREAD] += slice.length
      this[LIMITOUTPUT]()
      this[UNZIP].write(slice)
    }
    if (this[UNZIPEND] && !input.length && !this[ABORTED] &&
        !this[CLOGGED]()) {
      this[UNZIPEND] = false
      this[LIMITOUTPUT]()
      this[UNZIP].end()
    }
    this[FEEDING] = false

    // An entry that is not read, and is the last one, wakes the parser
    // when it is read. If more entries wait, the end of each one does.
    const re = this[READENTRY]
    if (!this[ABORTED] && (input.length || this[UNZIPEND]) && re &&
        !this[QUEUE].length && this[AWAITING] !== re) {
      this[AWAITING] = re
      re.once('drain', () => {
        this[AWAITING] = null
        this[RESUME]()
      })
    }
  }

  // Parse the data that waited, then decompress more.
  [RESUME] () {
    if (this[CONSUMING] || this[FEEDING] || this[ABORTED]) {
      return
    }
    const writing = this[WRITING]
    this[WRITING] = true
    while (!this[ABORTED] && !this[STALLED]() && this[WAITING]()) {
      const buf = this[BUFFER]
      this[PARSECHUNK](buf && buf.length >= 512 ? undefined
        : this[STASH].shift())
    }
    if (this[UNZIP]) {
      this[FEED]()
    }
    this[WRITING] = writing
  }

  write (chunk) {
    if (this[ABORTED]) {
      return
    }

    // first write, might be gzipped
    const needSniff = this[UNZIP] === null ||
      this.brotli === undefined && this[UNZIP] === false
    if (needSniff && chunk) {
      if (this[BUFFER]) {
        chunk = Buffer.concat([this[BUFFER], chunk])
        this[BUFFER] = null
      }
      if (chunk.length < gzipHeader.length) {
        this[BUFFER] = chunk
        return true
      }

      // look for gzip header
      for (let i = 0; this[UNZIP] === null && i < gzipHeader.length; i++) {
        if (chunk[i] !== gzipHeader[i]) {
          this[UNZIP] = false
        }
      }

      const maybeBrotli = this.brotli === undefined
      if (this[UNZIP] === false && maybeBrotli) {
        // read the first header to see if it's a valid tar file. If so,
        // we can safely assume that it's not actually brotli, despite the
        // .tbr or .tar.br file extension.
        // if we ended before getting a full chunk, yes, def brotli
        if (chunk.length < 512) {
          if (this[ENDED]) {
            this.brotli = true
          } else {
            this[BUFFER] = chunk
            return true
          }
        } else {
          // if it's tar, it's pretty reliably not brotli, chances of
          // that happening are astronomical.
          try {
            new Header(chunk.slice(0, 512))
            this.brotli = false
          } catch (_) {
            this.brotli = true
          }
        }
      }

      if (this[UNZIP] === null || (this[UNZIP] === false && this.brotli)) {
        const ended = this[ENDED]
        this[ENDED] = false
        try {
          this[UNZIP] = this[UNZIP] === null
            ? new zlib.Unzip()
            : new zlib.BrotliDecompress()
        } catch (er) {
          // For example, brotli on a Node.js version that does not have it.
          this.abort(er)
          return false
        }
        this[ZLIB] = zlibOf(this[UNZIP])
        this[UNZIP].on('data', chunk => {
          if (this[CHECKDECOMPRESSIONRATIO](chunk.length)) {
            this[CONSUMECHUNK](chunk)
          }
        })
        this[UNZIP].on('error', er => {
          // zlib stopped the write at the output limit: it made more than
          // the decompression ratio allows
          if (er.code === 'ERR_BUFFER_TOO_LARGE' &&
              !this[CHECKDECOMPRESSIONRATIO](this[OUTPUTLIMIT] + 1)) {
            return
          }
          if (!this[ABORTED]) {
            this.abort(er)
          }
        })
        this[UNZIP].on('end', _ => {
          this[ENDED] = true
          this[CONSUMECHUNK]()
        })
        this[UNZIPEND] = ended
      }
    }

    this[WRITING] = true
    if (this[UNZIP]) {
      if (chunk) {
        this[UNZIPINPUT].push(chunk)
      }
      this[FEED]()
    } else {
      this[CONSUMECHUNK](chunk)
    }
    this[WRITING] = false

    // return false if there's a queue, or if the current entry isn't flowing
    const ret =
      this[QUEUE].length ? false :
      this[READENTRY] ? this[READENTRY].flowing :
      true

    // if we have no queue, then that means a clogged READENTRY
    if (!ret && !this[QUEUE].length) {
      this[READENTRY].once('drain', _ => this.emit('drain'))
    }

    return ret
  }

  [BUFFERCONCAT] (c) {
    if (c && !this[ABORTED]) {
      this[BUFFER] = this[BUFFER] ? Buffer.concat([this[BUFFER], c]) : c
    }
  }

  [MAYBEEND] () {
    if (this[ENDED] &&
        !this[EMITTEDEND] &&
        !this[ABORTED] &&
        !this[CONSUMING] &&
        !this[WAITING]()) {
      this[EMITTEDEND] = true
      const entry = this[WRITEENTRY]
      if (entry && entry.blockRemain) {
        // truncated, likely a damaged file
        const have = this[BUFFER] ? this[BUFFER].length : 0
        this.warn('TAR_BAD_ARCHIVE', `Truncated input (needed ${
          entry.blockRemain} more bytes, only ${have} available)`, { entry })
        if (this[BUFFER]) {
          entry.write(this[BUFFER])
        }
        entry.end()
      }
      this[EMIT](DONE)
    }
  }

  [CONSUMECHUNK] (chunk) {
    // While the parser waits for its entries to be read, the data after
    // them waits too, in the order that it came.
    if (chunk && !this[SAW_EOF] &&
        (this[STASH].length || !this[CONSUMING] && this[STALLED]())) {
      this[STASH].push(chunk)
    } else {
      this[PARSECHUNK](chunk)
    }
  }

  [PARSECHUNK] (chunk) {
    // The parser does not read data after the end-of-archive marker.
    if (this[SAW_EOF]) {
      this[BUFFER] = null
      this[STASH].length = 0
      chunk = undefined
    }
    if (this[CONSUMING]) {
      this[BUFFERCONCAT](chunk)
    } else if (!chunk && !this[BUFFER]) {
      this[MAYBEEND]()
    } else {
      this[CONSUMING] = true
      if (this[BUFFER]) {
        this[BUFFERCONCAT](chunk)
        const c = this[BUFFER]
        this[BUFFER] = null
        this[CONSUMECHUNKSUB](c)
      } else {
        this[CONSUMECHUNKSUB](chunk)
      }

      while (this[BUFFER] &&
          this[BUFFER].length >= 512 &&
          !this[ABORTED] &&
          !this[SAW_EOF] &&
          !this[STALLED]()) {
        const c = this[BUFFER]
        this[BUFFER] = null
        this[CONSUMECHUNKSUB](c)
      }
      this[CONSUMING] = false
    }

    if (!this[BUFFER] || this[ENDED]) {
      this[MAYBEEND]()
    }
  }

  [CONSUMECHUNKSUB] (chunk) {
    // we know that we are in CONSUMING mode, so anything written goes into
    // the buffer.  Advance the position and put any remainder in the buffer.
    let position = 0
    const length = chunk.length
    while (position + 512 <= length && !this[ABORTED] && !this[SAW_EOF] &&
        !this[STALLED]()) {
      switch (this[STATE]) {
        case 'begin':
        case 'header':
          this[CONSUMEHEADER](chunk, position)
          position += 512
          break

        case 'ignore':
        case 'body':
          position += this[CONSUMEBODY](chunk, position)
          break

        case 'meta':
          position += this[CONSUMEMETA](chunk, position)
          break

        /* istanbul ignore next */
        default:
          throw new Error('invalid state: ' + this[STATE])
      }
    }

    if (position < length) {
      if (this[BUFFER]) {
        this[BUFFER] = Buffer.concat([chunk.slice(position), this[BUFFER]])
      } else {
        this[BUFFER] = chunk.slice(position)
      }
    }
  }

  end (chunk) {
    if (!this[ABORTED]) {
      if (this[UNZIP]) {
        if (chunk) {
          this[UNZIPINPUT].push(chunk)
        }
        this[UNZIPEND] = true
        this[FEED]()
      } else {
        this[ENDED] = true
        if (this.brotli === undefined) chunk = chunk || Buffer.alloc(0)
        this.write(chunk)
      }
    }
  }
})
