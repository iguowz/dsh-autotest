import { open, realpath, stat } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';

/**
 * 零依赖 APK 元数据读取：ZIP 中央目录 → AndroidManifest.xml → AXML 二进制 XML → package 属性。
 * 仅用于安装前的包名一致性校验；不执行、不解压其它条目、不记录文件内容。
 */

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_FILE_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;
const MAX_CENTRAL_DIRECTORY_BYTES = 32 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const UTF8_FLAG = 0x100;
const RES_XML_TYPE = 0x0003;
const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_START_ELEMENT_TYPE = 0x0102;

export type ApkMetadataErrorReason = 'apk_metadata_unavailable' | 'apk_package_mismatch';

export class ApkMetadataError extends Error {
  readonly reason: ApkMetadataErrorReason;

  constructor(reason: ApkMetadataErrorReason, message = 'APK 元数据不可用') {
    super(message);
    this.name = 'ApkMetadataError';
    this.reason = reason;
  }
}

function metadataUnavailable(): never {
  throw new ApkMetadataError('apk_metadata_unavailable');
}

/** 读取 APK 内 AndroidManifest.xml 的 package 属性；任何结构异常统一为 apk_metadata_unavailable。 */
export async function readApkPackageName(apkPath: string): Promise<string> {
  let realPath: string;
  try {
    realPath = await realpath(apkPath);
  } catch {
    metadataUnavailable();
  }
  let fileSize: number;
  try {
    const info = await stat(realPath);
    if (!info.isFile()) metadataUnavailable();
    fileSize = info.size;
  } catch (error) {
    if (error instanceof ApkMetadataError) throw error;
    metadataUnavailable();
  }
  if (fileSize < 22) metadataUnavailable();

  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(realPath, 'r');
    const readAt = async (offset: number, length: number): Promise<Buffer> => {
      const out = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle!.read(out, filled, length - filled, offset + filled);
        if (bytesRead <= 0) break;
        filled += bytesRead;
      }
      if (filled !== length) metadataUnavailable();
      return out;
    };

    // EOCD 位于文件尾部（可能带最长 65535 字节注释），从后向前扫描签名。
    const tailLength = Math.min(fileSize, 22 + 0xffff);
    const tail = Buffer.alloc(tailLength);
    {
      const { bytesRead } = await handle.read(tail, 0, tailLength, fileSize - tailLength);
      if (bytesRead !== tailLength) metadataUnavailable();
    }
    let eocdOffset = -1;
    for (let i = tailLength - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) !== EOCD_SIGNATURE) continue;
      const commentLength = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLength === tailLength) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset === -1) metadataUnavailable();
    const totalEntries = tail.readUInt16LE(eocdOffset + 10);
    const centralSize = tail.readUInt32LE(eocdOffset + 12);
    const centralOffset = tail.readUInt32LE(eocdOffset + 16);
    // ZIP64 的哨兵值：本读取器不支持，交由上层按 apk_metadata_unavailable 处理。
    if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff)
      metadataUnavailable();
    if (centralSize === 0 || centralSize > MAX_CENTRAL_DIRECTORY_BYTES) metadataUnavailable();
    if (centralOffset + centralSize > fileSize) metadataUnavailable();

    const central = await readAt(centralOffset, centralSize);
    let manifestEntry: {
      method: number;
      compressedSize: number;
      uncompressedSize: number;
      localOffset: number;
    } | null = null;
    let cursor = 0;
    let entries = 0;
    while (cursor + 46 <= central.length && entries < totalEntries) {
      if (central.readUInt32LE(cursor) !== CENTRAL_FILE_SIGNATURE) metadataUnavailable();
      const method = central.readUInt16LE(cursor + 10);
      const compressedSize = central.readUInt32LE(cursor + 20);
      const uncompressedSize = central.readUInt32LE(cursor + 24);
      const nameLength = central.readUInt16LE(cursor + 28);
      const extraLength = central.readUInt16LE(cursor + 30);
      const commentLength = central.readUInt16LE(cursor + 32);
      const localOffset = central.readUInt32LE(cursor + 42);
      const end = cursor + 46 + nameLength + extraLength + commentLength;
      if (end > central.length) metadataUnavailable();
      const name = central.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
      if (name === 'AndroidManifest.xml') {
        if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff)
          metadataUnavailable();
        manifestEntry = { method, compressedSize, uncompressedSize, localOffset };
        break;
      }
      cursor = end;
      entries += 1;
    }
    if (!manifestEntry) metadataUnavailable();
    if (
      manifestEntry.uncompressedSize > MAX_MANIFEST_BYTES ||
      manifestEntry.compressedSize > MAX_MANIFEST_BYTES
    ) {
      metadataUnavailable();
    }
    if (manifestEntry.method !== 0 && manifestEntry.method !== 8) metadataUnavailable();

    const localHeader = await readAt(manifestEntry.localOffset, 30);
    if (localHeader.readUInt32LE(0) !== LOCAL_FILE_SIGNATURE) metadataUnavailable();
    const localNameLength = localHeader.readUInt16LE(26);
    const localExtraLength = localHeader.readUInt16LE(28);
    const dataOffset = manifestEntry.localOffset + 30 + localNameLength + localExtraLength;
    if (dataOffset + manifestEntry.compressedSize > fileSize) metadataUnavailable();
    const compressed = await readAt(dataOffset, manifestEntry.compressedSize);

    let manifest: Buffer;
    if (manifestEntry.method === 0) {
      manifest = compressed;
    } else {
      try {
        manifest = inflateRawSync(compressed, { maxOutputLength: MAX_MANIFEST_BYTES });
      } catch {
        metadataUnavailable();
      }
    }
    if (manifest.length > MAX_MANIFEST_BYTES) metadataUnavailable();
    const packageName = manifestPackageName(manifest);
    if (packageName === null) metadataUnavailable();
    return packageName;
  } catch (error) {
    if (error instanceof ApkMetadataError) throw error;
    metadataUnavailable();
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // 关闭失败不影响只读校验结论。
      }
    }
  }
  // 所有路径均在 try/catch/finally 内返回或抛出；此 throw 仅用于满足严格控制流分析。
  throw new ApkMetadataError('apk_metadata_unavailable');
}

