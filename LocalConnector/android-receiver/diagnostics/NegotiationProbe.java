package local.skylight.novakiosk.probe;
import android.app.*;import android.content.*;import android.os.*;import org.json.*;import java.lang.reflect.*;
public class NegotiationProbe extends Instrumentation {
 volatile Activity captured; volatile boolean listenerInstalled; final long probeStarted=SystemClock.elapsedRealtime(); final JSONArray signaling=new JSONArray();
 void event(okhttp3.Call call,Integer status,String failure){String path=call.request().url().encodedPath();if(!path.matches("/display/rtc/(open|poll|answer|stats|close)"))return;synchronized(signaling){if(signaling.length()>=100)return;try{JSONObject e=new JSONObject().put("elapsedMs",SystemClock.elapsedRealtime()-probeStarted).put("endpoint",path.substring(path.lastIndexOf('/')+1));if(status!=null)e.put("status",status);if(failure!=null)e.put("failureClass",failure);signaling.put(e);}catch(Exception ignored){}}}
 public void callActivityOnCreate(Activity a,Bundle b){super.callActivityOnCreate(a,b);try{
  Class<?> c=a.getClass();Field f=null;while(c!=null){try{f=c.getDeclaredField("client");break;}catch(NoSuchFieldException e){c=c.getSuperclass();}}
  if(f!=null){f.setAccessible(true);okhttp3.OkHttpClient client=(okhttp3.OkHttpClient)f.get(a);f.set(a,client.newBuilder().eventListener(new okhttp3.EventListener(){
   public void responseHeadersEnd(okhttp3.Call call,okhttp3.Response response){event(call,response.code(),null);}
   public void callFailed(okhttp3.Call call,java.io.IOException error){event(call,null,error.getClass().getSimpleName());}
  }).build());listenerInstalled=true;}
 }catch(Exception ignored){}captured=a;}
 public void onCreate(Bundle b){super.onCreate(b);start();}
 Object field(Object o,String n)throws Exception {Class<?> c=o.getClass();while(c!=null){try{Field f=c.getDeclaredField(n);f.setAccessible(true);return f.get(o);}catch(NoSuchFieldException e){c=c.getSuperclass();}}return null;}
 public void onStart(){Bundle result=new Bundle();JSONArray rows=new JSONArray();try{
  Intent intent=new Intent().setClassName("local.skylight.novakiosk","local.skylight.novakiosk.MainActivity").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra("canvas_webrtc",true);
  getTargetContext().startActivity(intent);for(int wait=0;wait<50 && captured==null;wait++)Thread.sleep(100);if(captured==null)throw new IllegalStateException();final Activity a=captured;
  for(int i=0;i<20;i++){final int second=i;runOnMainSync(()->{try{
   JSONObject r=new JSONObject().put("second",second);Object rtc=field(a,"rtc");
   r.put("stage",field(rtc,"stage"));r.put("lastFailureStage",field(rtc,"lastFailureStage"));
   for(String n:new String[]{"answered","firstFrame","audioTrack","announced"})r.put(n,field(rtc,n));
   r.put("answerHttpAcknowledged",field(field(rtc,"attempt"),"answer"));
   Object peer=field(rtc,"peer");r.put("peerPresent",peer!=null);
   if(peer!=null){for(String n:new String[]{"signalingState","iceConnectionState","iceGatheringState","connectionState"})r.put(n,String.valueOf(peer.getClass().getMethod(n).invoke(peer)));
    for(String side:new String[]{"Local","Remote"}){Object desc=peer.getClass().getMethod("get"+side+"Description").invoke(peer);r.put("has"+side+"Description",desc!=null);if(desc!=null){String s=(String)desc.getClass().getField("description").get(desc);int count=0,mdns=0;for(String l:s.split("\\r?\\n")){if(l.startsWith("a=candidate:")){count++;if(l.contains(".local"))mdns++;}}r.put(side.toLowerCase()+"Candidates",count);r.put(side.toLowerCase()+"Mdns",mdns);}}
   }rows.put(r);
  }catch(Exception e){rows.put("probeErrorClass:"+e.getClass().getSimpleName());}});Thread.sleep(1000);}
  result.putBoolean("signalingListenerInstalled",listenerInstalled);result.putString("safeHandshakeStates",rows.toString());synchronized(signaling){result.putString("safeSignalingEvents",signaling.toString());}
 }catch(Exception e){result.putString("probeErrorClass",e.getClass().getSimpleName());}finally{getTargetContext().getSharedPreferences("nova-cloud-display",0).edit().putBoolean("canvas_webrtc",false).commit();finish(Activity.RESULT_OK,result);}}
}
