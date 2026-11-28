using Meridian;

static string Env(string k, string d) => Environment.GetEnvironmentVariable(k) is { Length: > 0 } v ? v : d;
static void Check(bool ok, string what)
{
    if (!ok) { Console.Error.WriteLine("ÉCHEC " + what); Environment.Exit(1); }
    Console.WriteLine("OK " + what);
}

var url = Env("MERIDIAN_URL", "http://localhost:8080");
var key = Env("MERIDIAN_KEY", "mk_test_demo0123456789abcdef");
var pos = Env("MERIDIAN_POS", "pos_demo_FR");
Check(key.StartsWith("mk_test_"), "clé de test");

using var m = new MeridianClient(key, pos, url);
var reference = "NET-" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString("x");

var p = await m.PayAsync(reference, 2450, "EUR");
Check(p.Reference == reference, "référence renvoyée");
var again = await m.PayAsync(reference, 2450, "EUR");
Check(again.Reference == reference, "rejouer la même référence renvoie le même paiement");

var fin = await m.WaitForFinalAsync(reference, TimeSpan.FromSeconds(60), u => Console.WriteLine("  état : " + u.State));
Check(fin.IsFinal, "état final atteint");
Check(fin.State == "authorized", "paiement autorisé par le simulateur");
Check(fin.Amount == 2450, "montant conservé");

var r = await m.ReceiptAsync(reference);
Check(!string.IsNullOrEmpty(r.Proof.Hash), "reçu avec preuve signée");

var r1 = await m.RefundAsync(reference, 450, 1);
var r1Again = await m.RefundAsync(reference, 450, 1);
Check(r1.Refunded == 450 && r1Again.Refunded == 450, "remboursement rejoué sans double remboursement");

try
{
    await m.PayAsync("NET-NEG-" + reference, -5, "EUR");
    Check(false, "un montant négatif aurait dû être refusé");
}
catch (MeridianApiException e)
{
    Check(e.Status is >= 400 and < 500, $"montant invalide refusé ({e.Code})");
}
Console.WriteLine("SDK .NET : tous les contrôles passent");