/** 从 AXML 字节中提取根 manifest 的 package 属性；失败返回 null。 */
export function manifestPackageName(axml: Uint8Array): string | null {
  const bytes = Buffer.from(axml.buffer, axml.byteOffset, axml.byteLength);
  if (bytes.length < 8) return null;
  try {
    if (bytes.readUInt16LE(0) !== RES_XML_TYPE) return null;
    const headerSize = bytes.readUInt16LE(2);
    const totalSize = bytes.readUInt32LE(4);
    const limit = Math.min(bytes.length, totalSize === 0 ? bytes.length : totalSize);
    let strings: string[] = [];
    let cursor = headerSize >= 8 ? headerSize : 8;
    while (cursor + 8 <= limit) {
      const type = bytes.readUInt16LE(cursor);
      const chunkHeaderSize = bytes.readUInt16LE(cursor + 2);
      const chunkSize = bytes.readUInt32LE(cursor + 4);
      if (chunkSize < 8 || chunkHeaderSize < 8 || cursor + chunkSize > limit) return null;
      if (type === RES_STRING_POOL_TYPE) {
        const pool = readStringPool(bytes, cursor);
        if (pool === null) return null;
        strings = pool;
      } else if (type === RES_XML_START_ELEMENT_TYPE) {
        // ResXMLTree_node(16) + ResXMLTree_attrExt(20)；属性区起点相对 attrExt 起点。
        if (cursor + 36 > limit) return null;
        const ext = cursor + 16;
        const nameIndex = bytes.readUInt32LE(ext + 4);
        const attributeStart = bytes.readUInt16LE(ext + 8);
        const attributeSize = bytes.readUInt16LE(ext + 10);
        const attributeCount = bytes.readUInt16LE(ext + 12);
        const elementName = strings[nameIndex];
        if (elementName === 'manifest') {
          if (attributeSize < 20) return null;
          const attrBase = ext + attributeStart;
          for (let i = 0; i < attributeCount; i += 1) {
            const attr = attrBase + i * attributeSize;
            if (attr + 20 > cursor + chunkSize) return null;
            const attrNameIndex = bytes.readUInt32LE(attr + 4);
            const rawValueIndex = bytes.readUInt32LE(attr + 8);
            const dataType = bytes.readUInt8(attr + 15);
            const data = bytes.readUInt32LE(attr + 16);
            if (strings[attrNameIndex] !== 'package') continue;
            if (rawValueIndex !== 0xffffffff) return strings[rawValueIndex] ?? null;
            // TypedValue.TYPE_STRING = 0x03
            if (dataType === 0x03) return strings[data] ?? null;
            return null;
          }
        }
      }
      cursor += chunkSize;
    }
  } catch {
    return null;
  }
  return null;
}

