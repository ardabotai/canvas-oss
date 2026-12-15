package local.skylight.novakiosk;

import android.app.*;
import android.content.Intent;
import android.graphics.*;
import android.net.Uri;
import android.os.*;
import android.provider.Settings;
import android.view.*;
import android.widget.*;
import androidx.media3.common.*;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.*;
import androidx.media3.exoplayer.analytics.AnalyticsListener;
import androidx.media3.exoplayer.source.ProgressiveMediaSource;
import androidx.media3.datasource.okhttp.OkHttpDataSource;
import androidx.media3.ui.PlayerView;
import com.google.zxing.*;
import com.google.zxing.common.BitMatrix;
import okhttp3.*;
import org.json.JSONObject;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.cert.*;
import java.util.concurrent.*;
import javax.net.ssl.*;

/** Native thin display: QR and maintenance locally, only decoded A/V from the host. */
@UnstableApi
public class ThinReceiverActivity extends Activity {
    private final Handler ui=new Handler(Looper.getMainLooper());
    private final ScheduledExecutorService network=Executors.newSingleThreadScheduledExecutor();
    private OkHttpClient client;
    private RelaySession relay;
    private ExoPlayer player;
    private RtcReceiver rtc;
    private boolean rtcAvailable, rtcActive;
    private PlayerView video;
    private LinearLayout pairing;
    private ImageView qr;
    private TextView message;
    private TextView banner;
    private volatile boolean closed, resetting;
    private boolean connected;
    private volatile String displayJSON="{}";
    private volatile String healthJSON;
    private final ReceiverHealth receiverHealth=new ReceiverHealth();
    private String appVersion="unknown";
    private long appVersionCode;

    private FrameLayout content;
    private final Runnable reportDisplay=()->{if(!closed)network.execute(this::poll);};
    private long generation=-1, firstTap;
    private String pairingText="";
    private long pairingDeadlineElapsed;
    private long pairingExpiresAt;
    private final Runnable countdownTick=()->updatePairingCountdown();
    private int taps;
    private AlertDialog menu;
    private int dp(int n){return Math.round(n*getResources().getDisplayMetrics().density);}

