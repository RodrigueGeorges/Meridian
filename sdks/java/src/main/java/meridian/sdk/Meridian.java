package meridian.sdk;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

/**
 * SDK Meridian pour caisses Java et Android. Aucune dépendance : HttpURLConnection, disponible sur la JVM et sur Android.
 * Cinq appels : pay, status, cancel, refund, receipt, et waitForFinal pour attendre l'issue réelle.
 * Règle : une absence de réponse n'est jamais un échec. Le SDK rejoue avec la même référence, sans double débit.
 * Compatible Java 8+ et Android 7+ (API 24). Appelez-le hors du fil principal (Android : thread de fond ou coroutine IO).
 */
public final class Meridian {
    private static final Set<String> FINAL = new HashSet<>(Arrays.asList("authorized", "declined", "cancelled", "failed"));

    private final String apiKey;
    private final String posId;
    private final String base;
    private final int retries;
    private final int timeoutMs;

    public Meridian(String apiKey, String posId, String baseUrl) {
        this(apiKey, posId, baseUrl, 4, 30_000);
    }

    public Meridian(String apiKey, String posId, String baseUrl, int retries, int timeoutMs) {
        if (apiKey == null || apiKey.isEmpty()) throw new IllegalArgumentException("apiKey requis");
        if (posId == null || posId.isEmpty()) throw new IllegalArgumentException("posId requis");
        this.apiKey = apiKey;
        this.posId = posId;
        this.base = baseUrl.replaceAll("/+$", "");
        this.retries = retries;
        this.timeoutMs = timeoutMs;
    }

    /** Lance un paiement. Rejouer avec la même référence renvoie le même paiement. Montant en unités mineures (2450 = 24,50 €). */
    public Payment pay(String reference, long amount, String currency) throws IOException {
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("posId", posId);
        b.put("reference", reference);
        b.put("amount", amount);
        b.put("currency", currency);
        b.put("waitMs", 8000);
        return Payment.from(req("POST", "/v1/payments", b));
    }

    public Payment status(String reference) throws IOException {
        return Payment.from(req("GET", path(reference) + q(), null));
    }

    public Payment cancel(String reference) throws IOException {
        return Payment.from(req("POST", path(reference) + "/cancel", Collections.singletonMap("posId", posId)));
    }

    /** refundNumber distingue plusieurs remboursements partiels d'un même paiement (1, 2, …) ; le rejouer est sans risque. */
    public Payment refund(String reference, long amount, int refundNumber) throws IOException {
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("posId", posId);
        b.put("amount", amount);
        b.put("refundNumber", refundNumber);
        return Payment.from(req("POST", path(reference) + "/refunds", b));
    }

    public Receipt receipt(String reference) throws IOException {
        return Receipt.from(req("GET", path(reference) + "/receipt" + q(), null));
    }

    /** Attend un état final. onUpdate reçoit chaque état : afficher « en cours », jamais « échec » sans issue. */
    public Payment waitForFinal(String reference, long timeoutMs, Consumer<Payment> onUpdate) throws IOException {
        long end = System.currentTimeMillis() + timeoutMs;
        Payment last = null;
        while (System.currentTimeMillis() < end) {
            try {
                last = Payment.from(req("GET", path(reference) + q() + "&waitMs=10000", null));
                if (onUpdate != null) onUpdate.accept(last);
                if (FINAL.contains(last.state)) return last;
            } catch (MeridianApiException e) {
                if (e.status < 500) throw e;
            } catch (IOException e) {
                sleep(1000);
            }
        }
        if (last != null) return last;
        throw new IOException("Délai dépassé sans réponse : relancez waitForFinal, le paiement n'est pas perdu");
    }

    private String path(String reference) {
        return "/v1/payments/" + enc(reference);
    }

    private String q() {
        return "?posId=" + enc(posId);
    }

    private static String enc(String s) {
        try {
            return URLEncoder.encode(s, "UTF-8").replace("+", "%20");
        } catch (java.io.UnsupportedEncodingException e) {
            throw new IllegalStateException(e);
        }
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> req(String method, String path, Map<String, ?> body) throws IOException {
        IOException last = null;
        for (int i = 0; i <= retries; i++) {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) URI.create(base + path).toURL().openConnection();
                c.setRequestMethod(method);
                c.setConnectTimeout(timeoutMs);
                c.setReadTimeout(timeoutMs);
                c.setRequestProperty("Authorization", "Bearer " + apiKey);
                c.setRequestProperty("Accept", "application/json");
                if (body != null) {
                    byte[] bytes = Json.write(body).getBytes(StandardCharsets.UTF_8);
                    c.setDoOutput(true);
                    c.setRequestProperty("Content-Type", "application/json");
                    try (OutputStream os = c.getOutputStream()) {
                        os.write(bytes);
                    }
                }
                int code = c.getResponseCode();
                String text = read(code >= 400 ? c.getErrorStream() : c.getInputStream());
                Object parsed = text.isEmpty() ? Collections.emptyMap() : Json.parse(text);
                Map<String, Object> json = parsed instanceof Map ? (Map<String, Object>) parsed : Collections.<String, Object>emptyMap();
                if (code >= 400) {
                    // 503 = issue inconnue côté PSP (ex. remboursement en attente) : on rejoue la même demande.
                    if (code == 503 && i < retries) {
                        sleep(400L << i);
                        continue;
                    }
                    Map<String, Object> err = json.get("error") instanceof Map ? (Map<String, Object>) json.get("error") : Collections.<String, Object>emptyMap();
                    throw new MeridianApiException(code, String.valueOf(err.getOrDefault("code", "error")), String.valueOf(err.getOrDefault("message", "HTTP " + code)));
                }
                return json;
            } catch (MeridianApiException e) {
                throw e;
            } catch (IOException e) {
                last = e;
                sleep(300L << i);
            } finally {
                if (c != null) c.disconnect();
            }
        }
        throw last;
    }

    private static String read(InputStream in) throws IOException {
        if (in == null) return "";
        try (InputStream input = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = input.read(buf)) > 0) out.write(buf, 0, n);
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
