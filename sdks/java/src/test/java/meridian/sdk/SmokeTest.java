package meridian.sdk;

/**
 * Test de bout en bout contre une API Meridian en mode test (simulateurs).
 * Usage : MERIDIAN_URL=http://localhost:8080 MERIDIAN_KEY=mk_test_… java … meridian.sdk.SmokeTest
 * Sort en code 1 au premier écart.
 */
public final class SmokeTest {
    public static void main(String[] args) throws Exception {
        String url = env("MERIDIAN_URL", "http://localhost:8080");
        String key = env("MERIDIAN_KEY", "mk_test_demo0123456789abcdef");
        String pos = env("MERIDIAN_POS", "pos_demo_FR");
        if (!key.startsWith("mk_test_")) fail("clé de test requise");
        Meridian m = new Meridian(key, pos, url);
        String ref = "JAVA-" + Long.toString(System.currentTimeMillis(), 36);

        Payment p = m.pay(ref, 2450, "EUR");
        check(ref.equals(p.reference), "référence renvoyée");
        Payment again = m.pay(ref, 2450, "EUR");
        check(ref.equals(again.reference), "rejouer la même référence renvoie le même paiement");

        Payment fin = m.waitForFinal(ref, 60_000, u -> System.out.println("  état : " + u.state));
        check(fin.isFinal(), "état final atteint");
        check("authorized".equals(fin.state), "paiement autorisé par le simulateur");
        check(fin.amount == 2450, "montant conservé");

        Receipt r = m.receipt(ref);
        check(r.proofHash != null && !r.proofHash.isEmpty(), "reçu avec preuve signée");

        Payment ref1 = m.refund(ref, 450, 1);
        Payment ref1Again = m.refund(ref, 450, 1);
        check(ref1Again.refunded == ref1.refunded && ref1.refunded == 450, "remboursement rejoué sans double remboursement");

        try {
            m.pay("JAVA-NEG-" + ref, -5, "EUR");
            fail("un montant négatif aurait dû être refusé");
        } catch (MeridianApiException e) {
            check(e.status >= 400 && e.status < 500, "montant invalide refusé (" + e.code + ")");
        }
        System.out.println("SDK Java : tous les contrôles passent");
    }

    private static String env(String k, String d) {
        String v = System.getenv(k);
        return v == null || v.isEmpty() ? d : v;
    }

    private static void check(boolean ok, String what) {
        if (!ok) fail(what);
        System.out.println("OK " + what);
    }

    private static void fail(String what) {
        System.err.println("ÉCHEC " + what);
        System.exit(1);
    }
}
