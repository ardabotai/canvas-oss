package local.skylight.novakiosk;
import org.junit.Test;
import org.json.JSONObject;
import org.webrtc.PeerConnection;
import static org.junit.Assert.*;

public class RtcPeerConfigurationTest {
    @Test public void initialPeerReceivesRelayPolicyAndCredentials() throws Exception {
        var config=RtcPeerConfiguration.from(new JSONObject("{\"iceTransportPolicy\":\"relay\",\"iceServers\":[{\"urls\":[\"turn:turn.example:3478?transport=udp\"],\"username\":\"temporary-user\",\"credential\":\"temporary-password\"}]}"));
        assertEquals(PeerConnection.IceTransportsType.RELAY,config.iceTransportsType);
        assertEquals(PeerConnection.SdpSemantics.UNIFIED_PLAN,config.sdpSemantics);
        assertEquals(1,config.iceServers.size());
        assertEquals("temporary-user",config.iceServers.get(0).username);
        assertEquals("temporary-password",config.iceServers.get(0).password);
    }
    @Test public void legacyRelayKeepsDirectFirstDefaults() throws Exception {
        var config=RtcPeerConfiguration.from(new JSONObject());
        assertEquals(PeerConnection.IceTransportsType.ALL,config.iceTransportsType);
        assertTrue(config.iceServers.isEmpty());
    }
    @Test public void invalidPolicyCannotProduceNativeConfiguration() throws Exception {
        try {RtcPeerConfiguration.from(new JSONObject().put("iceTransportPolicy","invalid"));fail();}
        catch(IllegalArgumentException expected){assertEquals("invalid_ice",expected.getMessage());}
    }
}
