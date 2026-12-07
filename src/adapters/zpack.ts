import { IDatabase } from '../core/IDatabase';
import fs from 'fs';
const fsp = fs.promises;
import path from 'path';
import zlib from 'zlib';
import { ZPackConfig } from '../core/types';
import { matcher, plainEq, applyOptions, SelectOptions } from '../core/query';

/**
 * ZPack file formats.
 *
 * v2 (written by dbweave 1.1+): an 8-byte header `ZPK2` + version byte, then records
 *   [u32 length][u32 docId][payload: length bytes]
 * payload = [u8 flags][JSON document, deflated when flags & 1]; length 0 = tombstone (deleted).
 * Values keep their JSON types, and a document may be up to 4 GiB.
 * An index footer is a record with docId 0xFFFFFFFF whose payload ends with the record's total size,
 * so the last 4 bytes of a file that ends in a footer locate it.
 *
 * v1 (legacy, no header): [u16 length][u32 docId][fields: u8 keyLen, key, u8 valLen, value]...
 * Values are text. Legacy files are still read and appended to (within v1's limits, which are
 * checked); `vacuum()` rewrites a legacy file as v2.
 */
const MAGIC = Buffer.from('ZPK2');
const HEADER_SIZE = 8;
const FOOTER_ID = 0xffffffff;
const MAX_DOC_ID = FOOTER_ID - 1;

interface ZPackSnapshot { fileSize: bigint; contentEnd: bigint; nextId: number; index: Map<number, bigint>; deleted: Set<number> }

export class ZPackDatabase {
  public filePath: string;
  private fd: fs.promises.FileHandle | null = null;
  private fileSize: bigint = 0n;
  private index: Map<number, bigint> = new Map();
  private deleted: Set<number> = new Set();
  private _nextId: number = 1;
  private _writeQueue: Promise<any> = Promise.resolve();
  private _closed: boolean = false;
  private _autoFlush: boolean;
  private _contentEnd: bigint = 0n;
  private _compression: boolean;
  /** Format of the open file: 2, or 1 for a legacy file. */
  private _format: 1 | 2 = 2;

  constructor(filePath: string, options: { autoFlush?: boolean; compression?: boolean } = {}) {
    if (!filePath || typeof filePath !== 'string') throw new Error("ZPackDatabase: 'filePath' is required.");
    this.filePath = filePath;
    this._autoFlush = options.autoFlush === true;
    this._compression = options.compression === true;
  }

  /** The open file's format version (1 = legacy text values, 2 = typed JSON documents). */
  get format(): 1 | 2 { return this._format; }

  async open(): Promise<void> {
    if (this.fd) return;
    try {
      this.fd = await fsp.open(this.filePath, fs.constants.O_RDWR);
    } catch (err: any) {
      if (err && err.code === 'ENOENT') this.fd = await fsp.open(this.filePath, fs.constants.O_RDWR | fs.constants.O_CREAT);
      else throw err;
    }
    this._closed = false;
    await this._recover();
    this.fileSize = BigInt((await this.fd.stat()).size);
    this.index.clear(); this.deleted.clear();
    if (this.fileSize === 0n) {
      const header = Buffer.alloc(HEADER_SIZE);
      MAGIC.copy(header, 0); header.writeUInt8(2, 4);
      await this.fd.write(header, 0, HEADER_SIZE, 0);
      await this.fd.sync();
      this.fileSize = BigInt(HEADER_SIZE);
      this._format = 2;
    } else {
      const head = Buffer.alloc(HEADER_SIZE);
      const { bytesRead } = await this.fd.read(head, 0, HEADER_SIZE, 0);
      this._format = bytesRead === HEADER_SIZE && head.subarray(0, 4).equals(MAGIC) ? 2 : 1;
      if (this._format === 2 && head.readUInt8(4) !== 2) {
        await this.fd.close(); this.fd = null;
        throw new Error(`ZPack: ${this.filePath} has unsupported format version ${head.readUInt8(4)}`);
      }
    }
    this._contentEnd = this.fileSize;
    this._clean = true;
    const loaded = this._format === 2 ? await this._loadFooterV2() : await this._loadFooterV1();
    if (!loaded) await (this._format === 2 ? this._scanV2() : this._scanV1());
    this._footerCurrent = loaded;
    let maxId = 0;
    for (const id of this.index.keys()) if (id > maxId) maxId = id;
    for (const id of this.deleted) if (id > maxId) maxId = id;
    this._nextId = maxId + 1;
  }

  /** Writes a fresh index footer and closes the file. Errors are thrown, never swallowed. */
  async close(): Promise<void> {
    if (this._closed || !this.fd) return;
    try { await this._enqueue(async () => { if (!this._footerCurrent && this._clean) await this._writeFooter(); }); }
    finally {
      await this.fd?.close();
      this.fd = null;
      this._closed = true;
    }
  }

