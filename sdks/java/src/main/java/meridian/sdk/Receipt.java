package meridian.sdk;

import java.util.Collections;
import java.util.Map;

/** Reçu d'un paiement, avec la preuve signée du journal Meridian. */
public final class Receipt {
    public final String reference;
    public final long amount;
    public final String currency;
    public final String brand;
    public final String last4;
    public final long proofSeq;
    public final String proofHash;
    public final String proofSignature;
    public final String proofAt;

    Receipt(String reference, long amount, String currency, String brand, String last4, long proofSeq, String proofHash, String proofSignature, String proofAt) {
        this.reference = reference;
        this.amount = amount;
        this.currency = currency;
        this.brand = brand;
        this.last4 = last4;
        this.proofSeq = proofSeq;
        this.proofHash = proofHash;
        this.proofSignature = proofSignature;
        this.proofAt = proofAt;
    }

    @SuppressWarnings("unchecked")
    static Receipt from(Map<String, Object> j) {
        Map<String, Object> p = j.get("proof") instanceof Map ? (Map<String, Object>) j.get("proof") : Collections.<String, Object>emptyMap();
        return new Receipt(Json.str(j, "reference"), Json.num(j, "amount"), Json.str(j, "currency"), Json.str(j, "brand"), Json.str(j, "last4"),
                Json.num(p, "seq"), Json.str(p, "hash"), Json.str(p, "signature"), Json.str(p, "at"));
    }
}
