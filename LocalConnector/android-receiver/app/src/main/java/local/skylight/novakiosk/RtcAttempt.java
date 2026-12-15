package local.skylight.novakiosk;
/** Thread-safe negotiation fence, independent of Android/native library for regression tests. */
final class RtcAttempt {
    private long epoch;
    private boolean active, answer, video, audio;
    synchronized long begin(){cancel();active=true;return epoch;}
    synchronized void cancel(){epoch++;active=answer=video=audio=false;}
    synchronized boolean active(long token){return active&&epoch==token;}
    synchronized void answered(long token){if(active(token))answer=true;}
    synchronized void rendered(long token){if(active(token))video=true;}
    synchronized void audio(long token){if(active(token))audio=true;}
    synchronized boolean ready(long token){return active(token)&&answer&&video&&audio;}
    // Execute on the signaling executor, not when enqueueing. An already in-flight
    // request is separately fenced by relay generation and rtcID validation.
    Runnable guard(long token,Runnable request){return ()->{if(active(token))request.run();};}
}
