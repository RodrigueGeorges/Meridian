// SDK Meridian pour caisses Windows et .NET. Cinq appels : Pay, Status, Cancel, Refund, Receipt, et WaitForFinal.
// Règle : une absence de réponse n'est jamais un échec. Le SDK rejoue avec la même référence, sans double débit.
using System;
using System.Collections.Generic;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;

namespace Meridian
{
    /// <summary>Un paiement. State : created, pending, authorized, declined, cancelled ou failed.</summary>
    public sealed class Payment
    {
        [JsonPropertyName("posId")] public string PosId { get; set; } = "";
        [JsonPropertyName("reference")] public string Reference { get; set; } = "";
        [JsonPropertyName("amount")] public long Amount { get; set; }
        [JsonPropertyName("currency")] public string Currency { get; set; } = "";
        [JsonPropertyName("state")] public string State { get; set; } = "";
        [JsonPropertyName("detail")] public string? Detail { get; set; }
        [JsonPropertyName("module")] public string Module { get; set; } = "";
        [JsonPropertyName("refunded")] public long Refunded { get; set; }

        [JsonIgnore]
        public bool IsFinal => State == "authorized" || State == "declined" || State == "cancelled" || State == "failed";
    }

    public sealed class Proof
    {
        [JsonPropertyName("seq")] public long Seq { get; set; }
        [JsonPropertyName("hash")] public string Hash { get; set; } = "";
        [JsonPropertyName("signature")] public string Signature { get; set; } = "";
        [JsonPropertyName("at")] public string At { get; set; } = "";
    }

    /// <summary>Reçu d'un paiement, avec la preuve signée du journal Meridian.</summary>
    public sealed class Receipt
    {
        [JsonPropertyName("reference")] public string Reference { get; set; } = "";
        [JsonPropertyName("amount")] public long Amount { get; set; }
        [JsonPropertyName("currency")] public string Currency { get; set; } = "";
        [JsonPropertyName("brand")] public string? Brand { get; set; }
        [JsonPropertyName("last4")] public string? Last4 { get; set; }
        [JsonPropertyName("proof")] public Proof Proof { get; set; } = new Proof();
    }

    /// <summary>Refus explicite de l'API Meridian. Code : identifiant stable, par exemple invalid_request.</summary>
    public sealed class MeridianApiException : Exception
    {
        public int Status { get; }
        public string Code { get; }
        public MeridianApiException(int status, string code, string message) : base(message) { Status = status; Code = code; }
    }

    public sealed class MeridianClient : IDisposable
    {
        private readonly HttpClient _http;
        private readonly bool _ownsHttp;
        private readonly string _posId;
        private readonly int _retries;

        public MeridianClient(string apiKey, string posId, string baseUrl, int retries = 4, HttpClient? http = null)
        {
            if (string.IsNullOrEmpty(apiKey)) throw new ArgumentException("apiKey requis", nameof(apiKey));
            if (string.IsNullOrEmpty(posId)) throw new ArgumentException("posId requis", nameof(posId));
            _posId = posId;
            _retries = retries;
            _ownsHttp = http == null;
            _http = http ?? new HttpClient { Timeout = TimeSpan.FromSeconds(30) };
            _http.BaseAddress = new Uri(baseUrl.TrimEnd('/') + "/");
            _http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
        }

        /// <summary>Lance un paiement. Rejouer avec la même référence renvoie le même paiement. Montant en unités mineures (2450 = 24,50 €).</summary>
        public Task<Payment> PayAsync(string reference, long amount, string currency, CancellationToken ct = default) =>
            SendAsync<Payment>(HttpMethod.Post, "v1/payments", new Dictionary<string, object> { ["posId"] = _posId, ["reference"] = reference, ["amount"] = amount, ["currency"] = currency, ["waitMs"] = 8000 }, ct);

        public Task<Payment> StatusAsync(string reference, CancellationToken ct = default) =>
            SendAsync<Payment>(HttpMethod.Get, PathOf(reference) + Q(), null, ct);

