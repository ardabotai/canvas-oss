package local.skylight.novakiosk;
import org.junit.Test;
import org.json.JSONObject;
import static org.junit.Assert.*;
public class RtcIceTest {
 @Test public void operatorPolicyDefaultsToDirectAndRejectsUnknown() throws Exception {
  assertFalse(RtcIce.relayOnly(new JSONObject()));
  assertTrue(RtcIce.relayOnly(new JSONObject().put("iceTransportPolicy","relay")));
  try{RtcIce.relayOnly(new JSONObject().put("iceTransportPolicy","unknown"));fail();}catch(IllegalArgumentException expected){}
 }
 @Test public void renewalIsBoundedAndOptional() throws Exception {
  assertEquals(0,RtcIce.renewAfterMs(new JSONObject()));
  assertEquals(480000,RtcIce.renewAfterMs(new JSONObject().put("renewAfterMs",480000)));
  for(Object value:new Object[]{0,-1,60000.5,"60000",86400001}){
   try{RtcIce.renewAfterMs(new JSONObject().put("renewAfterMs",value));fail();}catch(IllegalArgumentException expected){}
  }
 }
 @Test public void oldRelayAndEmptyConfigRemainCompatible() throws Exception {
  assertTrue(RtcIce.parse(new JSONObject()).isEmpty());
  assertTrue(RtcIce.parse(new JSONObject("{\"iceServers\":[]}")).isEmpty());
 }
 @Test public void parsesPrivateTurnAndStun() throws Exception {
  var servers=RtcIce.parse(new JSONObject("{\"iceServers\":[{\"urls\":[\"stun:stun.example\"]},{\"urls\":[\"turns:turn.example:5349?transport=tcp\"],\"username\":\"temporary-user\",\"credential\":\"temporary-password\"}]}"));
  assertEquals(2,servers.size());assertEquals("temporary-password",servers.get(1).credential);
 }
 @Test public void rejectsMalformedConfigurationWithoutEcho() throws Exception {
  for(String server:new String[]{"{\"urls\":[\"https://secret.example\"]}","{\"urls\":[\"turn:host\"]}","{\"urls\":[]}"}){
   try {RtcIce.parse(new JSONObject("{\"iceServers\":["+server+"]}"));fail();}catch(Exception expected){assertFalse(String.valueOf(expected.getMessage()).contains("secret.example"));}
  }
 }
}
