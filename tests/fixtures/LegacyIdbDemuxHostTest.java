import java.io.*;
import java.nio.file.*;
import java.nio.charset.StandardCharsets;
import java.util.*;

final class LegacyIdbDemuxHostTest {
  static byte[] frame(int seq, String type, int part, boolean end, String data) {
    return (LegacyIdbDemuxPrototype.PREFIX + seq + ",\"units\":[{\"unit\":\"" + type + "\",\"part\":" + part + ",\"end\":" + end + ",\"data\":\"" + data + "\"}]}").getBytes(StandardCharsets.US_ASCII);
  }
  static class Sink implements LegacyIdbDemuxPrototype.Stage {
    long bytes; int seals, discards; byte[] digest; boolean fail;
    public void part(int ordinal, String kind, byte[] data) throws IOException {
      if (kind.equals("blob")) { if (fail) throw new IOException("injected ENOSPC"); bytes += data.length; }
    }
    public void original(int ordinal, long length, byte[] sha) { check(length == bytes); digest = sha; }
    public void seal(LegacyIdbDemuxPrototype.Proof proof) { seals++; }
    public void discard() { discards++; }
  }
  static void cleanup(Path directory) throws IOException {
    try (var entries = Files.newDirectoryStream(directory)) {
      for (var entry : entries) Files.delete(entry);
    }
    Files.delete(directory);
  }
  static final class DiskSink implements LegacyIdbDemuxPrototype.Stage {
    final Path directory; final long failAfter;
    long bytes; int seals, discards, active = -1;
    FileOutputStream file;
    DiskSink(Path directory, long failAfter) { this.directory = directory; this.failAfter = failAfter; }
    Path originalPath(int ordinal) { return directory.resolve(ordinal + ".blob"); }
    public void part(int ordinal, String kind, byte[] data) throws IOException {
      if (!kind.equals("blob")) return;
      check(data.length <= LegacyIdbDemuxPrototype.PART);
      if (file == null) {
        var path = originalPath(ordinal);
        Files.createFile(path);
        file = new FileOutputStream(path.toFile()); active = ordinal;
      }
      check(active == ordinal);
      int writable = (int)Math.min(data.length, Math.max(0, failAfter - bytes));
      file.write(data, 0, writable);
      bytes += writable;
      if (writable != data.length) throw new IOException("injected ENOSPC after partial file write");
    }
    public void original(int ordinal, long length, byte[] expected) throws IOException {
      check(active == ordinal);
      try (var writer = file) { writer.getFD().sync(); } finally { file = null; active = -1; }
      var sha = LegacyIdbDemuxPrototype.sha();
      long read = 0;
      try (var input = Files.newInputStream(originalPath(ordinal))) {
        byte[] chunk = new byte[64 << 10];
        for (int n; (n = input.read(chunk)) != -1;) { sha.update(chunk, 0, n); read += n; }
      }
      if (read != length || !java.security.MessageDigest.isEqual(expected, sha.digest())) throw new IOException("original disk readback mismatch");
    }
    public void seal(LegacyIdbDemuxPrototype.Proof proof) { check(file == null); seals++; }
    public void discard() throws IOException {
      discards++;
      try { if (file != null) file.close(); } finally { file = null; cleanup(directory); }
    }
  }
  static void check(boolean condition) { if (!condition) throw new AssertionError(); }
  static LegacyIdbDemuxPrototype.Receipt receipt(byte[][] frames) {
    var sha = LegacyIdbDemuxPrototype.sha(); long count = 0;
    for (var f : frames) { sha.update(f); count += f.length; }
    return new LegacyIdbDemuxPrototype.Receipt(frames.length, count, sha.digest());
  }
  static LegacyIdbDemuxPrototype.Frames source(byte[][] frames) {
    return new LegacyIdbDemuxPrototype.Frames() { int i; public byte[] next() { return i == frames.length ? null : frames[i++]; } };
  }
  static void rejected(byte[][] frames, LegacyIdbDemuxPrototype.Receipt receipt, Sink sink) throws Exception {
    try { LegacyIdbDemuxPrototype.demux(source(frames), receipt, sink); throw new AssertionError(); }
    catch (IOException expected) { check(sink.discards == 1 && sink.seals == 0); }
  }
  public static void main(String[] args) throws Exception {
    var frames = new byte[][] { frame(0,"database",0,true,"e30="), frame(1,"blob-meta",0,true,"e30="), frame(2,"blob",0,true,"YWJj") };
    var expected = receipt(frames);
    var good = new Sink(); var proof = LegacyIdbDemuxPrototype.demux(source(frames), expected, good);
    check(good.seals == 1 && proof.binaryBytes() == 3 && proof.metadataBytes() == 4);
    check(Arrays.equals(good.digest, LegacyIdbDemuxPrototype.sha().digest(new byte[] {97,98,99})));
    check(Arrays.equals(proof.wireDigest(), expected.digest()));
    check(Arrays.equals(proof.compactDigest(), LegacyIdbDemuxPrototype.demux(source(frames), expected, new Sink()).compactDigest()));
    var corrupt = frames.clone(); corrupt[2] = frame(2,"blob",0,true,"YWJk"); rejected(corrupt, expected, new Sink());
    corrupt[2] = frame(2,"blob",1,true,"YWJj"); rejected(corrupt, receipt(corrupt), new Sink());
    corrupt[2] = frame(2,"blob",0,false,"YWJj"); rejected(corrupt, receipt(corrupt), new Sink());
    rejected(Arrays.copyOf(frames, 2), expected, new Sink());
    var full = new Sink(); full.fail = true; rejected(frames, expected, full);
    check(LegacyIdbDemuxPrototype.demux(source(frames), expected, new Sink()).binaryBytes() == 3);
    var failedDirectory = Files.createTempDirectory("legacy-demux-fail-");
    var failedDisk = new DiskSink(failedDirectory, 2);
    try {
      LegacyIdbDemuxPrototype.demux(source(frames), expected, failedDisk);
      throw new AssertionError("write failure was not observed");
    } catch (IOException failure) {
      check(failure.getMessage().contains("injected ENOSPC"));
      check(failedDisk.bytes == 2 && failedDisk.discards == 1 && failedDisk.seals == 0 && Files.notExists(failedDirectory));
    } finally { if (Files.exists(failedDirectory)) cleanup(failedDirectory); }
    var retryDirectory = Files.createTempDirectory("legacy-demux-retry-");
    try {
      var retry = new DiskSink(retryDirectory, Long.MAX_VALUE);
      check(LegacyIdbDemuxPrototype.demux(source(frames), expected, retry).binaryBytes() == 3);
      check(retry.seals == 1 && Files.size(retry.originalPath(3)) == 3);
    } finally { cleanup(retryDirectory); }
    System.out.println("demux correctness and disk cleanup assertions passed");
    if (args.length == 0) return;
    int mib = Integer.parseInt(args[0]);
    if (args.length != 1 || (mib != 100 && mib != 500)) throw new IllegalArgumentException("Expected 100 or 500 MiB");
    long total = mib * 1048576L;
    int parts = (int)((total + LegacyIdbDemuxPrototype.PART - 1) / LegacyIdbDemuxPrototype.PART);
    var data = new byte[LegacyIdbDemuxPrototype.PART]; new Random(294).nextBytes(data);
    String chunk = Base64.getEncoder().encodeToString(data);
    String tail = Base64.getEncoder().encodeToString(Arrays.copyOf(data, (int)(total - (parts - 1L) * data.length)));
    java.util.function.IntFunction<byte[]> get = i -> i < 2 ? frames[i] : frame(i,"blob",i-2,i==parts+1,i==parts+1?tail:chunk);
    var sha = LegacyIdbDemuxPrototype.sha(); long wire = 0;
    for (int i=0;i<parts+2;i++) { var f=get.apply(i); sha.update(f); wire += f.length; }
    var manifest = new LegacyIdbDemuxPrototype.Receipt(parts+2,wire,sha.digest());
    var directory = Files.createTempDirectory("legacy-demux-bench-");
    try {
      var sink = new DiskSink(directory, Long.MAX_VALUE);
      long start = System.nanoTime();
      proof = LegacyIdbDemuxPrototype.demux(new LegacyIdbDemuxPrototype.Frames() { int i; public byte[] next() { return i == parts+2 ? null : get.apply(i++); } }, manifest, sink);
      check(proof.binaryBytes() == total && sink.seals == 1 && Files.size(sink.originalPath(3)) == total);
      System.out.printf(Locale.ROOT,"decoded=%d wire=%d metadata=%d disk_output=%d elapsed_with_sync_and_sha_readback=%.2fs%n", total, wire, proof.metadataBytes(), sink.bytes, (System.nanoTime()-start)/1e9);
    } finally { cleanup(directory); }
  }
}
