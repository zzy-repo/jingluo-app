import java.io.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import java.util.regex.Pattern;

/** Host-only prototype. Accepts the current producer's canonical JSON, not general JSON. */
final class LegacyIdbDemuxPrototype {
  static final int FRAME = 512 << 10, PART = 360 << 10, FRAMES = 4096;
  static final long WIRE = 1L << 30, DECODED = 600L << 20;
  static final String PREFIX = "{\"kind\":\"legacy-idb-stage-v1\",\"ok\":true,\"seq\":";
  static final Pattern ENTRY = Pattern.compile("\\{\"unit\":\"(database|setting|store|row|blob-meta|blob)\",\"part\":(0|[1-9][0-9]{0,3}),\"end\":(true|false),\"data\":\"([A-Za-z0-9+/]*={0,2})\"\\}");
  record Receipt(int frames, long bytes, byte[] digest) {}
  record Proof(long binaryBytes, long metadataBytes, byte[] wireDigest, byte[] compactDigest) {}
  interface Frames { byte[] next() throws IOException; }
  interface Stage {
    void part(int ordinal, String kind, byte[] bytes) throws IOException;
    void original(int ordinal, long length, byte[] digest) throws IOException;
    void seal(Proof proof) throws IOException;
    void discard() throws IOException;
  }
  static MessageDigest sha() { try { return MessageDigest.getInstance("SHA-256"); } catch (Exception ex) { throw new AssertionError(ex); } }
  static void require(boolean ok) throws IOException { if (!ok) throw new IOException("Invalid staged transport"); }
  static Proof demux(Frames input, Receipt receipt, Stage output) throws IOException {
    var wire = sha(); var compact = sha(); var original = sha();
    var compactWriter = new DataOutputStream(new java.security.DigestOutputStream(OutputStream.nullOutputStream(), compact));
    long wireBytes = 0, binary = 0, metadata = 0, unitBytes = 0;
    int ordinal = 0, part = 0; String kind = null; boolean expectsBinary = false;
    try {
      require(receipt.frames > 0 && receipt.frames <= FRAMES && receipt.bytes > 0 && receipt.bytes <= WIRE && receipt.digest.length == 32);
      for (int seq = 0; seq < receipt.frames; seq++) {
        var raw = input.next();
        require(raw != null && raw.length > 0 && raw.length <= FRAME && (wireBytes += raw.length) <= receipt.bytes);
        wire.update(raw);
        var frame = new String(raw, StandardCharsets.US_ASCII);
        var prefix = PREFIX + seq + ",\"units\":[";
        require(frame.startsWith(prefix) && frame.endsWith("]}"));
        int pos = prefix.length(), end = frame.length() - 2;
        require(pos < end);
        var matcher = ENTRY.matcher(frame);
        while (pos < end) {
          require(matcher.region(pos, end).lookingAt());
          var type = matcher.group(1);
          int index = Integer.parseInt(matcher.group(2));
          boolean last = matcher.group(3).equals("true");
          var encoded = matcher.group(4);
          require(encoded.length() <= ((PART + 2) / 3) * 4 && encoded.length() % 4 == 0);
          var decoded = Base64.getDecoder().decode(encoded);
          require(Base64.getEncoder().encodeToString(decoded).equals(encoded));
          require(decoded.length <= PART && (decoded.length > 0 || (type.equals("blob") && index == 0 && last)));
          if (kind == null) {
            require(index == 0 && expectsBinary == type.equals("blob") && ++ordinal <= 4096);
            kind = type; unitBytes = 0; original.reset();
          }
          require(type.equals(kind) && index == part);
          unitBytes += decoded.length;
          if (kind.equals("blob")) {
            binary += decoded.length; original.update(decoded);
          } else {
            metadata += decoded.length;
            require(unitBytes <= (8L << 20));
            compactWriter.writeInt(ordinal); compactWriter.writeUTF(kind); compactWriter.writeInt(index);
            compactWriter.writeBoolean(last); compactWriter.writeInt(decoded.length); compactWriter.write(decoded);
          }
          require(binary + metadata <= DECODED);
          output.part(ordinal, kind, decoded);
          if (last) {
            if (kind.equals("blob")) {
              var digest = original.digest();
              compactWriter.writeInt(ordinal); compactWriter.writeUTF("original"); compactWriter.writeLong(unitBytes); compactWriter.write(digest);
              output.original(ordinal, unitBytes, digest);
            }
            expectsBinary = kind.equals("blob-meta"); kind = null; part = 0;
          } else part++;
          pos = matcher.end();
          if (pos < end) { require(frame.charAt(pos++) == ',' && pos < end); }
        }
      }
      var actual = wire.digest();
      require(input.next() == null && ordinal > 0 && kind == null && !expectsBinary && wireBytes == receipt.bytes && MessageDigest.isEqual(actual, receipt.digest));
      var proof = new Proof(binary, metadata, actual, compact.digest());
      output.seal(proof);
      return proof;
    } catch (IOException | RuntimeException failure) {
      try { output.discard(); } catch (IOException | RuntimeException cleanup) { if (cleanup != failure) failure.addSuppressed(cleanup); }
      throw failure;
    }
  }
}