function readStringPool(bytes: Buffer, chunkStart: number): string[] | null {
  const headerSize = bytes.readUInt16LE(chunkStart + 2);
  const chunkSize = bytes.readUInt32LE(chunkStart + 4);
  if (headerSize < 28 || chunkSize < headerSize || chunkStart + chunkSize > bytes.length) return null;
  const stringCount = bytes.readUInt32LE(chunkStart + 8);
  const flags = bytes.readUInt32LE(chunkStart + 16);
  const stringsStart = bytes.readUInt32LE(chunkStart + 20);
  if (stringCount > 1_000_000) return null;
  const offsetsStart = chunkStart + headerSize;
  if (offsetsStart + stringCount * 4 > chunkStart + chunkSize) return null;
  const dataStart = chunkStart + stringsStart;
  if (dataStart > chunkStart + chunkSize) return null;
  const dataEnd = chunkStart + chunkSize;
  const isUtf8 = (flags & UTF8_FLAG) !== 0;
  const strings: string[] = [];

  for (let index = 0; index < stringCount; index += 1) {
    let pos = dataStart + bytes.readUInt32LE(offsetsStart + index * 4);
    if (pos < dataStart || pos >= dataEnd) return null;
    if (isUtf8) {
      // UTF-8 池：先 utf16 长度（1/2 字节），再 utf8 字节长度（1/2 字节）。
      const first = bytes.readUInt8(pos);
      pos += (first & 0x80) !== 0 ? 2 : 1;
      if (pos + 1 > dataEnd) return null;
      const firstByteLen = bytes.readUInt8(pos);
      let byteLength: number;
      if ((firstByteLen & 0x80) !== 0) {
        if (pos + 2 > dataEnd) return null;
        byteLength = ((firstByteLen & 0x7f) << 8) | bytes.readUInt8(pos + 1);
        pos += 2;
      } else {
        byteLength = firstByteLen;
        pos += 1;
      }
      if (pos + byteLength > dataEnd) return null;
      strings.push(bytes.subarray(pos, pos + byteLength).toString('utf8'));
    } else {
      // UTF-16LE 池：长度 1/2 个 UTF-16 码元（高位 0x8000 表示跨字）。
      let length = bytes.readUInt16LE(pos);
      if ((length & 0x8000) !== 0) {
        if (pos + 4 > dataEnd) return null;
        length = ((length & 0x7fff) << 16) | bytes.readUInt16LE(pos + 2);
        pos += 4;
      } else {
        pos += 2;
      }
      if (length > 0x3fffffff || pos + length * 2 > dataEnd) return null;
      strings.push(bytes.subarray(pos, pos + length * 2).toString('utf16le'));
    }
  }
  return strings;
}
