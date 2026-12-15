package local.skylight.novakiosk;
import org.junit.Test;
import static org.junit.Assert.*;
public class RtcAttemptTest {
    @Test public void lateCallbacksCannotCompleteReplacement(){RtcAttempt a=new RtcAttempt();long old=a.begin();long now=a.begin();a.answered(old);a.rendered(old);a.audio(old);assertFalse(a.active(old));assertFalse(a.ready(now));a.answered(now);a.rendered(now);a.audio(now);assertTrue(a.ready(now));}
    @Test public void iceOrAnswerWithoutRenderAndAudioIsNotHealthy(){RtcAttempt a=new RtcAttempt();long t=a.begin();a.answered(t);assertFalse(a.ready(t));a.rendered(t);assertFalse(a.ready(t));a.audio(t);assertTrue(a.ready(t));}
    @Test public void cancellationInvalidatesEvenCompletedAttempt(){RtcAttempt a=new RtcAttempt();long t=a.begin();a.answered(t);a.rendered(t);a.audio(t);a.cancel();assertFalse(a.active(t));assertFalse(a.ready(t));}
    @Test public void cancelledQueuedOpenNeverDispatches()throws Exception{
        RtcAttempt a=new RtcAttempt();long token=a.begin();java.util.concurrent.atomic.AtomicInteger posts=new java.util.concurrent.atomic.AtomicInteger();
        Runnable queued=a.guard(token,posts::incrementAndGet);
        a.cancel();Thread worker=new Thread(queued);worker.start();worker.join();assertEquals(0,posts.get());
    }
    @Test public void replacementDispatchesOnlyItsOwnQueuedRequests()throws Exception{
        RtcAttempt a=new RtcAttempt();long old=a.begin();java.util.concurrent.atomic.AtomicInteger posts=new java.util.concurrent.atomic.AtomicInteger();
        Runnable obsolete=a.guard(old,()->posts.addAndGet(100));long current=a.begin();Runnable valid=a.guard(current,posts::incrementAndGet);
        Thread worker=new Thread(()->{obsolete.run();valid.run();});worker.start();worker.join();assertEquals(1,posts.get());
    }
}
