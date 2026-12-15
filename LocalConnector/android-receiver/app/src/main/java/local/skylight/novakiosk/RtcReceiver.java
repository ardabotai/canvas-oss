package local.skylight.novakiosk;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.View;
import org.json.JSONObject;
import org.webrtc.*;
import org.webrtc.audio.JavaAudioDeviceModule;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Native receive-only media. All state transitions run on the UI thread; signaling has its own executor. */
final class RtcReceiver {
    interface Transport { JSONObject post(String path, JSONObject body) throws Exception; }
    private final Handler ui=new Handler(Looper.getMainLooper());
    private final ExecutorService io=Executors.newSingleThreadExecutor();
    private final Context context;
    private final Transport transport;
    private final Runnable fallback, ready;
    final SurfaceViewRenderer view;
    private PeerConnectionFactory factory;
    private JavaAudioDeviceModule audio;
    private EglBase egl;
    private PeerConnection peer;
    private VideoTrack video;
    private final RtcAttempt attempt=new RtcAttempt();
    private long started, negotiationMs;
    private String id;
    private boolean viewInitialized;
    private volatile boolean closed;
    private boolean answered, firstFrame, audioTrack, announced, answerRetryPending;
    private String stage="idle",lastFailureStage;
    RtcReceiver(Context context,Transport transport,Runnable fallback,Runnable ready){
        this.context=context;this.transport=transport;this.fallback=fallback;this.ready=ready;
        view=new SurfaceViewRenderer(context);view.setVisibility(View.INVISIBLE);
    }
    private boolean active(long token){return !closed&&attempt.active(token);}
    void start(long generation){
        stop();final long token=attempt.begin();started=SystemClock.elapsedRealtime();stage="initializing";lastFailureStage=null;
        try {
            if(factory==null){
                PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions());
                egl=EglBase.create();
                audio=JavaAudioDeviceModule.builder(context).setEnableVolumeLogger(false).setAudioTrackErrorCallback(new JavaAudioDeviceModule.AudioTrackErrorCallback(){
                    public void onWebRtcAudioTrackInitError(String error){ui.post(()->fail(token));}
                    public void onWebRtcAudioTrackStartError(JavaAudioDeviceModule.AudioTrackStartErrorCode code,String error){ui.post(()->fail(token));}
                    public void onWebRtcAudioTrackError(String error){ui.post(()->fail(token));}
                }).setAudioAttributes(new android.media.AudioAttributes.Builder().setUsage(android.media.AudioAttributes.USAGE_MEDIA).setContentType(android.media.AudioAttributes.CONTENT_TYPE_MOVIE).build()).createAudioDeviceModule();
                factory=PeerConnectionFactory.builder().setAudioDeviceModule(audio).setVideoDecoderFactory(new DefaultVideoDecoderFactory(egl.getEglBaseContext())).createPeerConnectionFactory();
            }
            view.init(egl.getEglBaseContext(),new RendererCommon.RendererEvents(){
                    public void onFirstFrameRendered(){ui.post(()->{if(active(token)&&peer!=null){firstFrame=true;attempt.rendered(token);maybeReady(token);}});}
                    public void onFrameResolutionChanged(int w,int h,int rotation){}
                });
            viewInitialized=true;view.setVisibility(View.VISIBLE);
            view.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT);
            stage="opening";
            post(token,"open",new JSONObject().put("generation",generation),result->{
                if(result.optLong("generation",-1)!=generation){fail(token);return;}
                id=result.optString("rtcID","");if(id.isEmpty()){fail(token);return;}
                stage="configuring";
                createPeer(token,RtcPeerConfiguration.from(result));
                long renewAfterMs=RtcIce.renewAfterMs(result);
                if(renewAfterMs>0)ui.postDelayed(()->{if(active(token)&&announced)start(generation);},renewAfterMs);
                stage="polling";poll(token);
            });
            ui.postDelayed(()->{if(active(token)&&!announced)fail(token);},15000);
        }catch(Exception|LinkageError e){fail(token);}
    }
    private void createPeer(long token,PeerConnection.RTCConfiguration config){
            peer=factory.createPeerConnection(config,new PeerConnection.Observer(){
                public void onSignalingChange(PeerConnection.SignalingState s){}
                public void onIceConnectionChange(PeerConnection.IceConnectionState s){if(s==PeerConnection.IceConnectionState.FAILED||s==PeerConnection.IceConnectionState.DISCONNECTED)ui.post(()->fail(token));}
                public void onIceConnectionReceivingChange(boolean b){}
                public void onIceGatheringChange(PeerConnection.IceGatheringState s){if(s==PeerConnection.IceGatheringState.COMPLETE)ui.post(()->sendAnswer(token));}
                public void onIceCandidate(IceCandidate c){}
                public void onIceCandidatesRemoved(IceCandidate[] c){}
                public void onAddStream(MediaStream s){}
                public void onRemoveStream(MediaStream s){}
                public void onDataChannel(DataChannel c){c.close();}
                public void onRenegotiationNeeded(){}
                public void onTrack(RtpTransceiver t){ui.post(()->{
                    if(!active(token)||peer==null)return;
                    MediaStreamTrack track=t.getReceiver().track();
                    if(track instanceof VideoTrack){video=(VideoTrack)track;video.addSink(view);}
                    else if(track instanceof AudioTrack){audioTrack=true;attempt.audio(token);track.setEnabled(true);maybeReady(token);}
                });}
            });
            if(peer==null)throw new IllegalStateException();
    }
    private interface Result { void accept(JSONObject result) throws Exception; }
    private JSONObject body() throws Exception {return new JSONObject().put("rtcID",id);}
    private void post(long token,String endpoint,JSONObject body,Result callback){
        if(!active(token))return;
        io.execute(attempt.guard(token,()->{
            if(!active(token))return;
            try {JSONObject response=transport.post("/display/rtc/"+endpoint,body);
                ui.post(()->{if(!active(token)){
                    if("open".equals(endpoint)){JSONObject result=response.optJSONObject("result");String abandoned=result==null?"":result.optString("rtcID","");if(!abandoned.isEmpty()&&!io.isShutdown())io.execute(()->{try{transport.post("/display/rtc/close",new JSONObject().put("rtcID",abandoned).put("reason","closed"));}catch(Exception ignored){}});}
                    return;
                }try{callback.accept(response.optJSONObject("result")==null?response:response.getJSONObject("result"));}catch(Exception|LinkageError e){fail(token);}});
            }catch(Exception e){ui.post(()->fail(token));}
        }));
    }
    private void poll(long token){
        try{post(token,"poll",body(),result->{
            if("offer".equals(result.optString("type"))){
                String sdp=result.getString("sdp");if(sdp.length()>131072)throw new IllegalArgumentException();
                stage="remote_description";
                peer.setRemoteDescription(new Sdp(token,()->peer.createAnswer(new Sdp(token,null){public void onCreateSuccess(SessionDescription answer){ui.post(()->{if(!active(token))return;peer.setLocalDescription(new Sdp(token,()->ui.postDelayed(()->sendAnswer(token),5000)),answer);});}},new MediaConstraints())),new SessionDescription(SessionDescription.Type.OFFER,sdp));
            }else ui.postDelayed(()->{if(active(token))poll(token);},500);
        });}catch(Exception e){fail(token);}
    }
    private class Sdp implements SdpObserver {
        final long token;final Runnable success;Sdp(long token,Runnable success){this.token=token;this.success=success;}
        public void onCreateSuccess(SessionDescription s){}
        public void onSetSuccess(){ui.post(()->{if(active(token)&&success!=null)success.run();});}
        public void onCreateFailure(String error){ui.post(()->fail(token));}
        public void onSetFailure(String error){ui.post(()->fail(token));}
    }
    private void sendAnswer(long token){
        if(!active(token)||answered||peer==null||id==null)return;
        SessionDescription local=peer.getLocalDescription();
        // The native gathering-complete callback can precede candidates becoming
        // visible in getLocalDescription(). This transport does not trickle ICE.
        // Never freeze a candidate-less answer; the existing 15s attempt deadline
        // bounds retries and stop() removes every queued callback.
        if(local==null||!RtcAnswer.hasCandidate(local.description)){
            if(!answerRetryPending){answerRetryPending=true;ui.postDelayed(()->{
                if(!active(token))return;
                answerRetryPending=false;sendAnswer(token);
            },100);}
            return;
        }
        answered=true;stage="answering";
        try{post(token,"answer",body().put("sdp",local.description),result->{attempt.answered(token);maybeReady(token);});}catch(Exception e){fail(token);}
    }
    private void maybeReady(long token){
        if(!active(token)||announced||!attempt.ready(token))return;
        announced=true;stage="rendering";negotiationMs=SystemClock.elapsedRealtime()-started;view.setVisibility(View.VISIBLE);ready.run();stats(token);
    }
    private void stats(long token){
        if(!active(token)||peer==null)return;
        peer.getStats(report->ui.post(()->{
            if(!active(token))return;
            try{
                JSONObject data=RtcStats.summarize(report.getStatsMap().values(),negotiationMs).put("firstFrameRendered",firstFrame);
                post(token,"stats",body().put("stats",data),result->{});
            }catch(Exception e){fail(token);}
        }));
        ui.postDelayed(()->stats(token),5000);
    }
    private void fail(long token){if(!active(token))return;lastFailureStage=stage;stop();fallback.run();}
    void stop(){
        attempt.cancel();String old=id;id=null;answered=firstFrame=audioTrack=announced=answerRetryPending=false;
        ui.removeCallbacksAndMessages(null);
        if(video!=null){video.removeSink(view);video=null;}
        if(peer!=null){peer.close();peer.dispose();peer=null;}
        view.setVisibility(View.INVISIBLE);
        if(viewInitialized){view.release();viewInitialized=false;}
        if(factory!=null){factory.dispose();factory=null;}
        if(audio!=null){audio.release();audio=null;}
        if(egl!=null){egl.release();egl=null;}
        if(old!=null&&!io.isShutdown())io.execute(()->{try{transport.post("/display/rtc/close",new JSONObject().put("rtcID",old).put("reason","closed"));}catch(Exception ignored){}});
    }
    void release(){stop();closed=true;io.shutdownNow();}
}
