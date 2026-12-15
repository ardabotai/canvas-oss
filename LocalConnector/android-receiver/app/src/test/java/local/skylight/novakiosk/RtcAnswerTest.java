package local.skylight.novakiosk;
import org.junit.Test;
import static org.junit.Assert.*;
public class RtcAnswerTest {
    @Test public void gatheringCallbackWithoutPublishedCandidateMustWait(){
        String early="v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ice-ufrag:private\r\na=ice-pwd:private\r\n";
        assertFalse(RtcAnswer.hasCandidate(early));
        assertTrue(RtcAnswer.hasCandidate(early+"a=candidate:1 1 udp 123 192.0.2.1 49152 typ host\r\n"));
    }
    @Test public void absentMalformedAndNonRtpCandidatesNeverPublish(){
        assertFalse(RtcAnswer.hasCandidate(null));assertFalse(RtcAnswer.hasCandidate("a=candidate:broken"));
        assertFalse(RtcAnswer.hasCandidate("a=candidate:1 2 udp 123 192.0.2.1 49152 typ host"));
        assertFalse(RtcAnswer.hasCandidate("a=candidate:1 1 udp 123 192.0.2.1 0 typ host"));
        assertFalse(RtcAnswer.hasCandidate("a=candidate:1 1 udp 123 192.0.2.1 no-port typ host"));
    }
    @Test public void tcpAndLfDescriptionsAreSupported(){assertTrue(RtcAnswer.hasCandidate("v=0\na=candidate:1 1 TCP 123 192.0.2.1 9 typ host tcptype active\n"));}
}