  /**
   * Rewrites the file with only the live documents, as format v2 (also for a legacy file).
   * `docs` (document id -> document) replaces the file's own live documents when given.
   */
  async vacuum(docs?: Map<number, Record<string, any>>): Promise<void> {
    this._ensureOpen();
    return this._enqueue(async () => {
      this._ensureOpen();
      // vacuum replaces the file a rollback would truncate
      if (this._inTx) throw new Error('ZPack: vacuum is not allowed during a transaction');
      if (!this._clean) throw new Error(`ZPack: ${this.filePath} is not a valid ZPack file (records overrun its end); vacuum refused`);
      // a scratch file only this call owns (created exclusively), never an existing file
      const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.${Math.floor(Math.random() * 1e9)}.vacuum`;
      await (await fsp.open(tempPath, 'wx')).close();
      const tempDb = new ZPackDatabase(tempPath, { autoFlush: false, compression: this._compression });
      try {
        await tempDb.open();
        if (docs) for (const [docId, doc] of docs) await tempDb.insert(doc, docId);
        else for (const docId of this.index.keys()) { const doc = await this._read(docId); if (doc) await tempDb.insert(doc, docId); } // one at a time
        // one footer, synced: the copy is durable before it replaces the file
        await tempDb._enqueue(async () => { await tempDb._writeFooter(); await tempDb.fd!.sync(); });
        await tempDb.abort();
      } catch (e) {
        await tempDb.close().catch(() => {});
        await fsp.unlink(tempPath).catch(() => {});
        throw e;
      }
      await this.fd!.close();
      this.fd = null;
      await fsp.rename(tempPath, this.filePath);
      await this._syncDir();
      await this.open();
    });
  }

  /** Closes the file without writing anything (after a failed open by a caller). */
  async abort(): Promise<void> {
    const fd = this.fd;
    this.fd = null; this._closed = true;
    await fd?.close();
  }

  async insert(document: Record<string, any>, docId?: number): Promise<number> {
    this._ensureOpen();
    return this._enqueue(async () => {
      this._ensureWritable();
      const id = this._checkId(docId ?? this._nextId);
      const offset = await this._append(this._encode(document, id));
      this._take(id);
      this.index.set(id, offset);
      this.deleted.delete(id);
      await this._flushAfterWrite();
      return id;
    });
  }

  async insertBatch(documents: Record<string, any>[]): Promise<number[]> {
    this._ensureOpen();
    if (!Array.isArray(documents) || documents.length === 0) return [];
    return this._enqueue(async () => {
      this._ensureWritable();
      const payloads: Buffer[] = [], ids: number[] = [];
      documents.forEach((doc, i) => { const id = this._checkId(this._nextId + i); ids.push(id); payloads.push(this._encode(doc, id)); });
      let cur = await this._append(Buffer.concat(payloads));
      payloads.forEach((p, i) => { this._take(ids[i]); this.index.set(ids[i], cur); this.deleted.delete(ids[i]); cur += BigInt(p.length); });
      await this._flushAfterWrite();
      return ids;
    });
  }

  async delete(docId: number): Promise<void> {
    this._ensureOpen();
    await this._enqueue(async () => {
      this._ensureWritable();
      await this._append(this._format === 2 ? this._recordV2(docId, null) : this._tombV1(docId));
      this.index.delete(docId);
      this.deleted.add(docId);
      await this._flushAfterWrite();
    });
  }

  async get(docId: number): Promise<Record<string, any> | null> {
    this._ensureOpen();
    return this._read(docId);
  }

  keys(): number[] { return Array.from(this.index.keys()); }

  // ---------- transactions ----------

  /** Undo marker: while it exists, the file's committed length is the number it holds. */
  private get _txPath(): string { return this.filePath + '.tx'; }
  private _inTx = false;
  private _staleMarker = false;

  /**
   * Starts a transaction. Every write (footer included) appends at fileSize, so truncating to the
   * length recorded here undoes it. The length is synced to disk first, so a crash before commit
   * is rolled back on the next open.
   */
  begin(): Promise<ZPackSnapshot> {
    return this._enqueue(async () => {
      this._ensureOpen();
      const fh = await fsp.open(this._txPath, 'w');
      try { await fh.writeFile(String(this.fileSize)); await fh.sync(); } finally { await fh.close(); }
      try { await this._syncDir(); } // the marker's directory entry is durable before any data write
      catch (e) { await this._dropMarker().catch(() => {}); throw e; } // never leave a marker that later writes do not honor
      this._inTx = true;
      return {
        fileSize: this.fileSize, contentEnd: this._contentEnd, nextId: this._nextId,
        index: new Map(this.index), deleted: new Set(this.deleted),
      };
    });
  }

  /** Makes the transaction's writes durable (with a current footer), then drops the undo marker. */
  commit(): Promise<void> {
    return this._enqueue(async () => {
      await this._writeFooter();
      await this.fd!.sync();
      await this._dropMarker();
    });
  }

  rollback(s: ZPackSnapshot): Promise<void> {
    return this._enqueue(async () => {
      await this.fd!.truncate(Number(s.fileSize));
      await this.fd!.sync();
      this.fileSize = s.fileSize; this._contentEnd = s.contentEnd; this._nextId = s.nextId;
      this._footerCurrent = false;
      this.index = new Map(s.index); this.deleted = new Set(s.deleted);
      await this._dropMarker();
    });
  }

  /**
   * Removes the undo marker. If that fails, the instance refuses writes: a stale marker would make
   * the next open truncate rows written after it.
   */
  private async _dropMarker(): Promise<void> {
    try { await fsp.unlink(this._txPath); }
    catch (e: any) { if (e.code !== 'ENOENT') { this._staleMarker = true; throw e; } }
    await this._syncDir();
    this._inTx = false;
  }

  /**
   * Syncs the directory so the marker's creation or removal survives a crash. Where directories
   * cannot be synced (e.g. Windows) this is skipped, and crash safety is only as good as the OS's.
   */
  private async _syncDir(): Promise<void> {
    let d: fs.promises.FileHandle | undefined;
    try { d = await fsp.open(path.dirname(this.filePath), 'r'); await d.sync(); }
    catch (e: any) { if (!['EISDIR', 'EPERM', 'EINVAL', 'EBADF', 'EACCES'].includes(e.code)) throw e; }
    finally { await d?.close(); }
  }

  /** After a crash inside a transaction: cut the file back to its committed length. */
  private async _recover(): Promise<void> {
    let raw: string;
    try { raw = await fsp.readFile(this._txPath, 'utf8'); } catch (e: any) { if (e.code === 'ENOENT') return; throw e; }
    const len = /^\d+$/.test(raw) ? BigInt(raw) : null;
    if (len !== null && len < BigInt((await this.fd!.stat()).size)) { await this.fd!.truncate(Number(len)); await this.fd!.sync(); }
    await fsp.unlink(this._txPath);
  }

  // ---------- internals ----------

  /** Writes are refused on a file whose legacy scan did not reach its end: nothing is appended to it. */
  private _ensureWritable(): void {
    this._ensureOpen();
    if (!this._clean) throw new Error(`ZPack: ${this.filePath} is not a valid ZPack file (records overrun its end); it is read-only`);
  }

  private _ensureOpen(): void {
    if (this._closed) throw new Error('ZPackDatabase: the file is closed.');
    if (!this.fd) throw new Error("ZPackDatabase: call 'open()' first.");
    if (this._staleMarker) throw new Error(`ZPackDatabase: could not remove ${this._txPath}; remove it and reopen`);
  }

  private _enqueue<T>(taskFn: () => Promise<T>): Promise<T> {
    const run = this._writeQueue.then(taskFn, taskFn);
    this._writeQueue = run.catch(() => {});
    return run;
  }

  private _checkId(id: number): number {
    if (!Number.isInteger(id) || id < 1 || id > MAX_DOC_ID) throw new Error(`ZPack: document id ${id} is out of range (1..${MAX_DOC_ID})`);
    return id;
  }

  private _take(id: number): void { if (id >= this._nextId) this._nextId = id + 1; }

  /**
   * autoFlush: the write is already saved when the footer is written, so a footer failure must not
   * report the write as failed. The footer is retried by the next write and by close() (which throws);
   * until then a reopen rebuilds the index by scanning.
   */
  private async _flushAfterWrite(): Promise<void> {
    if (!this._autoFlush) return;
    try { await this._writeFooter(); } catch { /* retried by the next write and by close(); a scan recovers */ }
  }

  /** Writes all of buf at pos (a short write is continued, never recorded as complete). */
  private async _writeAll(buf: Buffer, pos: bigint): Promise<void> {
    let done = 0;
    while (done < buf.length) {
      const { bytesWritten } = await this.fd!.write(buf, done, buf.length - done, Number(pos) + done);
      if (bytesWritten <= 0) throw new Error('ZPack: write made no progress');
      done += bytesWritten;
    }
  }

  /** True while the file ends in a footer that matches the index (close then writes nothing). */
  private _footerCurrent = false;

  private async _append(buf: Buffer): Promise<bigint> {
    this._footerCurrent = false;
    const offset = this.fileSize;
    try { await this._writeAll(buf, offset); }
    catch (e) { await this.fd!.truncate(Number(offset)).catch(() => {}); throw e; } // no torn record left behind
    this.fileSize = offset + BigInt(buf.length);
    this._contentEnd = this.fileSize;
    return offset;
  }

  private _encode(document: Record<string, any>, id: number): Buffer {
    if (document === null || typeof document !== 'object' || Array.isArray(document)) throw new Error('ZPack: a document must be a plain object');
    return this._format === 2 ? this._recordV2(id, document) : this._encodeV1(document, id);
  }

  /** A v2 record; `doc` null is a tombstone. */
  private _recordV2(id: number, doc: Record<string, any> | null): Buffer {
    let body: Buffer = Buffer.alloc(0);
    if (doc !== null) {
      const json = Buffer.from(JSON.stringify(doc), 'utf8');
      const packed = this._compression ? zlib.deflateSync(json) : json;
      body = Buffer.concat([Buffer.from([this._compression ? 1 : 0]), packed]);
    }
    if (body.length > 0xffffffff) throw new Error('ZPack: a document is larger than 4 GiB');
    const head = Buffer.alloc(8);
    head.writeUInt32LE(body.length, 0); head.writeUInt32LE(id, 4);
    return Buffer.concat([head, body]);
  }

  private async _read(docId: number): Promise<Record<string, any> | null> {
    const offset = this.index.get(docId);
    if (offset === undefined) return null;
    return this._format === 2 ? this._readV2(offset) : this._readV1(offset);
  }

  private async _readV2(offset: bigint): Promise<Record<string, any> | null> {
    const head = Buffer.alloc(8);
    if ((await this.fd!.read(head, 0, 8, Number(offset))).bytesRead !== 8) return null;
    const len = head.readUInt32LE(0);
    if (len === 0) return null;
    const body = Buffer.alloc(len);
    if ((await this.fd!.read(body, 0, len, Number(offset) + 8)).bytesRead !== len) return null;
    const data = body.readUInt8(0) & 1 ? zlib.inflateSync(body.subarray(1)) : body.subarray(1);
    return JSON.parse(data.toString('utf8'));
  }

  private async _writeFooter(): Promise<void> {
    if (this._format === 1) return this._writeFooterV1();
    const entries = Array.from(this.index.entries());
    const payload = Buffer.alloc(9 + entries.length * 12 + 4);
    MAGIC.copy(payload, 0); payload.writeUInt8(2, 4); payload.writeUInt32LE(entries.length, 5);
    let p = 9;
    for (const [id, off] of entries) {
      payload.writeUInt32LE(id, p); payload.writeUInt32LE(Number(off & 0xffffffffn), p + 4); payload.writeUInt32LE(Number(off >> 32n), p + 8);
      p += 12;
    }
    payload.writeUInt32LE(8 + payload.length, p); // the record's total size: locates it from the file's end
    const head = Buffer.alloc(8);
    head.writeUInt32LE(payload.length, 0); head.writeUInt32LE(FOOTER_ID, 4);
    const offset = this.fileSize;
    try { await this._writeAll(Buffer.concat([head, payload]), offset); }
    catch (e) { await this.fd!.truncate(Number(offset)).catch(() => {}); throw e; }
    this.fileSize = offset + BigInt(8 + payload.length);
    this._contentEnd = offset;
    this._footerCurrent = true;
  }

  private async _loadFooterV2(): Promise<boolean> {
    const min = 8 + 9 + 4;
    if (this.fileSize < BigInt(HEADER_SIZE + min)) return false;
    const t = Buffer.alloc(4);
    await this.fd!.read(t, 0, 4, Number(this.fileSize - 4n));
    const total = BigInt(t.readUInt32LE(0));
    if (total < BigInt(min) || total > this.fileSize - BigInt(HEADER_SIZE)) return false;
    const start = this.fileSize - total;
    const rec = Buffer.alloc(Number(total));
    await this.fd!.read(rec, 0, rec.length, Number(start));
    if (rec.readUInt32LE(0) !== rec.length - 8 || rec.readUInt32LE(4) !== FOOTER_ID) return false;
    const payload = rec.subarray(8);
    if (!payload.subarray(0, 4).equals(MAGIC) || payload.readUInt8(4) !== 2) return false;
    const count = payload.readUInt32LE(5);
    if (9 + count * 12 + 4 !== payload.length) return false;
    for (let i = 0, p = 9; i < count; i++, p += 12) {
      this.index.set(payload.readUInt32LE(p), BigInt(payload.readUInt32LE(p + 4)) + (BigInt(payload.readUInt32LE(p + 8)) << 32n));
    }
    this._contentEnd = start;
    return true;
  }

  /** Rebuilds the index by reading every record; a torn record at the end (crash mid-write) is cut off. */
  private async _scanV2(): Promise<void> {
    let offset = BigInt(HEADER_SIZE);
    const head = Buffer.alloc(8);
    while (offset + 8n <= this.fileSize) {
      if ((await this.fd!.read(head, 0, 8, Number(offset))).bytesRead < 8) break;
      const len = BigInt(head.readUInt32LE(0)), id = head.readUInt32LE(4);
      if (offset + 8n + len > this.fileSize) break;
      if (id !== FOOTER_ID) {
        if (len === 0n) { this.index.delete(id); this.deleted.add(id); }
        else { this.index.set(id, offset); this.deleted.delete(id); }
      }
      offset += 8n + len;
    }
    if (offset < this.fileSize) {
      await this.fd!.truncate(Number(offset));
      this.fileSize = offset;
    }
    this._contentEnd = this.fileSize;
  }

  // ---------- legacy format v1 ----------

  /** Values are stored as text; key, value and record sizes are checked against v1's limits. */
  private _encodeV1(document: Record<string, any>, id: number): Buffer {
    const fields: Buffer[] = [];
    for (const [key, value] of Object.entries(document)) {
      if (value == null) continue;
      const k = Buffer.from(String(key), 'utf8');
      const v = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
      if (k.length > 255 || v.length > 255) throw new Error(`ZPack: field "${key}" is too long for a legacy (v1) file (255 bytes); run vacuum() to upgrade the file`);
      const f = Buffer.alloc(2 + k.length + v.length);
      f.writeUInt8(k.length, 0); k.copy(f, 1); f.writeUInt8(v.length, 1 + k.length); v.copy(f, 2 + k.length);
      fields.push(f);
    }
    const size = 4 + fields.reduce((s, b) => s + b.length, 0);
    if (size > 0xffff) throw new Error('ZPack: a document is too large for a legacy (v1) file (64 KiB); run vacuum() to upgrade the file');
    if (size === 4) throw new Error('ZPack: a legacy (v1) file cannot store an empty document; run vacuum() to upgrade the file');
    const buf = Buffer.alloc(2 + size);
    buf.writeUInt16LE(size, 0); buf.writeUInt32LE(id, 2);
    let o = 6;
    for (const f of fields) { f.copy(buf, o); o += f.length; }
    return buf;
  }

  private _tombV1(docId: number): Buffer {
    const buf = Buffer.alloc(6);
    buf.writeUInt16LE(4, 0); buf.writeUInt32LE(docId, 2);
    return buf;
  }

  private async _readV1(offset: bigint): Promise<Record<string, any> | null> {
    const header = Buffer.alloc(2);
    if ((await this.fd!.read(header, 0, 2, Number(offset))).bytesRead !== 2) return null;
    const end = 2 + header.readUInt16LE(0);
    const buf = Buffer.alloc(end);
    if ((await this.fd!.read(buf, 0, end, Number(offset))).bytesRead !== end) return null;
    if (end > 6) {
      // legacy compressed records hold deflated JSON
      try { return JSON.parse(zlib.inflateSync(buf.subarray(6)).toString()); } catch { /* a field record */ }
    }
    let p = 6; const obj: Record<string, any> = {};
    while (p < end) {
      const klen = buf.readUInt8(p); p += 1;
      if (p + klen > end) break;
      const key = buf.toString('utf8', p, p + klen); p += klen;
      if (p + 1 > end) break;
      const vlen = buf.readUInt8(p); p += 1;
      if (p + vlen > end) break;
      obj[key] = buf.toString('utf8', p, p + vlen); p += vlen;
    }
    return obj;
  }

  private async _writeFooterV1(): Promise<void> {
    const entries = Array.from(this.index.entries());
    const footerSize = 9 + entries.length * 12;
    const footer = Buffer.alloc(footerSize + 4);
    footer.write('ZPCK', 0, 'utf8'); footer.writeUInt8(1, 4); footer.writeUInt32LE(entries.length, 5);
    let p = 9;
    for (const [id, off] of entries) {
      footer.writeUInt32LE(id, p); footer.writeUInt32LE(Number(off & 0xffffffffn), p + 4); footer.writeUInt32LE(Number(off >> 32n), p + 8);
      p += 12;
    }
    footer.writeUInt32LE(footerSize, p);
    const offset = this.fileSize;
    try { await this._writeAll(footer, offset); }
    catch (e) { await this.fd!.truncate(Number(offset)).catch(() => {}); throw e; }
    this._contentEnd = offset;
    this.fileSize = offset + BigInt(footer.length);
    this._footerCurrent = true;
  }

  private async _loadFooterV1(): Promise<boolean> {
    if (this.fileSize < 13n) return false;
    const sizeBuf = Buffer.alloc(4);
    await this.fd!.read(sizeBuf, 0, 4, Number(this.fileSize - 4n));
    const footerSize = sizeBuf.readUInt32LE(0);
    if (footerSize < 9 || BigInt(footerSize) + 4n > this.fileSize) return false;
    const footerStart = this.fileSize - 4n - BigInt(footerSize);
    const footer = Buffer.alloc(footerSize);
    await this.fd!.read(footer, 0, footerSize, Number(footerStart));
    if (footer.toString('utf8', 0, 4) !== 'ZPCK' || footer.readUInt8(4) !== 1) return false;
    const count = footer.readUInt32LE(5);
    if (9 + count * 12 !== footerSize) return false;
    for (let i = 0, p = 9; i < count; i++, p += 12) {
      this.index.set(footer.readUInt32LE(p), (BigInt(footer.readUInt32LE(p + 8)) << 32n) + BigInt(footer.readUInt32LE(p + 4)));
    }
    this._contentEnd = footerStart;
    return true;
  }

  /**
   * Rebuilds a legacy file's index. Stops at a record that overruns the file; footers (`ZPCK`, left by
   * earlier closes or autoFlush) are skipped. `_clean` records whether every byte parsed.
   */
  private async _scanV1(): Promise<void> {
    let offset = 0n; const headerBuf = Buffer.alloc(6);
    while (offset < this.fileSize) {
      if (offset + 13n <= this.fileSize) {
        const tag = Buffer.alloc(9);
        await this.fd!.read(tag, 0, 9, Number(offset));
        if (tag.toString('latin1', 0, 4) === 'ZPCK' && tag.readUInt8(4) === 1) {
          const body = 9n + BigInt(tag.readUInt32LE(5)) * 12n;
          if (offset + body + 4n <= this.fileSize) {
            // a real footer ends with its own size; anything else is parsed as an ordinary record
            const t = Buffer.alloc(4);
            await this.fd!.read(t, 0, 4, Number(offset + body));
            if (BigInt(t.readUInt32LE(0)) === body) { offset += body + 4n; continue; }
          }
        }
      }
      if (offset + 6n > this.fileSize) break;
      if ((await this.fd!.read(headerBuf, 0, 6, Number(offset))).bytesRead < 6) break;
      const payloadSize = headerBuf.readUInt16LE(0);
      const docId = headerBuf.readUInt32LE(2);
      if (payloadSize < 4 || offset + BigInt(2 + payloadSize) > this.fileSize) break;
      if (payloadSize === 4) { this.index.delete(docId); this.deleted.add(docId); }
      else { this.index.set(docId, offset); this.deleted.delete(docId); }
      offset += BigInt(2 + payloadSize);
    }
    this._clean = offset === this.fileSize;
  }

  /** False when a legacy scan stopped before the end of the file (corrupt, or not a ZPack file). */
  private _clean = true;
}

/**
 * ZPackAdapter: the IDatabase implementation over a ZPack file.
 *
 * Each row is one document `{ t: table, i: rowId, d: row }` (legacy files: flat text fields with
 * `t` and `_id`). Updates rewrite the row's document under the same document id, so the file
 * never holds two live versions of a row.
 */
interface Loc { table: string; id: number; row: Record<string, any> }
const RETRY = Symbol('retry');

export class ZPackAdapter extends IDatabase {
  private db: ZPackDatabase;
  private initPromise: Promise<void>;
  private tableMaxId: Map<string, number> = new Map();
  /** table -> row id -> document id in the file */
  private keyIndex: Map<string, Map<number, number>> = new Map();
  private rowCache: Map<string, Map<number, any>> = new Map();
  private secondary: Map<string, Map<string, Map<string, Set<number>>>> = new Map();
  /** table -> field -> rows whose value the index cannot hold (arrays, objects): always candidates */
  private unindexed: Map<string, Map<string, Set<number>>> = new Map();
  private indexedFields: Map<string, Set<string>> = new Map();
  private _isClosing: boolean = false;
  private _executing: Promise<any> = Promise.resolve();

  constructor(config: ZPackConfig) {
    super();
    this.db = new ZPackDatabase(config.path, { autoFlush: !!config.autoFlush, compression: !!config.compression });
    for (const [table, fields] of Object.entries(config.indexFields ?? {})) this.indexedFields.set(table, new Set(fields));
    this.initPromise = this._init();
    this.initPromise.catch(() => {}); // reported by every operation instead
  }

  /**
   * Writes go to the file, guarded by a synced undo marker: rollback (or the next open after a crash)
   * truncates them away and restores the indexes. Other operations wait; use `tx` inside, never `db`.
   */
  async transaction<R>(fn: (tx: IDatabase) => Promise<R>): Promise<R> {
    let tx!: this;
    const res = await this.exclusive('_executing', async () => {
      await this.initPromise;
      // snapshot first: if it fails, no undo marker exists yet
      const state = structuredClone({ tableMaxId: this.tableMaxId, keyIndex: this.keyIndex, rowCache: this.rowCache, secondary: this.secondary, unindexed: this.unindexed });
      const file = await this.db.begin();
      tx = this.txView({ _executing: Promise.resolve() });
      return this.runTx(tx, fn, () => this.db.commit(), async () => {
        try { await this.db.rollback(file); }
        finally { Object.assign(this, state); } // the caches match the restored file even if cleanup failed
      });
    });
    await this.afterCommit(tx);
    return res;
  }

  /** The file's format version: 2, or 1 for a legacy file (upgrade it with `vacuum()`). */
  async format(): Promise<1 | 2> { await this.initPromise; return this.db.format; }

  private async _init(): Promise<void> {
    await this.db.open();
    try { await this._load(); }
    catch (e) { await this.db.abort().catch(() => {}); throw e; } // release the handle; the error stays for callers
  }

  private async _load(): Promise<void> {
    for (const docId of this.db.keys()) {
      const loc = ZPackAdapter._parse(await this.db.get(docId));
      if (!loc) continue;
      this._table(loc.table);
      this.keyIndex.get(loc.table)!.set(loc.id, docId);
      if (loc.id > (this.tableMaxId.get(loc.table) || 0)) this.tableMaxId.set(loc.table, loc.id);
      this._updateSecondaryIndex(loc.table, loc.id, loc.row);
    }
  }

  /** A stored document as table, row id and row (with `_id`); null for anything else. */
  private static _parse(doc: Record<string, any> | null): Loc | null {
    if (!doc || typeof doc.t !== 'string') return null;
    if ('_id' in doc) { // legacy flat document
      const id = Number(doc._id);
      if (!Number.isSafeInteger(id)) return null;
      const { t, _id, ...rest } = doc;
      return { table: t, id, row: { _id: id, ...rest } };
    }
    if (!Number.isSafeInteger(doc.i) || doc.d === null || typeof doc.d !== 'object') return null;
    return { table: doc.t, id: doc.i, row: { _id: doc.i, ...doc.d } };
  }

  /** The document stored for a row (legacy files: the flat text shape they always used). */
  private _doc(table: string, id: number, row: Record<string, any>): Record<string, any> {
    const { _id, ...data } = row;
    if (this.db.format === 1) {
      const { t: _ignored, ...rest } = data; // a field named t cannot be stored in a legacy file
      return { t: table, _id: String(id), ...rest };
    }
    return { t: table, i: id, d: data };
  }

  /** A row as it reads back from the file: JSON types (Dates as ISO text, undefined left out). */
  private _norm(row: Record<string, any>): Record<string, any> {
    const r = JSON.parse(JSON.stringify(row));
    if (this.db.format === 1) { // legacy files hold text
      for (const k of Object.keys(r)) {
        if (k === '_id') continue;
        if (r[k] == null) delete r[k];
        else if (typeof r[k] !== 'string') r[k] = JSON.stringify(r[k]);
      }
    }
    return r;
  }

  private async _execute<T>(fn: () => Promise<T>): Promise<T> {
    if (this._isClosing) throw new Error('ZPack: the adapter is closing.');
    const next = this._executing.then(async () => {
      await this.initPromise;
      return fn();
    });
    this._executing = next.catch(() => {});
    return next;
  }

  private _table(table: string): void {
    if (!this.tableMaxId.has(table)) {
      this.tableMaxId.set(table, 0);
      this.keyIndex.set(table, new Map());
      this.rowCache.set(table, new Map());
      this.secondary.set(table, new Map());
    }
  }

  async ensureTable(table: string): Promise<void> { this._table(table); }

  private async _rowAt(table: string, id: number): Promise<Record<string, any> | null> {
    const cached = this.rowCache.get(table)!.get(id);
    if (cached) return cached;
    const docId = this.keyIndex.get(table)!.get(id);
    if (docId === undefined) return null;
    const loc = ZPackAdapter._parse(await this.db.get(docId));
    if (!loc) return null;
    this.rowCache.get(table)!.set(id, loc.row);
    return loc.row;
  }

  /** Matching rows (copies). An equality on an indexed field reads only its candidates. */
  private async _rawSelect(table: string, where: Record<string, any> | null = null): Promise<any[]> {
    this._table(table);
    const m = matcher(where);
    let ids: Iterable<number> = [...this.keyIndex.get(table)!.keys()];
    if (where && Object.keys(where).length === 1) {
      const field = Object.keys(where)[0];
      const value = plainEq(where, field);
      const index = ZPackAdapter._indexable(value) ? this.secondary.get(table)?.get(field) : undefined;
      if (index) ids = [...(index.get(ZPackAdapter._ixk(value)) ?? []), ...(this.unindexed.get(table)?.get(field) ?? [])];
    }
    const out: any[] = [];
    for (const id of ids) {
      const row = await this._rowAt(table, id);
      if (row && m(row)) out.push(structuredClone(row)); // same predicate as a scan
    }
    return out;
  }

  /** Values an index can hold: strings, finite numbers, booleans and Dates. Rows with others are not indexed. */
  private static _indexable(v: any): boolean {
    return typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || v instanceof Date;
  }

  /** Index key of a value: Dates as ISO text, as they are stored and as the matcher compares them. */
  private static _ixk(v: any): string { return v instanceof Date ? v.toISOString() : String(v); }

  private _updateSecondaryIndex(table: string, id: number, data: any, oldData: any = null): void {
    const fields = this.indexedFields.get(table);
    if (!fields) return;
    const tableIndex = this.secondary.get(table)!;
    for (const field of fields) {
      if (!tableIndex.has(field)) tableIndex.set(field, new Map());
      const fieldMap = tableIndex.get(field)!;
      // null/missing is never indexed, so the text 'null' only finds rows that hold it
      if (!this.unindexed.has(table)) this.unindexed.set(table, new Map());
      const ui = this.unindexed.get(table)!;
      if (!ui.has(field)) ui.set(field, new Set());
      if (oldData && ZPackAdapter._indexable(oldData[field])) fieldMap.get(ZPackAdapter._ixk(oldData[field]))?.delete(id);
      ui.get(field)!.delete(id);
      if (data[field] != null && !ZPackAdapter._indexable(data[field])) ui.get(field)!.add(id);
      if (ZPackAdapter._indexable(data[field])) {
        const key = ZPackAdapter._ixk(data[field]);
        if (!fieldMap.has(key)) fieldMap.set(key, new Set());
        fieldMap.get(key)!.add(id);
      }
    }
  }

  /** Writes a new row; returns it as stored. */
  private async _put(table: string, data: Record<string, any>): Promise<Record<string, any>> {
    this._table(table);
    const id = (this.tableMaxId.get(table) || 0) + 1;
    const row = this._norm({ ...data, _id: id });
    const docId = await this.db.insert(this._doc(table, id, row));
    this.tableMaxId.set(table, id);
    this.keyIndex.get(table)!.set(id, docId);
    this.rowCache.get(table)!.set(id, row);
    this._updateSecondaryIndex(table, id, row);
    return row;
  }

  /** Rewrites an existing row under its document id. */
  private async _replace(table: string, old: Record<string, any>, next: Record<string, any>): Promise<void> {
    const id = Number(old._id);
    const row = this._norm({ ...next, _id: id });
    await this.db.insert(this._doc(table, id, row), this.keyIndex.get(table)!.get(id));
    this.rowCache.get(table)!.set(id, row);
    this._updateSecondaryIndex(table, id, row, old);
  }

  // ---------- public API ----------

  async select<T = any>(table: string, where: Record<string, any> | null = null, options?: SelectOptions): Promise<T[]> {
    return this._execute(async () => applyOptions(await this._rawSelect(table, where), options) as T[]);
  }

  async selectOne<T = any>(table: string, where: Record<string, any> | null = null, options?: SelectOptions): Promise<T | null> {
    const res = await this.select<T>(table, where, { ...options, limit: 1 });
    return res[0] ?? null;
  }

  async count(table: string, where: Record<string, any> | null = null): Promise<number> {
    return this._execute(async () => {
      if (!where || !Object.keys(where).some(k => where[k] !== undefined)) { this._table(table); return this.keyIndex.get(table)!.size; }
      return (await this._rawSelect(table, where)).length;
    });
  }

  async insert(table: string, data: Record<string, any>): Promise<number> {
    return this._insert(table, data, null) as Promise<number>;
  }

  async update(table: string, data: Record<string, any>, where: Record<string, any>): Promise<number> {
    return this._update(table, data, where, false) as Promise<number>;
  }

  /** `absent`: write only if no row matches it (else RETRY); checked in the same queued step. */
  private async _insert(table: string, data: Record<string, any>, absent: Record<string, any> | null): Promise<number | typeof RETRY> {
    await this.runHooks('beforeInsert', table, data);
    const row = await this._execute(async () => {
      if (absent && (await this._rawSelect(table, absent)).length) return RETRY;
      return this._put(table, data);
    });
    if (row === RETRY) return RETRY;
    await this.runHooks('afterInsert', table, structuredClone(row));
    return row._id;
  }

  /** `present`: when nothing matches, write nothing and return RETRY. */
  private async _update(table: string, data: Record<string, any>, where: Record<string, any>, present: boolean): Promise<number | typeof RETRY> {
    await this.runHooks('beforeUpdate', table, { data, where });
    const affected = await this._execute(async () => {
      const rows = await this._rawSelect(table, where);
      if (present && !rows.length) return RETRY;
      for (const row of rows) await this._replace(table, row, { ...row, ...data });
      return rows.length;
    });
    if (affected === RETRY) return RETRY;
    await this.runHooks('afterUpdate', table, { affected });
    return affected;
  }

  async delete(table: string, where: Record<string, any>): Promise<number> {
    await this.runHooks('beforeDelete', table, where);
    const affected = await this._execute(async () => {
      const rows = await this._rawSelect(table, where);
      for (const row of rows) {
        const id = Number(row._id);
        const docId = this.keyIndex.get(table)!.get(id);
        if (docId === undefined) continue;
        await this.db.delete(docId);
        this.keyIndex.get(table)!.delete(id);
        this.rowCache.get(table)!.delete(id);
        this._updateSecondaryIndex(table, id, {}, row);
      }
      return rows.length;
    });
    await this.runHooks('afterDelete', table, { affected });
    return affected;
  }

  /**
   * Upsert with the same hooks and results as every other adapter (update count, or the new id).
   * The insert-or-update decision is re-checked in the queued step that writes, so concurrent
   * set() calls for one key never insert twice. Hooks run outside the queue (they may use the db).
   */
  async set(table: string, data: Record<string, any>, where: Record<string, any>): Promise<any> {
    for (;;) {
      const ex = await this.selectOne(table, where);
      const res = ex ? await this._update(table, data, where, true) : await this._insert(table, { ...where, ...data }, where);
      if (res !== RETRY) return res;
    }
  }

  async bulkInsert(table: string, dataArray: Record<string, any>[]): Promise<number> {
    if (!dataArray.length) return 0;
    await this.prepareBulk(table, dataArray);
    const rows = await this._execute(async () => {
      const out: Record<string, any>[] = [];
      for (const d of dataArray) out.push(await this._put(table, d));
      return out;
    });
    await this.finishBulk(table, rows.map(r => structuredClone(r)));
    return rows.length;
  }

  /** Atomic per row (queued). Like the other adapters, increment runs no hooks. */
  async increment(table: string, incs: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    return this._execute(async () => {
      const rows = await this._rawSelect(table, where);
      for (const row of rows) {
        const next = { ...row };
        for (const [f, v] of Object.entries(incs)) {
          const n = (Number(next[f]) || 0) + v;
          if (!Number.isFinite(n)) throw new Error(`increment of "${f}" in "${table}" is not a finite number`);
          next[f] = n;
        }
        await this._replace(table, row, next);
      }
      return rows.length;
    });
  }

  async decrement(table: string, decs: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    const incs: any = {};
    for (const k in decs) incs[k] = -decs[k];
    return this.increment(table, incs, where);
  }

  /** Rewrites the file without deleted rows and old versions; a legacy file becomes format v2. */
  async vacuum(): Promise<void> {
    return this._execute(async () => {
      if (this.db.format === 2) return this.db.vacuum();
      // legacy: copy only each row's current document (1.0 left old versions live), in the v2 shape
      const docs = new Map<number, Record<string, any>>();
      const rowDocs = new Set<number>();
      for (const ids of this.keyIndex.values()) for (const docId of ids.values()) rowDocs.add(docId);
      // documents that are not table rows (raw ZPackDatabase use) are kept as they are
      const parse = ZPackAdapter._parse;
      for (const docId of this.db.keys()) {
        if (rowDocs.has(docId)) continue;
        const doc = await this.db.get(docId);
        if (doc && !parse(doc)) docs.set(docId, doc); // older versions of rows are dropped
      }
      for (const [table, ids] of this.keyIndex) {
        for (const [id, docId] of ids) {
          const row = await this._rowAt(table, id);
          if (row) { const { _id, ...d } = row; docs.set(docId, { t: table, i: id, d }); }
        }
      }
      await this.db.vacuum(docs);
    });
  }

  /** Waits for queued work, writes the index footer and closes the file; errors are thrown. */
  async close(): Promise<void> {
    if (this._isClosing) return;
    this._isClosing = true;
    await this._executing;
    try { await this.initPromise; } catch { return; } // never opened: nothing to close
    await this.db.close();
  }
}

export default ZPackAdapter;
