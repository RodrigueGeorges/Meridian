# SDK Meridian pour les caisses

Les mêmes cinq appels dans chaque langage : payer, état, annuler, rembourser, reçu, plus l'attente de l'issue réelle (`waitForFinal`). Aucune dépendance (sauf `System.Text.Json` sur .NET Framework). Une absence de réponse n'est jamais un échec : le SDK rejoue avec la même référence, sans double débit.

En général, l'éditeur n'a pas à les utiliser lui-même : Meridian écrit et maintient l'intégration (voir `docs/service-integration.md`). Ces SDK sont la base de ces intégrations, et restent ouverts aux éditeurs qui préfèrent coder.

| Langage | Dossier | Cibles | Vérifié |
|---|---|---|---|
| JavaScript / TypeScript | `packages/sdk-js` | Caisses web, Electron, bornes | Tests du dépôt |
| Java | `sdks/java` | Caisses Windows et Linux sur la JVM (Java 8+), Android 7+ | Test de bout en bout contre l'API de démo, en local et en CI |
| C# / .NET | `sdks/dotnet` | .NET Framework 4.6.1+ (netstandard2.0), .NET 6+ | Compilation et test de bout en bout en CI (`.github/workflows/sdks.yml`) |
| Swift | `sdks/swift` | iPad, iPhone (iOS 15+), Mac (macOS 12+) | Compilation et test de bout en bout en CI sur macOS |
| Écran de paiement | `packages/checkout-ui` | Toute caisse web : `<meridian-checkout>` | Test de l'API et démo `/portal/caisse.html` |

## Exemples

```java
Meridian m = new Meridian(apiKey, "pos_paris_02", "https://api.meridian.example");
m.pay("T-1042", 2450, "EUR");
Payment p = m.waitForFinal("T-1042", 120_000, u -> afficher(u.state));
```

```csharp
using var m = new MeridianClient(apiKey, "pos_paris_02", "https://api.meridian.example");
await m.PayAsync("T-1042", 2450, "EUR");
var p = await m.WaitForFinalAsync("T-1042", TimeSpan.FromMinutes(2), u => Afficher(u.State));
```

```swift
let m = Meridian(apiKey: apiKey, posId: "pos_paris_02", baseURL: url)
_ = try await m.pay(reference: "T-1042", amount: 2450, currency: "EUR")
let p = try await m.waitForFinal("T-1042") { afficher($0.state) }
```

```html
<script type="module" src="https://api.meridian.example/sdk/meridian-checkout.js"></script>
<meridian-checkout mode="pay" amount="2450" pos-id="pos_paris_02" base-url="https://votre-serveur/meridian"></meridian-checkout>
```

Montants en unités mineures entières (2450 = 24,50 €). La clé API reste côté serveur ou dans l'application de caisse installée, jamais dans une page web publique.

## Tester en local

```bash
pnpm demo                                   # API de démo et simulateurs sur http://localhost:8080
cd sdks/java && gradle smoke                # ou : javac … puis java -cp build/classes meridian.sdk.SmokeTest
dotnet run --project sdks/dotnet/Meridian.Smoke
cd sdks/swift && swift run MeridianSmoke
```
