package local.skylight.novakiosk;
import org.junit.Test;
import org.json.JSONObject;
import org.webrtc.RTCStats;
import java.util.*;
import static org.junit.Assert.*;
public class RtcStatsTest {
    private RTCStats stat(String type,String id,Object... pairs){Map<String,Object> data=new HashMap<>();for(int i=0;i<pairs.length;i+=2)data.put((String)pairs[i],pairs[i+1]);return new RTCStats(0,type,id,data);}
    @Test public void absentStaysUnknown()throws Exception{
        JSONObject result=RtcStats.summarize(Collections.emptyList(),100);
        assertTrue(result.isNull("framesRendered"));assertTrue(result.isNull("framesDecoded"));assertTrue(result.isNull("currentRoundTripTimeMs"));
    }
    @Test public void selectsOnlyActualPairAndNeverAddresses()throws Exception{
        JSONObject result=RtcStats.summarize(Arrays.asList(stat("transport","t","selectedCandidatePairId","p"),stat("candidate-pair","p","localCandidateId","l","remoteCandidateId","r","currentRoundTripTime",0.025),stat("local-candidate","l","candidateType","host","protocol","udp","address","secret-local"),stat("remote-candidate","r","candidateType","srflx","protocol","udp","address","secret-remote"),stat("inbound-rtp","v","kind","video","framesDecoded",42,"bytesReceived",1024)),200);
        assertEquals(25,result.getDouble("currentRoundTripTimeMs"),0);assertEquals(42,result.getInt("framesDecoded"));assertTrue(result.isNull("framesRendered"));assertEquals("srflx",result.getString("remoteCandidateType"));assertFalse(result.toString().contains("secret"));
    }
    @Test public void malformedAndNonfiniteRemainUnknown()throws Exception{
        JSONObject result=RtcStats.summarize(Arrays.asList(stat("inbound-rtp","v","kind","video","framesDecoded",-1,"bytesReceived",Double.NaN,"jitter",1000)),999999);
        assertTrue(result.isNull("framesDecoded"));assertTrue(result.isNull("bytesReceived"));assertTrue(result.isNull("jitterMs"));assertEquals(60000,result.getInt("negotiationMs"));
    }
}
