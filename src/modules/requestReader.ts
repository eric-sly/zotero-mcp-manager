interface ByteSource {
  available(): number;
  readBytes(count: number): string;
}

// nsIBinaryInputStream returns a byte string. Keep byte offsets until the
// entire frame is available, including a code point split across TCP reads.
export async function readHttpRequest(source: ByteSource) {
  const maxBytes = 1024 * 1024;
  let bytes = "";
  let bodyAt = -1;
  let end = maxBytes;
  let idle = 0;
  while (bytes.length < end) {
    const n = Math.min(8192, source.available(), end - bytes.length);
    if (!n) {
      if (++idle > 50) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
      continue;
    }
    idle = 0;
    const chunk = source.readBytes(n);
    if (!chunk.length) break;
    const previous = bytes.length;
    bytes += chunk;
    if (bodyAt < 0) {
      const separator = bytes.indexOf("\r\n\r\n", Math.max(0, previous - 3));
      if (separator < 0) continue;
      bodyAt = separator + 4;
      const headers = bytes.slice(0, separator).split("\r\n");
      const lengths = headers.filter((h) => /^content-length:/i.test(h));
      if (
        lengths.length > 1 ||
        headers.some((h) => /^transfer-encoding:/i.test(h))
      ) {
        throw Error("Unsupported HTTP framing");
      }
      const length = lengths[0]?.split(":").slice(1).join(":").trim() ?? "0";
      if (!/^\d+$/.test(length) || bodyAt + Number(length) > maxBytes) {
        throw Error("Invalid Content-Length or request exceeds 1 MiB");
      }
      end = bodyAt + Number(length);
    }
  }
  if (!bytes.length) return null;
  if (bodyAt < 0 || bytes.length < end) throw Error("Incomplete HTTP request");
  const raw = bytes.slice(bodyAt, end);
  const Decoder =
    typeof TextDecoder === "undefined"
      ? (Zotero.getMainWindow() as any).TextDecoder
      : TextDecoder;
  return {
    headers: bytes.slice(0, bodyAt),
    body: new Decoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(raw, (c) => c.charCodeAt(0)),
    ),
  };
}
