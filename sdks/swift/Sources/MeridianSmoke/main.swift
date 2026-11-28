import Foundation
import Meridian

func env(_ k: String, _ d: String) -> String {
    if let v = ProcessInfo.processInfo.environment[k], !v.isEmpty { return v }
    return d
}

func check(_ ok: Bool, _ what: String) {
    if !ok { FileHandle.standardError.write(Data("ÉCHEC \(what)\n".utf8)); exit(1) }
    print("OK \(what)")
}

let url = URL(string: env("MERIDIAN_URL", "http://localhost:8080"))!
let key = env("MERIDIAN_KEY", "mk_test_demo0123456789abcdef")
let pos = env("MERIDIAN_POS", "pos_demo_FR")
check(key.hasPrefix("mk_test_"), "clé de test")

let m = Meridian(apiKey: key, posId: pos, baseURL: url)
let reference = "SWIFT-\(Int(Date().timeIntervalSince1970 * 1000))"

let p = try await m.pay(reference: reference, amount: 2450, currency: "EUR")
check(p.reference == reference, "référence renvoyée")
let again = try await m.pay(reference: reference, amount: 2450, currency: "EUR")
check(again.reference == reference, "rejouer la même référence renvoie le même paiement")

let fin = try await m.waitForFinal(reference, timeout: 60) { print("  état : \($0.state)") }
check(fin.isFinal, "état final atteint")
check(fin.state == "authorized", "paiement autorisé par le simulateur")
check(fin.amount == 2450, "montant conservé")

let r = try await m.receipt(reference)
check(!r.proof.hash.isEmpty, "reçu avec preuve signée")

let r1 = try await m.refund(reference, amount: 450, refundNumber: 1)
let r1Again = try await m.refund(reference, amount: 450, refundNumber: 1)
check(r1.refunded == 450 && r1Again.refunded == 450, "remboursement rejoué sans double remboursement")

do {
    _ = try await m.pay(reference: "SWIFT-NEG-\(reference)", amount: -5, currency: "EUR")
    check(false, "un montant négatif aurait dû être refusé")
} catch let e as MeridianAPIError {
    check(e.status >= 400 && e.status < 500, "montant invalide refusé (\(e.code))")
}
print("SDK Swift : tous les contrôles passent")
