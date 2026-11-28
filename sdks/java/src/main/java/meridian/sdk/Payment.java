package meridian.sdk;

import java.util.Map;

/** Un paiement. state : created, pending, authorized, declined, cancelled ou failed. */
public final class Payment {
    public final String posId;
    public final String reference;
    public final long amount;
    public final String currency;
    public final String state;
    public final String detail;
    public final String module;
    public final long refunded;

    Payment(String posId, String reference, long amount, String currency, String state, String detail, String module, long refunded) {
        this.posId = posId;
        this.reference = reference;
        this.amount = amount;
        this.currency = currency;
        this.state = state;
        this.detail = detail;
        this.module = module;
        this.refunded = refunded;
    }

    static Payment from(Map<String, Object> j) {
        return new Payment(Json.str(j, "posId"), Json.str(j, "reference"), Json.num(j, "amount"), Json.str(j, "currency"),
                Json.str(j, "state"), Json.str(j, "detail"), Json.str(j, "module"), Json.num(j, "refunded"));
    }

    public boolean isFinal() {
        return "authorized".equals(state) || "declined".equals(state) || "cancelled".equals(state) || "failed".equals(state);
    }

    @Override
    public String toString() {
        return "Payment{" + reference + ", " + amount + " " + currency + ", " + state + "}";
    }
}