        public Task<Payment> CancelAsync(string reference, CancellationToken ct = default) =>
            SendAsync<Payment>(HttpMethod.Post, PathOf(reference) + "/cancel", new Dictionary<string, object> { ["posId"] = _posId }, ct);

        /// <summary>refundNumber distingue plusieurs remboursements partiels d'un même paiement (1, 2, …) ; le rejouer est sans risque.</summary>
        public Task<Payment> RefundAsync(string reference, long amount, int refundNumber, CancellationToken ct = default) =>
            SendAsync<Payment>(HttpMethod.Post, PathOf(reference) + "/refunds", new Dictionary<string, object> { ["posId"] = _posId, ["amount"] = amount, ["refundNumber"] = refundNumber }, ct);

        public Task<Receipt> ReceiptAsync(string reference, CancellationToken ct = default) =>
            SendAsync<Receipt>(HttpMethod.Get, PathOf(reference) + "/receipt" + Q(), null, ct);

        /// <summary>Attend un état final. onUpdate reçoit chaque état : afficher « en cours », jamais « échec » sans issue.</summary>
        public async Task<Payment> WaitForFinalAsync(string reference, TimeSpan timeout, Action<Payment>? onUpdate = null, CancellationToken ct = default)
        {
            var end = DateTime.UtcNow + timeout;
            Payment? last = null;
            while (DateTime.UtcNow < end)
            {
                ct.ThrowIfCancellationRequested();
                try
                {
                    last = await SendAsync<Payment>(HttpMethod.Get, PathOf(reference) + Q() + "&waitMs=10000", null, ct).ConfigureAwait(false);
                    onUpdate?.Invoke(last);
                    if (last.IsFinal) return last;
                }
                catch (MeridianApiException e) when (e.Status >= 500) { }
                catch (HttpRequestException) { await Task.Delay(1000, ct).ConfigureAwait(false); }
                catch (TaskCanceledException) when (!ct.IsCancellationRequested) { }
            }
            return last ?? throw new TimeoutException("Délai dépassé sans réponse : relancez WaitForFinalAsync, le paiement n'est pas perdu");
        }

        private static string PathOf(string reference) => "v1/payments/" + Uri.EscapeDataString(reference);
        private string Q() => "?posId=" + Uri.EscapeDataString(_posId);

        private async Task<T> SendAsync<T>(HttpMethod method, string path, object? body, CancellationToken ct)
        {
            Exception? last = null;
            for (var i = 0; i <= _retries; i++)
            {
                try
                {
                    using var req = new HttpRequestMessage(method, path);
                    if (body != null) req.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
                    using var res = await _http.SendAsync(req, ct).ConfigureAwait(false);
                    var text = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
                    if (!res.IsSuccessStatusCode)
                    {
                        var status = (int)res.StatusCode;
                        // 503 = issue inconnue côté PSP (ex. remboursement en attente) : on rejoue la même demande.
                        if (status == 503 && i < _retries) { await Task.Delay(400 * (1 << i), ct).ConfigureAwait(false); continue; }
                        string code = "error", message = "HTTP " + status;
                        try
                        {
                            using var doc = JsonDocument.Parse(text);
                            if (doc.RootElement.TryGetProperty("error", out var err))
                            {
                                if (err.TryGetProperty("code", out var c)) code = c.GetString() ?? code;
                                if (err.TryGetProperty("message", out var m)) message = m.GetString() ?? message;
                            }
                        }
                        catch (JsonException) { }
                        throw new MeridianApiException(status, code, message);
                    }
                    return JsonSerializer.Deserialize<T>(text) ?? throw new MeridianApiException((int)res.StatusCode, "empty_response", "Réponse vide");
                }
                catch (MeridianApiException) { throw; }
                catch (HttpRequestException e) { last = e; }
                catch (TaskCanceledException e) when (!ct.IsCancellationRequested) { last = e; } // délai dépassé : on rejoue
                await Task.Delay(300 * (1 << i), ct).ConfigureAwait(false);
            }
            throw last ?? new HttpRequestException("Meridian injoignable");
        }

        public void Dispose()
        {
            if (_ownsHttp) _http.Dispose();
        }
    }
}
