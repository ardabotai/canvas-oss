package local.skylight.novakiosk;
import org.junit.Test;
import org.json.JSONObject;
import static org.junit.Assert.*;
public class DisplayDimensionsTest {
    @Test public void usableBoundsExcludeBarsAndFollowRotation() throws Exception {
        JSONObject d=DisplayDimensions.measure(1920,1008,1920,1080,2);
        assertEquals(960,d.getJSONObject("container").getInt("width"));
        assertEquals(504,d.getJSONObject("container").getInt("height"));
        assertEquals(540,d.getJSONObject("screen").getInt("height"));
        assertEquals(1008,d.getJSONObject("suggestedBackingStore").getInt("height"));
        assertTrue(d.isNull("physicalDpi"));
        JSONObject portrait=DisplayDimensions.measure(1008,1920,1080,1920,2);
        assertEquals(504,portrait.getJSONObject("container").getInt("width"));
        assertEquals(960,portrait.getJSONObject("container").getInt("height"));
    }
    @Test public void fractionalDensityRoundsOnlyLogicalBounds() throws Exception {
        JSONObject d=DisplayDimensions.measure(1280,752,1280,800,1.5);
        assertEquals(853,d.getJSONObject("container").getInt("width"));
        assertEquals(501,d.getJSONObject("container").getInt("height"));
        assertEquals(1280,d.getJSONObject("suggestedBackingStore").getInt("width"));
    }
    @Test(expected=IllegalArgumentException.class) public void noZeroLayout() throws Exception {DisplayDimensions.measure(0,0,1920,1080,1);}
}
