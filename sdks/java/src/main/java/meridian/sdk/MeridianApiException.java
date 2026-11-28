package meridian.sdk;

import java.io.IOException;

/** Refus explicite de l'API Meridian (4xx, ou 5xx après les rejeux). code : identifiant stable, ex. invalid_amount. */
public final class MeridianApiException extends IOException {
    public final int status;
    public final String code;

    public MeridianApiException(int status, String code, String message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}
