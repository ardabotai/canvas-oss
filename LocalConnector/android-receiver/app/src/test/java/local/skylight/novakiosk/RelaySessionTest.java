package local.skylight.novakiosk;

import static org.junit.Assert.*;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okio.Buffer;
import org.junit.Test;

public class RelaySessionTest {
    private static final String OLD = "a".repeat(43);
    private static final String NEW = "b".repeat(43);
    private static final String UNAUTHORIZED = "{\"ok\":false,\"error\":{\"code\":\"unauthorized\"}}";
    private static final String REGISTERED = "{\"ok\":true,\"result\":{\"deviceToken\":\"" + NEW
        + "\",\"deviceID\":\"test-device\"}}";
    private static final String OK = "{\"ok\":true}";

    private long time;
    private int saves;
    private String saved = OLD;
    private boolean failSave;
    private final List<String> paths = new ArrayList<>();

    private interface Responder {
        Response respond(Request request) throws IOException;
    }

    private Response reply(Request request, int code, String body) {
        return new Response.Builder().request(request).code(code).protocol(Protocol.HTTP_1_1)
            .message("fixture").body(ResponseBody.create(body, MediaType.get("application/json"))).build();
    }

    private RelaySession session(Responder responder) {
        OkHttpClient client = new OkHttpClient.Builder().addInterceptor(chain -> {
            Request r = chain.request();
            paths.add(r.url().encodedPath());
            assertEquals("canvas.ardabot.ai", r.url().host());
            assertTrue(r.url().isHttps());
            if (r.url().encodedPath().equals("/display/register")) {
                assertNull(r.header("Authorization"));
                Buffer body = new Buffer();
                r.body().writeTo(body);
                assertEquals("{\"installationKey\":\"fixture\"}", body.readUtf8());
            } else {
                assertEquals("Bearer " + saved, r.header("Authorization"));
            }
            return responder.respond(r);
        }).build();
        return new RelaySession(client, new RelaySession.Identity() {
            public String installationKey(boolean allowCreation) {
                assertEquals(saved == null, allowCreation);
                return "fixture";
            }
            public void save(String token, String id) throws IOException {
                if (failSave) throw new IOException("fixture storage failure");
                assertEquals("test-device", id);
                saved = token;
                saves++;
            }
        }, saved, () -> time);
    }

    @Test public void firstInstallCanRegisterAndReuseGrant() throws Exception {
        saved = null;
        RelaySession client = session(r -> reply(r, 200, paths.size() == 1 ? REGISTERED : OK));
        client.poll("{}");
        client.poll("{}");
        assertEquals(List.of("/display/register", "/display/session", "/display/session"), paths);
        assertEquals(1, saves);
    }

    @Test public void staleSessionRecoversUsingSameInstallation() throws Exception {
        RelaySession client = session(r -> paths.size() == 1 ? reply(r, 401, UNAUTHORIZED)
            : reply(r, 200, paths.size() == 2 ? REGISTERED : OK));
        assertTrue(client.poll("{}").getBoolean("ok"));
        assertEquals(List.of("/display/session", "/display/register", "/display/session"), paths);
        assertEquals(NEW, saved);
    }

    @Test public void registrationCannotAcknowledgePendingDisconnect() throws Exception {
        RelaySession client = session(r -> paths.size() == 1 ? reply(r, 401, UNAUTHORIZED)
            : reply(r, 200, paths.size() == 2 ? REGISTERED : "{\"ok\":false}"));
        assertThrows(IOException.class, client::reset);
        assertEquals(List.of("/display/reset", "/display/register", "/display/reset"), paths);
    }

    @Test public void explicitResetRejectionRecoversAndConfirms() throws Exception {
        RelaySession client = session(r -> paths.size() == 1 ? reply(r, 401, UNAUTHORIZED)
            : reply(r, 200, paths.size() == 2 ? REGISTERED : OK));
        client.reset();
        assertEquals(List.of("/display/reset", "/display/register", "/display/reset"), paths);
    }

    @Test public void temporaryFailuresDoNotRotateOrReplay() {
        for (int status : new int[]{401, 403, 429, 500, 503}) {
            RelaySession client = session(r -> reply(r, status, status == 401 ? "{}" : UNAUTHORIZED));
            assertThrows(IOException.class, client::reset);
        }
        RelaySession offline = session(r -> { throw new IOException("offline"); });
        assertThrows(IOException.class, offline::reset);
        assertEquals(6, paths.size());
        assertEquals(0, saves);
    }

    @Test public void failedSaveKeepsOldRegistrationAndLimitsRetries() throws Exception {
        failSave = true;
        RelaySession client = session(r -> r.url().encodedPath().endsWith("register")
            ? reply(r, 200, REGISTERED) : reply(r, 401, UNAUTHORIZED));
        assertThrows(IOException.class, client::reset);
        assertEquals("Bearer " + OLD, client.authorization());
        assertThrows(IOException.class, client::reset);
        assertEquals(3, paths.size());
        time = 60_000;
        failSave = false;
        assertThrows(IOException.class, client::reset);
        assertEquals(6, paths.size());
        assertEquals(1, saves);
    }
}
