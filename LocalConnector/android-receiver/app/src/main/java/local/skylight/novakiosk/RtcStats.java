package local.skylight.novakiosk;
import org.json.JSONObject;
import org.webrtc.RTCStats;
import java.util.*;

/** Whitelist only. Never serialize native stats wholesale (candidate addresses are private). */
final class RtcStats {
    static JSONObject summarize(Collection<RTCStats> reports,long elapsed) throws Exception {
        JSONObject out=new JSONObject().put("state","connected").put("sampleAgeMs",0).put("negotiationMs",Math.min(60000,Math.max(0,elapsed)));
        for(String k:new String[]{"bytesReceived","framesDecoded","framesRendered","framesDropped","audioPacketsReceived","currentRoundTripTimeMs","jitterMs","localCandidateType","remoteCandidateType","candidateProtocol"})out.put(k,JSONObject.NULL);
        Map<String,RTCStats> byId=new HashMap<>();for(RTCStats s:reports)byId.put(s.getId(),s);
        long received=0;boolean hasReceived=false;
        for(RTCStats s:reports){Map<String,Object> m=s.getMembers();
            if("inbound-rtp".equals(s.getType())){
                Object bytes=m.get("bytesReceived");if(bytes instanceof Number){double n=((Number)bytes).doubleValue();if(Double.isFinite(n)&&n>=0&&n<=9007199254740991d-received){received+=(long)n;hasReceived=true;}}
                boolean video="video".equals(m.get("kind"))||"video".equals(m.get("mediaType"));
                if(video){number(out,"framesDecoded",m.get("framesDecoded"),1);number(out,"framesDropped",m.get("framesDropped"),1);number(out,"jitterMs",m.get("jitter"),1000);}
                else if("audio".equals(m.get("kind"))||"audio".equals(m.get("mediaType")))number(out,"audioPacketsReceived",m.get("packetsReceived"),1);
            }
            if("transport".equals(s.getType())){RTCStats pair=byId.get(m.get("selectedCandidatePairId"));if(pair!=null){Map<String,Object> p=pair.getMembers();number(out,"currentRoundTripTimeMs",p.get("currentRoundTripTime"),1000);for(String side:new String[]{"local","remote"}){RTCStats c=byId.get(p.get(side+"CandidateId"));if(c!=null){Object type=c.getMembers().get("candidateType");if(Arrays.asList("host","srflx","prflx","relay").contains(type))out.put(side+"CandidateType",type);Object protocol=c.getMembers().get("protocol");if(Arrays.asList("udp","tcp").contains(protocol))out.put("candidateProtocol",protocol);}}}}
        }
        if(hasReceived)out.put("bytesReceived",received);
        return out;
    }
    private static void number(JSONObject out,String key,Object value,double scale)throws Exception{
        if(!(value instanceof Number))return;double n=((Number)value).doubleValue()*scale;
        if(Double.isFinite(n)&&n>=0&&n<=9007199254740991d&&(!key.endsWith("Ms")||n<=60000))out.put(key,scale==1?(Object)(long)n:n);
    }
}
