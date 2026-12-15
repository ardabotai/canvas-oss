package local.skylight.novakiosk;

import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;

/** Private signaling configuration; never serialize credentials into health/logs. */
final class RtcIce {
    static final class Server {
        final List<String> urls; final String username, credential;
        Server(List<String> urls,String username,String credential){this.urls=urls;this.username=username;this.credential=credential;}
    }
    static boolean relayOnly(JSONObject result) throws Exception {
        if(!result.has("iceTransportPolicy")||result.isNull("iceTransportPolicy"))return false;
        Object policy=result.get("iceTransportPolicy");
        if(!"all".equals(policy)&&!"relay".equals(policy))throw new IllegalArgumentException("invalid_ice");
        return "relay".equals(policy);
    }
    static long renewAfterMs(JSONObject result) throws Exception {
        if(!result.has("renewAfterMs")||result.isNull("renewAfterMs"))return 0;
        Object raw=result.get("renewAfterMs");
        if(!(raw instanceof Number))throw new IllegalArgumentException("invalid_ice");
        double value=((Number)raw).doubleValue();
        if(value!=Math.floor(value)||value<60000||value>86400000)throw new IllegalArgumentException("invalid_ice");
        return (long)value;
    }
    static List<Server> parse(JSONObject result) throws Exception {
        List<Server> servers=new ArrayList<>();
        if(!result.has("iceServers"))return servers; // Old relay compatibility.
        JSONArray input=result.getJSONArray("iceServers");
        if(input.length()>5)throw new IllegalArgumentException("invalid_ice");
        for(int i=0;i<input.length();i++){
            JSONObject server=input.getJSONObject(i);JSONArray list=server.getJSONArray("urls");
            if(list.length()<1||list.length()>4)throw new IllegalArgumentException("invalid_ice");
            List<String> urls=new ArrayList<>();boolean turn=false;
            for(int j=0;j<list.length();j++){
                Object raw=list.get(j);if(!(raw instanceof String))throw new IllegalArgumentException("invalid_ice");
                String url=(String)raw;
                if(url.length()>512||!url.matches("^(stun|stuns|turn|turns):([a-zA-Z0-9.-]+|\\[[a-fA-F0-9:]+\\])(?::[0-9]{1,5})?(\\?transport=(udp|tcp))?$"))throw new IllegalArgumentException("invalid_ice");
                urls.add(url);turn|=url.startsWith("turn");
            }
            String username="",credential="";
            if(turn){
                Object u=server.get("username"),c=server.get("credential");
                if(!(u instanceof String)||!(c instanceof String)||!((String)u).matches("[\\x21-\\x7e]{1,256}")||!((String)c).matches("[\\x21-\\x7e]{1,256}"))throw new IllegalArgumentException("invalid_ice");
                username=(String)u;credential=(String)c;
            }
            servers.add(new Server(urls,username,credential));
        }
        return servers;
    }
}