    @Override public void onCreate(Bundle saved){
        super.onCreate(saved);
        applyRtcOptIn(getIntent());
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        FrameLayout root=new FrameLayout(this);content=root;root.setBackgroundColor(Color.BLACK);
        root.setOnApplyWindowInsetsListener((v,insets)->{
            // Bounds already exclude insets consumed by the window. Only pad for
            // bars/cutouts still overlapping this edge-to-edge content.
            int left=insets.getSystemWindowInsetLeft(),top=insets.getSystemWindowInsetTop(),right=insets.getSystemWindowInsetRight(),bottom=insets.getSystemWindowInsetBottom();
            if(Build.VERSION.SDK_INT>=28&&insets.getDisplayCutout()!=null){android.view.DisplayCutout c=insets.getDisplayCutout();left=Math.max(left,c.getSafeInsetLeft());top=Math.max(top,c.getSafeInsetTop());right=Math.max(right,c.getSafeInsetRight());bottom=Math.max(bottom,c.getSafeInsetBottom());}
            v.setPadding(left,top,right,bottom);return insets;
        });
        video=new PlayerView(this);video.setUseController(false);video.setKeepContentOnPlayerReset(true);
        video.setResizeMode(androidx.media3.ui.AspectRatioFrameLayout.RESIZE_MODE_FIT);
        root.addView(video,new FrameLayout.LayoutParams(-1,-1));
        pairing=new LinearLayout(this);pairing.setOrientation(LinearLayout.VERTICAL);pairing.setGravity(Gravity.CENTER);QuietParticles particles=new QuietParticles();pairing.setBackground(particles);pairing.setOnTouchListener((v,event)->{particles.touch(event);return true;});
        Typeface pixel=Typeface.createFromAsset(getAssets(),"fonts/FragmentMono-Regular.ttf");
        ImageView brandMark=new ImageView(this);brandMark.setImageResource(local.skylight.novakiosk.R.drawable.canvas_mark);brandMark.setContentDescription("canvas");pairing.addView(brandMark,new LinearLayout.LayoutParams(dp(170),dp(44)));
        TextView tagline=new TextView(this);tagline.setTypeface(pixel);tagline.setText("what shall we make?");tagline.setTextColor(Color.rgb(32,32,32));tagline.setTextSize(22);tagline.setGravity(Gravity.CENTER);pairing.addView(tagline,new LinearLayout.LayoutParams(-1,dp(64)));
        qr=new ImageView(this);qr.setScaleType(ImageView.ScaleType.FIT_CENTER);
        pairing.addView(qr,new LinearLayout.LayoutParams(dp(260),dp(260)));
        message=new TextView(this);message.setText("connecting…");message.setTextColor(Color.rgb(104,104,104));message.setTextSize(20);message.setTypeface(pixel);message.setGravity(Gravity.CENTER);message.setPadding(dp(24),dp(12),dp(24),0);
        pairing.addView(message,new LinearLayout.LayoutParams(-1,-2));root.addView(pairing,new FrameLayout.LayoutParams(-1,-1));
        banner=new TextView(this);banner.setTypeface(pixel);banner.setTextColor(Color.WHITE);banner.setBackgroundColor(0xDD171717);banner.setPadding(dp(16),dp(10),dp(16),dp(10));banner.setVisibility(View.GONE);
        root.addView(banner,new FrameLayout.LayoutParams(-2,-2,Gravity.BOTTOM|Gravity.CENTER_HORIZONTAL));
        View corner=new View(this);corner.setContentDescription("canvas maintenance: tap five times");root.addView(corner,new FrameLayout.LayoutParams(dp(72),dp(72),Gravity.TOP|Gravity.LEFT));
        corner.setOnClickListener(v->{long now=SystemClock.elapsedRealtime();if(taps==0||now-firstTap>2500){taps=0;firstTap=now;}if(++taps==5){taps=0;showMenu();}});
        video.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob)->measureDisplay());
        setContentView(root);immersive();root.requestApplyInsets();
        try {
            android.content.pm.PackageInfo app=getPackageManager().getPackageInfo(getPackageName(),0);
            appVersion=app.versionName;appVersionCode=Build.VERSION.SDK_INT>=28?app.getLongVersionCode():app.versionCode;
            client=new OkHttpClient.Builder().followRedirects(false).followSslRedirects(false).connectTimeout(10,TimeUnit.SECONDS).readTimeout(100,TimeUnit.SECONDS).build();
            android.content.SharedPreferences prefs=getSharedPreferences("nova-cloud-display",MODE_PRIVATE);
            relay = new RelaySession(client, new RelaySession.Identity() {
                @Override public String installationKey(boolean allowCreation) throws IOException {
                    String key = prefs.getString("installationKey", null);
                    if (key != null) return key;
                    if (!allowCreation) throw new IOException("Missing installation identity");
                    byte[] bytes = new byte[32];
                    new java.security.SecureRandom().nextBytes(bytes);
                    key = android.util.Base64.encodeToString(bytes, android.util.Base64.URL_SAFE
                            | android.util.Base64.NO_PADDING | android.util.Base64.NO_WRAP);
                    if (!prefs.edit().putString("installationKey", key).commit())
                        throw new IOException("Identity could not be saved");
                    return key;
                }

                @Override public void save(String token, String id) throws IOException {
                    if (!prefs.edit().putString("deviceToken", token).putString("deviceID", id).commit())
                        throw new IOException("Registration could not be saved");
                }
            }, prefs.getString("deviceToken", null), SystemClock::elapsedRealtime);
            player=new ExoPlayer.Builder(this).setLoadControl(new DefaultLoadControl.Builder().setBufferDurationsMs(750,2500,250,500).build()).build();
            player.setAudioAttributes(new AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(),true);
            player.setVolume(1f);video.setPlayer(player);
            player.addListener(new Player.Listener(){
                @Override public void onPlaybackStateChanged(int state){if(state==Player.STATE_ENDED&&connected&&!closed&&!rtcActive)ui.postDelayed(()->{if(connected&&!closed&&!resetting&&!rtcActive)playHttps();},1000);}
                @Override public void onRenderedFirstFrame(){banner.setVisibility(View.GONE);}
                @Override public void onPlayerError(PlaybackException error){if(connected&&!closed&&!rtcActive){banner.setText("reconnecting…");banner.setVisibility(View.VISIBLE);ui.postDelayed(()->{if(connected&&!closed&&!resetting&&!rtcActive)playHttps();},1500);}}
            });
            player.addAnalyticsListener(new AnalyticsListener(){@Override public void onDroppedVideoFrames(EventTime t,int count,long elapsed){android.util.Log.i("NovaThinPlayer","dropped="+count+" elapsedMs="+elapsed);}@Override public void onVideoSizeChanged(EventTime t,VideoSize size){android.util.Log.i("NovaThinPlayer","video="+size.width+"x"+size.height);}});
            rtc=new RtcReceiver(this,(path,body)->{
                try(Response response=client.newBuilder().callTimeout(5,TimeUnit.SECONDS).build().newCall(relay.authenticated(path).post(RequestBody.create(body.toString(),MediaType.get("application/json"))).build()).execute()){
                    if(!response.isSuccessful()||response.body()==null)throw new IOException("rtc unavailable");
                    String text=response.body().string();if(text.length()>140000)throw new IOException("rtc response too large");
                    return new JSONObject(text);
                }
            },()->{rtcActive=false;if(connected&&!closed&&!resetting)playHttps();},()->banner.setVisibility(View.GONE));
            content.addView(rtc.view,1,new FrameLayout.LayoutParams(-1,-1));
            network.scheduleWithFixedDelay(this::poll,0,3,TimeUnit.SECONDS);
            ui.post(new Runnable(){public void run(){
                if(closed)return;
                androidx.media3.exoplayer.DecoderCounters c=player.getVideoDecoderCounters();
                if(c!=null&&!rtcActive){c.ensureUpdated();long now=SystemClock.elapsedRealtime();try{
                    healthJSON=receiverHealth.sample(now,generation,appVersion,appVersionCode,player.isPlaying(),c.renderedOutputBufferCount,c.droppedBufferCount).put("sampledElapsedMs",now).toString();
                }catch(Exception ignored){healthJSON=null;}}
                else healthJSON=null;
                ui.postDelayed(this,1000);
            }});
        }catch(Exception e){message.setText("unable to load. open settings from maintenance.");}
    }
    private void measureDisplay(){
        if(video==null||video.getWidth()<=0||video.getHeight()<=0)return;
        try {
            android.util.DisplayMetrics panel=new android.util.DisplayMetrics();getWindowManager().getDefaultDisplay().getRealMetrics(panel);
            double density=getResources().getDisplayMetrics().density;
            JSONObject display=DisplayDimensions.measure(video.getWidth(),video.getHeight(),panel.widthPixels,panel.heightPixels,density);
            String next=new JSONObject().put("display",display).toString();
            if(!next.equals(displayJSON)){displayJSON=next;ui.removeCallbacks(reportDisplay);ui.postDelayed(reportDisplay,200);}
        }catch(Exception ignored){}
    }
    @Override public void onConfigurationChanged(android.content.res.Configuration config){super.onConfigurationChanged(config);content.requestApplyInsets();content.post(this::measureDisplay);}
    /** Seven slow pixels on the pairing page; never rendered over streamed content. */
    private final class QuietParticles extends android.graphics.drawable.Drawable {
        private final Paint ink=new Paint();
        private final long started=SystemClock.uptimeMillis();
        private final float[] offsetX=new float[7],offsetY=new float[7];
        private boolean dragging;
        private float pointerX,pointerY;
        private long previous;
        void touch(MotionEvent event){
            int action=event.getActionMasked();
            if(action==MotionEvent.ACTION_DOWN)dragging=true;
            if(action==MotionEvent.ACTION_UP||action==MotionEvent.ACTION_CANCEL)dragging=false;
            pointerX=event.getX();pointerY=event.getY();
        }
        @Override public void draw(Canvas canvas){
            android.graphics.Rect area=getBounds();canvas.drawColor(Color.rgb(245,244,240));
            boolean still=Settings.Global.getFloat(getContentResolver(),Settings.Global.ANIMATOR_DURATION_SCALE,1f)==0f;
            long now=SystemClock.uptimeMillis();
            double t=still?0:(now-started)/1000.0;
            double ease=1-Math.exp(-(previous==0?0:Math.min(now-previous,100))/(dragging?1100.0:2600.0));previous=now;
            for(int i=0;i<7;i++){
                float x=(float)(dp(96)+((i*.61803398875+.13)%1)*(area.width()-dp(192))+Math.sin(t/12+i*1.9)*dp(64));
                float y=(float)(dp(72)+((i*.41421356237+.17)%1)*(area.height()-dp(144))+Math.cos(t/15+i*1.9)*dp(48));
                if(Math.abs(x-area.width()/2f)<dp(210)&&Math.abs(y-area.height()/2f)<dp(230))continue;
                double pull=dragging&&!still?Math.exp(-Math.hypot(pointerX-x,pointerY-y)/dp(360))*.55:0;
                offsetX[i]+=((pointerX-x)*pull-offsetX[i])*ease;offsetY[i]+=((pointerY-y)*pull-offsetY[i])*ease;
                if(still){offsetX[i]=0;offsetY[i]=0;}
                x+=offsetX[i];y+=offsetY[i];
                int size=dp(i%3==0?5:3);ink.setColor(i%3==0?0x99202020:0x80202020);canvas.drawRect(x,y,x+size,y+size,ink);
            }
            if(!still)scheduleSelf(this::invalidateSelf,SystemClock.uptimeMillis()+33);
        }
        @Override public void setAlpha(int alpha){ink.setAlpha(alpha);}
        @Override public void setColorFilter(ColorFilter filter){ink.setColorFilter(filter);}
        @Override public int getOpacity(){return PixelFormat.OPAQUE;}
    }
    private String sessionReport() throws Exception {
        JSONObject report=new JSONObject(displayJSON);
        String health=healthJSON;
        if(health!=null){JSONObject snapshot=new JSONObject(health);snapshot.put("sampleAgeMs",Math.min(86400000,Math.max(0,SystemClock.elapsedRealtime()-snapshot.getLong("sampledElapsedMs"))));snapshot.remove("sampledElapsedMs");report.put("receiver",snapshot);}
        return report.toString();
    }
    private void poll(){
        if(closed||resetting)return;
        if(getSharedPreferences("nova-cloud-display",MODE_PRIVATE).getBoolean("disconnectPending",false)){
            finishReset();
            return;
        }
        try {
            JSONObject status=relay.poll(sessionReport());
            ui.post(()->apply(status));
        }catch(Exception e){ui.post(()->{if(closed||resetting)return;if(connected){connected=false;stopMedia();}pairing.setVisibility(View.VISIBLE);qr.setVisibility(View.GONE);message.setText("offline. check your connection.\nfive taps, top-left: maintenance.");});}
    }
    private void apply(JSONObject status){
        if(closed||resetting||getSharedPreferences("nova-cloud-display",MODE_PRIVATE).getBoolean("disconnectPending",false))return;
        rtcAvailable=status.optBoolean("rtcAvailable")&&status.optInt("rtcProtocol")==1;
        boolean paired=status.optBoolean("paired")&&status.optBoolean("ready");long next=status.optLong("generation");
        if(paired){pairing.setVisibility(View.GONE);if(!connected||generation!=next){connected=true;generation=next;play();}}
        else {
            if(connected){connected=false;stopMedia();}pairing.setVisibility(View.VISIBLE);
            JSONObject data=status.optJSONObject("pairing");if(data==null){qr.setVisibility(View.GONE);message.setText(status.optBoolean("paired") ? "paired. waiting for your computer…\n"+status.optString("hostComputer","") : "starting a new session…");return;}
            String text=data.optString("url");qr.setVisibility(View.VISIBLE);
            if(!text.equals(pairingText)){try{BitMatrix bits=new MultiFormatWriter().encode(text,BarcodeFormat.QR_CODE,640,640);Bitmap bitmap=Bitmap.createBitmap(640,640,Bitmap.Config.RGB_565);int[] pixels=new int[640*640];for(int y=0;y<640;y++)for(int x=0;x<640;x++)pixels[y*640+x]=bits.get(x,y)?Color.BLACK:Color.WHITE;bitmap.setPixels(pixels,0,640,0,0,640,640);qr.setImageBitmap(bitmap);pairingText=text;}catch(Exception e){message.setText("qr unavailable.");return;}}
            long expiresAt=data.optLong("expiresAt");
            if(pairingDeadlineElapsed==0||pairingExpiresAt!=expiresAt){
                pairingExpiresAt=expiresAt;
                pairingDeadlineElapsed=SystemClock.elapsedRealtime()+Math.max(0,expiresAt-System.currentTimeMillis());
            }
            updatePairingCountdown();
        }
    }
    private void updatePairingCountdown(){
        ui.removeCallbacks(countdownTick);
        if(closed||resetting||connected||pairingDeadlineElapsed==0||pairing.getVisibility()!=View.VISIBLE||qr.getVisibility()!=View.VISIBLE)return;
        long remaining=Math.max(0,pairingDeadlineElapsed-SystemClock.elapsedRealtime());
        long seconds=(remaining+999)/1000;
        String countdown=seconds>0?"new code in "+String.format(java.util.Locale.US,"%d:%02d",seconds/60,seconds%60):"refreshing code…";
        String text="photograph this qr. send it to your agent.\n"+countdown+" · five taps, top-left: maintenance";
        if(!text.equals(message.getText().toString()))message.setText(text);
        // Re-anchor each tick to the next second boundary, including after a delayed UI frame.
        if(remaining>0)ui.postDelayed(countdownTick,(remaining-1)%1000+1);
    }
    private void applyRtcOptIn(Intent intent){
        if(intent!=null&&intent.hasExtra("canvas_webrtc"))getSharedPreferences("nova-cloud-display",MODE_PRIVATE).edit().putBoolean("canvas_webrtc",intent.getBooleanExtra("canvas_webrtc",false)).apply();
    }
    @Override protected void onNewIntent(Intent intent){super.onNewIntent(intent);setIntent(intent);applyRtcOptIn(intent);if(connected)play();}
    private void stopMedia(){rtcActive=false;if(rtc!=null)rtc.stop();if(player!=null)player.stop();}
    private void play(){
        if(closed||player==null)return;
        stopMedia();receiverHealth.reset();healthJSON=null;
        if(rtc!=null&&rtcAvailable&&getSharedPreferences("nova-cloud-display",MODE_PRIVATE).getBoolean("canvas_webrtc",false)){
            rtcActive=true;banner.setText("connecting…");banner.setVisibility(View.VISIBLE);rtc.start(generation);
        }else playHttps();
    }
    private void playHttps(){
        if(closed||player==null)return;
        receiverHealth.reset();healthJSON=null;
        try{OkHttpDataSource.Factory data=new OkHttpDataSource.Factory(client).setDefaultRequestProperties(java.util.Collections.singletonMap("Authorization",relay.authorization()));
            MediaItem item=new MediaItem.Builder().setUri(RelaySession.ORIGIN+"/display/media").setMimeType(MimeTypes.VIDEO_WEBM).build();
            player.setMediaSource(new ProgressiveMediaSource.Factory(data).createMediaSource(item));player.prepare();player.play();
        }catch(Exception e){banner.setText("video disconnected. reconnect from maintenance.");banner.setVisibility(View.VISIBLE);}
    }
    private void showMenu(){
        if(menu!=null&&menu.isShowing())return;
        menu=new AlertDialog.Builder(this).setTitle("canvas").setItems(new String[]{"return","reconnect video","disconnect / new session","android settings","exit to android"},(d,i)->{
            if(i==1&&connected)play();else if(i==2)confirmReset();else if(i==3)startActivity(new Intent(Settings.ACTION_SETTINGS));else if(i==4){startActivity(new Intent(Intent.ACTION_MAIN).setClassName("org.fossify.home","org.fossify.home.activities.MainActivity"));finish();}immersive();
        }).setNegativeButton("close",null).create();menu.show();
    }
    private void confirmReset(){new AlertDialog.Builder(this).setTitle("disconnect?").setMessage("revoke access. show a new qr.").setNegativeButton("cancel",null).setPositiveButton("disconnect",(d,w)->reset()).show();}
    private void reset(){
        if(resetting||closed)return;resetting=true;connected=false;stopMedia();pairing.setVisibility(View.VISIBLE);qr.setVisibility(View.GONE);message.setText("revoking access…");
        getSharedPreferences("nova-cloud-display",MODE_PRIVATE).edit().putBoolean("disconnectPending",true).commit();
        network.execute(this::finishReset);
    }
    private void finishReset(){
        boolean ok=false;
        try {
            relay.reset();
            ok = getSharedPreferences("nova-cloud-display",MODE_PRIVATE).edit()
                .putBoolean("disconnectPending",false).commit();
        } catch (Exception ignored) {
            // Pending revocation survives outages, rejected registration and restarts.
        }
        final boolean success=ok;
        ui.post(()->{if(closed)return;resetting=false;connected=false;stopMedia();pairing.setVisibility(View.VISIBLE);qr.setVisibility(View.GONE);message.setText(success?"starting a fresh session…":"disconnect pending. waiting for internet.\naccess must be revoked before reconnecting.");});
    }
    private void immersive(){getWindow().getDecorView().setSystemUiVisibility(5894);}
    @Override protected void onResume(){super.onResume();immersive();if(content!=null){content.requestApplyInsets();content.post(this::measureDisplay);}}
    @Override public void onWindowFocusChanged(boolean focus){super.onWindowFocusChanged(focus);if(focus)immersive();}
    @Override public void onBackPressed(){showMenu();}
    @Override protected void onDestroy(){closed=true;ui.removeCallbacksAndMessages(null);network.shutdownNow();if(menu!=null)menu.dismiss();if(rtc!=null)rtc.release();if(player!=null)player.release();if(client!=null){client.dispatcher().cancelAll();client.connectionPool().evictAll();}super.onDestroy();}
}
