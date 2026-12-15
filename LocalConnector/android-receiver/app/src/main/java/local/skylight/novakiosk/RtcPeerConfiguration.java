package local.skylight.novakiosk;

import org.json.JSONObject;
import org.webrtc.PeerConnection;
import java.util.ArrayList;
import java.util.List;

/** Build the initial native configuration from the authenticated open response. */
final class RtcPeerConfiguration {
    static PeerConnection.RTCConfiguration from(JSONObject result) throws Exception {
        List<PeerConnection.IceServer> servers=new ArrayList<>();
        for(RtcIce.Server server:RtcIce.parse(result)) {
            servers.add(PeerConnection.IceServer.builder(server.urls)
                    .setUsername(server.username).setPassword(server.credential).createIceServer());
        }
        PeerConnection.RTCConfiguration config=new PeerConnection.RTCConfiguration(servers);
        config.sdpSemantics=PeerConnection.SdpSemantics.UNIFIED_PLAN;
        config.iceTransportsType=RtcIce.relayOnly(result)
                ?PeerConnection.IceTransportsType.RELAY:PeerConnection.IceTransportsType.ALL;
        return config;
    }
}
