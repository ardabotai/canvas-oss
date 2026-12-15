package local.skylight.novakiosk;

import org.json.JSONException;
import org.json.JSONObject;

/** Web display contract: CSS-equivalent pixels (Android px / density), never physical DPI. */
final class DisplayDimensions {
    static JSONObject measure(int width, int height, int screenWidth, int screenHeight, double density) throws JSONException {
        if(width<=0||height<=0||!Double.isFinite(density)||density<=0)throw new IllegalArgumentException("invalid display");
        // Chrome device metrics require integer CSS bounds; round once here and
        // use the same bounds for authoring, previews and the remote viewport.
        int cssWidth=Math.max(1,(int)Math.round(width/density));
        int cssHeight=Math.max(1,(int)Math.round(height/density));
        return new JSONObject().put("container",size(cssWidth,cssHeight))
            .put("viewport",size(cssWidth,cssHeight))
            .put("screen",size(Math.round(screenWidth/density),Math.round(screenHeight/density)))
            .put("devicePixelRatio",density)
            .put("suggestedBackingStore",size(Math.round(cssWidth*density),Math.round(cssHeight*density)))
            .put("physicalDpi",JSONObject.NULL);
    }
    private static JSONObject size(long width,long height)throws JSONException{return new JSONObject().put("width",width).put("height",height);}
}
