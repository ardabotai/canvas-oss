package local.skylight.novakiosk;

import java.io.IOException;
import java.util.function.LongSupplier;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONObject;

/** Registration and polling run on the receiver's single network executor. */
final class RelaySession {
    static final String ORIGIN = "https://canvas.ardabot.ai";
    private static final MediaType JSON = MediaType.get("application/json");
    private static final long REGISTER_INTERVAL_MS = 60_000;

    interface Identity {
        String installationKey(boolean allowCreation) throws IOException;
        void save(String token, String id) throws IOException;
    }

    private final OkHttpClient client;
    private final Identity identity;
    private final LongSupplier clock;
    private volatile String token;
    private long nextRegistration;

    RelaySession(OkHttpClient client, Identity identity, String savedToken, LongSupplier clock) {
        this.client = client;
        this.identity = identity;
        this.token = savedToken;
        this.clock = clock;
    }

    String authorization() throws IOException {
        String current = token;
        if (current == null) throw new IOException("Registration required");
        return "Bearer " + current;
    }

    Request.Builder authenticated(String path) throws IOException {
        return new Request.Builder().url(ORIGIN + path).header("Authorization", authorization());
    }

    private void register() throws Exception {
        long now = clock.getAsLong();
        if (now < nextRegistration) throw new IOException("Waiting to retry registration");
        nextRegistration = now + REGISTER_INTERVAL_MS;
        String key = identity.installationKey(token == null);
        String payload = new JSONObject().put("installationKey", key).toString();
        Request request = new Request.Builder().url(ORIGIN + "/display/register")
            .post(RequestBody.create(payload, JSON)).build();
        try (Response response = client.newCall(request).execute()) {
            if (!response.isSuccessful() || response.body() == null)
                throw new IOException("Registration unavailable");
            JSONObject body = new JSONObject(response.body().string());
            JSONObject result = body.getJSONObject("result");
            String updated = result.getString("deviceToken");
            String id = result.getString("deviceID");
            if (!Boolean.TRUE.equals(body.opt("ok")) || !updated.matches("[A-Za-z0-9_-]{43}")
                    || id.isEmpty()) throw new IOException("Invalid registration");
            // Never drop the previous registration before saving the replacement.
            identity.save(updated, id);
            token = updated;
        }
    }

    JSONObject poll(String report) throws Exception {
        return post("/display/session", report);
    }

    void reset() throws Exception {
        post("/display/reset", "{}");
    }

    private JSONObject post(String path, String payload) throws Exception {
        if (token == null) register();
        for (int attempt = 0; attempt < 2; attempt++) {
            Request request = authenticated(path).post(RequestBody.create(payload, JSON)).build();
            try (Response response = client.newCall(request).execute()) {
                if (response.body() == null) throw new IOException("Missing relay response");
                JSONObject body = new JSONObject(response.body().string());
                if (response.isSuccessful() && Boolean.TRUE.equals(body.opt("ok"))) return body;
                JSONObject error = body.optJSONObject("error");
                if (attempt != 0 || response.code() != 401 || !Boolean.FALSE.equals(body.opt("ok"))
                        || error == null || !"unauthorized".equals(error.optString("code")))
                    throw new IOException("Relay request failed");
            }
            // Only the relay's explicit pre-action rejection allows one retry.
            register();
        }
        throw new IOException("Registration rejected");
    }
}
