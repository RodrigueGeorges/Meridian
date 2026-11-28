// SDK Meridian pour caisses iPad, iPhone et Mac. Cinq appels : pay, status, cancel, refund, receipt, et waitForFinal.
// Règle : une absence de réponse n'est jamais un échec. Le SDK rejoue avec la même référence, sans double débit.
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Un paiement. state : created, pending, authorized, declined, cancelled ou failed.
public struct Payment: Decodable, Sendable {
    public let posId: String
    public let reference: String
    public let amount: Int
    public let currency: String
    public let state: String
    public let detail: String?
    public let module: String
    public let refunded: Int

    public var isFinal: Bool { ["authorized", "declined", "cancelled", "failed"].contains(state) }
}

public struct Proof: Decodable, Sendable {
    public let seq: Int
    public let hash: String
    public let signature: String
    public let at: String
}

/// Reçu d'un paiement, avec la preuve signée du journal Meridian.
public struct Receipt: Decodable, Sendable {
    public let reference: String
    public let amount: Int
    public let currency: String
    public let brand: String?
    public let last4: String?
    public let proof: Proof
}

/// Refus explicite de l'API Meridian. code : identifiant stable, par exemple invalid_request.
public struct MeridianAPIError: Error, Sendable {
    public let status: Int
    public let code: String
    public let message: String
}

public final class Meridian: @unchecked Sendable {
    private let apiKey: String
    private let posId: String
    private let base: URL
    private let retries: Int
    private let session: URLSession

    public init(apiKey: String, posId: String, baseURL: URL, retries: Int = 4, session: URLSession = .shared) {
        precondition(!apiKey.isEmpty, "apiKey requis")
        precondition(!posId.isEmpty, "posId requis")
        self.apiKey = apiKey
        self.posId = posId
        self.base = baseURL
        self.retries = retries
        self.session = session
    }

    /// Lance un paiement. Rejouer avec la même référence renvoie le même paiement. Montant en unités mineures (2450 = 24,50 €).
    public func pay(reference: String, amount: Int, currency: String) async throws -> Payment {
        try await send("POST", "/v1/payments", ["posId": posId, "reference": reference, "amount": amount, "currency": currency, "waitMs": 8000])
    }

    public func status(_ reference: String) async throws -> Payment {
        try await send("GET", path(reference) + q(), nil)
    }

    public func cancel(_ reference: String) async throws -> Payment {
        try await send("POST", path(reference) + "/cancel", ["posId": posId])
    }

    /// refundNumber distingue plusieurs remboursements partiels d'un même paiement (1, 2, …) ; le rejouer est sans risque.
    public func refund(_ reference: String, amount: Int, refundNumber: Int) async throws -> Payment {
        try await send("POST", path(reference) + "/refunds", ["posId": posId, "amount": amount, "refundNumber": refundNumber])
    }

    public func receipt(_ reference: String) async throws -> Receipt {
        try await send("GET", path(reference) + "/receipt" + q(), nil)
    }

    /// Attend un état final. onUpdate reçoit chaque état : afficher « en cours », jamais « échec » sans issue.
    public func waitForFinal(_ reference: String, timeout: TimeInterval = 120, onUpdate: ((Payment) -> Void)? = nil) async throws -> Payment {
        let end = Date().addingTimeInterval(timeout)
        var last: Payment?
        while Date() < end {
            try Task.checkCancellation()
            do {
                let p: Payment = try await send("GET", path(reference) + q() + "&waitMs=10000", nil)
                last = p
                onUpdate?(p)
                if p.isFinal { return p }
            } catch let e as MeridianAPIError where e.status < 500 {
                throw e
            } catch {
                try await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
        if let last { return last }
        throw URLError(.timedOut)
    }

    private func path(_ reference: String) -> String {
        "/v1/payments/" + (reference.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#"))) ?? reference)
    }

    private func q() -> String {
        "?posId=" + (posId.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? posId)
    }

    private func send<T: Decodable>(_ method: String, _ path: String, _ body: [String: Any]?) async throws -> T {
        var lastError: Error = URLError(.cannotConnectToHost)
        let baseString = base.absoluteString.hasSuffix("/") ? String(base.absoluteString.dropLast()) : base.absoluteString
        guard let url = URL(string: baseString + path) else { throw URLError(.badURL) }
        for i in 0...retries {
            var req = URLRequest(url: url, timeoutInterval: 30)
            req.httpMethod = method
            req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
            req.setValue("application/json", forHTTPHeaderField: "Accept")
            if let body {
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
                req.httpBody = try JSONSerialization.data(withJSONObject: body)
            }
            do {
                let (data, response) = try await session.data(for: req)
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                if status >= 400 {
                    // 503 = issue inconnue côté PSP (ex. remboursement en attente) : on rejoue la même demande.
                    if status == 503 && i < retries {
                        try await Task.sleep(nanoseconds: UInt64(400_000_000) << UInt64(i))
                        continue
                    }
                    let err = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                    let e = err?["error"] as? [String: Any]
                    throw MeridianAPIError(status: status, code: e?["code"] as? String ?? "error", message: e?["message"] as? String ?? "HTTP \(status)")
                }
                return try JSONDecoder().decode(T.self, from: data)
            } catch let e as MeridianAPIError {
                throw e
            } catch let e as URLError {
                lastError = e
            }
            try await Task.sleep(nanoseconds: UInt64(300_000_000) << UInt64(i))
        }
        throw lastError
    }
}
