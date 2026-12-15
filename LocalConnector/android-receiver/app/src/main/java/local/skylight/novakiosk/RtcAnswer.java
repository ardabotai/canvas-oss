package local.skylight.novakiosk;

/** A non-trickle answer must carry a gathered RTP candidate before publication. */
final class RtcAnswer {
    static boolean hasCandidate(String sdp) {
        if (sdp == null || sdp.length() > 131072) return false;
        for (String line : sdp.split("\\r?\\n")) {
            if (!line.startsWith("a=candidate:")) continue;
            String[] fields = line.split("\\s+");
            if (fields.length < 8 || !"1".equals(fields[1]) ||
                !("udp".equalsIgnoreCase(fields[2]) || "tcp".equalsIgnoreCase(fields[2]))) continue;
            try { int port = Integer.parseInt(fields[5]); if (port > 0 && port <= 65535) return true; }
            catch (NumberFormatException ignored) { }
        }
        return false;
    }
}
