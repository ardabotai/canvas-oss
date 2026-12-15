package local.skylight.novakiosk;
import org.junit.Test;
import static org.junit.Assert.*;
public class ReceiverHealthTest {
 @Test public void emptyDecoderIsUnknown()throws Exception {assertTrue(new ReceiverHealth().sample(100,1,"test",1,false,0,0).isNull("lastRenderProgressAgeMs"));}
 @Test public void heldFrameAgesAndProgressRefreshes()throws Exception {ReceiverHealth h=new ReceiverHealth();h.sample(100,1,"test",1,true,4,0);assertEquals(900,h.sample(1000,1,"test",1,true,4,0).getLong("lastRenderProgressAgeMs"));assertEquals(0,h.sample(1100,1,"test",1,true,5,1).getLong("lastRenderProgressAgeMs"));}
 @Test public void reconnectAndGenerationCannotReuseOldProgress()throws Exception {ReceiverHealth h=new ReceiverHealth();h.sample(100,1,"test",1,true,4,0);h.reset();assertTrue(h.sample(200,1,"test",1,false,0,0).isNull("lastRenderProgressAgeMs"));h.sample(300,1,"test",1,true,5,0);assertTrue(h.sample(400,2,"test",1,false,0,0).isNull("lastRenderProgressAgeMs"));}
}
