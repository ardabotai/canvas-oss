package local.skylight.novakiosk;

import org.json.JSONObject;

/** Monotonic decoder progress, sampled on the player thread. No source clock claims. */
final class ReceiverHealth {
    private long lastRendered=-1,lastProgress=-1,lastGeneration=-1;
    void reset(){lastRendered=-1;lastProgress=-1;lastGeneration=-1;}
    JSONObject sample(long now,long generation,String version,long versionCode,boolean playing,long rendered,long dropped)throws Exception{
        if(generation<0)throw new IllegalArgumentException("session_not_ready");
        if(generation!=lastGeneration||rendered<lastRendered)reset();
        // The first non-zero sample is actual decoder evidence; later samples
        // retain age when a static frame is held. Reconnection resets the clock.
        if(rendered>0&&rendered>lastRendered)lastProgress=now;
        lastRendered=rendered;lastGeneration=generation;
        return new JSONObject().put("protocol",1).put("generation",generation)
            .put("appVersion",version).put("appVersionCode",versionCode)
            .put("playing",playing).put("sampleAgeMs",0)
            .put("renderedFrames",Math.max(0,rendered)).put("droppedFrames",Math.max(0,dropped))
            .put("lastRenderProgressAgeMs",lastProgress<0?JSONObject.NULL:Math.min(86400000,Math.max(0,now-lastProgress)));
    }
}
